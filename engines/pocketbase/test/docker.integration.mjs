// Real Docker, no panel: `node versions.mjs build && node test/docker.integration.mjs`.
// Creates containers, volumes and networks prefixed mbpb-it- and removes them again.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import assert from 'node:assert/strict'
import { catalogue, imageFor } from '../versions.mjs'

const docker = (args, input) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ok = (m) => console.log('PASS', m)
const running = (n) => docker(['inspect', '-f', '{{.State.Running}}', n]) === 'true'
const PORT = 18950
const harden = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp', '--pids-limit', '128']
const projects = { alpha: catalogue().default, beta: catalogue().default }
const name = (p) => `mbpb-it-${p}`
const dir = mkdtempSync(join(tmpdir(), 'mbpb-it-'))
const passwords = {}

function cleanup() {
  const quiet = (...a) => spawnSync('docker', a, { stdio: 'ignore' })
  for (const c of ['proxy', 'controller', ...Object.keys(projects)]) quiet('rm', '-f', name(c))
  for (const p of Object.keys(projects)) quiet('volume', 'rm', name(p))
  for (const n of ['front', 'ctl', ...Object.keys(projects)]) quiet('network', 'rm', name(n))
  quiet('image', 'rm', 'mbpb-it-router')
}

const request = (project, path, { method = 'GET', body, token } = {}) => new Promise((resolve, reject) => {
  const headers = { host: `${project}.test`, 'content-type': 'application/json' }
  if (token) headers.authorization = token
  const req = http.request({ host: '127.0.0.1', port: PORT, path, method, headers, agent: false }, (res) => {
    let text = ''
    res.on('data', (c) => (text += c))
    res.on('end', () => resolve({ status: res.statusCode, text }))
  })
  req.on('error', reject)
  req.end(body ? JSON.stringify(body) : undefined)
})

const routes = (idleMinutes) => writeFileSync(join(dir, 'routes.json'), JSON.stringify({
  projects: Object.keys(projects).map((p) => ({ container: name(p), hosts: [`${p}.test`], idleMinutes })),
}))
const waitFor = async (check, what, ms = 40_000) => { const t = Date.now(); while (!(await check())) { assert.ok(Date.now() - t < ms, `timed out: ${what}`); await sleep(100) } }
const proxyUp = () => waitFor(() => request('nobody', '/').then((r) => r.status === 404, () => false), 'proxy listening')

async function main() {
  cleanup()
  docker(['build', '-q', '-t', 'mbpb-it-router', fileURLToPath(new URL('../router', import.meta.url))])
  docker(['network', 'create', name('front')])
  docker(['network', 'create', '--internal', name('ctl')])
  docker(['run', '-d', '--name', name('controller'), '--restart', 'unless-stopped', '--network', name('ctl'), '--network-alias', 'controller',
    '--user', '0', '--memory', '64m', ...harden, '-v', '/var/run/docker.sock:/var/run/docker.sock', 'mbpb-it-router', 'node', 'controller.mjs'])
  routes(10)
  docker(['create', '--name', name('proxy'), '--restart', 'unless-stopped', '--network', name('front'), '-p', `127.0.0.1:${PORT}:8090`,
    '--user', `${process.getuid()}:${process.getgid()}`, '--memory', '128m', ...harden, '-v', `${dir}:/routes`,
    '-e', 'STATUS_FILE=/routes/status.json', 'mbpb-it-router'])
  docker(['network', 'connect', name('ctl'), name('proxy')])

  for (const [p, version] of Object.entries(projects)) {
    const n = name(p)
    const run = [...harden, '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '-v', `${n}:/pb/data`]
    passwords[p] = randomBytes(18).toString('base64url')
    docker(['network', 'create', n])
    docker(['volume', 'create', n])
    docker(['run', '-i', '--rm', '--network', 'none', ...run, imageFor(version), '/pb/pocketbase', 'migrate', 'up',
      '--dir=/pb/data/pb_data', '--migrationsDir=/pb/bootstrap'], JSON.stringify({ accounts: [{ email: 'admin@example.com', password: passwords[p] }] }))
    docker(['create', '--name', n, '--label', 'multibasy.engine=pocketbase', '--network', n, '--init', ...run, imageFor(version)])
    docker(['network', 'connect', n, name('proxy')])
  }
  docker(['start', name('proxy')])
  await proxyUp()

  for (const [p, version] of Object.entries(projects)) {
    assert.ok(!running(name(p)))
    const t = Date.now()
    const auth = await request(p, '/api/collections/_superusers/auth-with-password', { method: 'POST', body: { identity: 'admin@example.com', password: passwords[p] } })
    assert.equal(auth.status, 200)
    ok(`PocketBase ${version}: asleep, woken by a sign-in in ${Date.now() - t} ms`)
    assert.equal((await request(p, '/_/')).status, 200)
  }
  const signIn = await request('alpha', '/api/collections/_superusers/auth-with-password', { method: 'POST', body: { identity: 'admin@example.com', password: passwords.alpha } })
  const { token } = JSON.parse(signIn.text)
  assert.equal((await request('alpha', '/api/collections', { method: 'POST', token, body: { name: 'kept', type: 'base' } })).status, 200)

  const mounts = (c) => docker(['inspect', '-f', '{{range .Mounts}}{{.Source}} {{end}}', name(c)])
  assert.ok(!mounts('proxy').includes('docker.sock') && mounts('controller').includes('docker.sock'))
  assert.equal(docker(['port', name('controller')]), '')
  ok('the proxy has no Docker socket and the controller publishes no port')

  const ctlIp = docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${name('ctl')}").IPAddress}}`, name('controller')])
  assert.throws(() => docker(['exec', name('alpha'), 'wget', '-q', '-T', '3', '-O', '-', `http://${ctlIp}:8070/inspect/${name('alpha')}`]))
  ok('a project container cannot reach the controller')

  docker(['stop', name('alpha')])
  assert.equal((await request('alpha', '/api/health')).status, 200)
  ok('stopped behind the proxy: started again for the next request')

  routes(0.05) // 3 seconds
  await waitFor(() => !running(name('alpha')) && !running(name('beta')), 'sleep')
  ok('both sleep when idle')

  // A request fired at the moment the stop has begun.
  await request('alpha', '/api/health')
  const since = String(Math.floor(Date.now() / 1000))
  await waitFor(() => docker(['events', '--since', since, '--until', String(Math.floor(Date.now() / 1000) + 1), '--filter', `container=${name('alpha')}`, '--filter', 'event=kill', '--format', '{{.Status}}']) !== '', 'stop to begin', 20_000)
  const late = await request('alpha', '/api/health')
  assert.equal(late.status, 200)
  ok('a request arriving during a real stop is answered')

  // What a reboot leaves behind: every container down, then only the restart-policy ones come back.
  routes(10)
  for (const c of ['proxy', 'controller', 'alpha', 'beta']) docker(['stop', name(c)])
  docker(['start', name('controller'), name('proxy')])
  await proxyUp()
  const after = await request('alpha', '/api/collections/kept', { token })
  assert.equal(after.status, 200)
  ok('after stopping everything, proxy and controller alone wake a project; data is there')

  docker(['restart', name('proxy')])
  await proxyUp()
  routes(0.05)
  await waitFor(() => !running(name('alpha')), 'adopted project sleeps')
  ok('a restarted proxy adopts the running project and still puts it to sleep')

  console.log('memory:', docker(['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}', name('proxy'), name('controller')]).replace(/\n/g, ' | '))
}

try {
  await main()
} catch (e) {
  console.error('FAIL', e.message)
  for (const c of ['proxy', 'controller']) {
    const logs = spawnSync('docker', ['logs', '--tail', '30', name(c)], { encoding: 'utf8' })
    const state = spawnSync('docker', ['inspect', '-f', '{{.State.Status}} exit={{.State.ExitCode}} ports={{json .NetworkSettings.Ports}}', name(c)], { encoding: 'utf8' })
    console.error(`--- ${c}: ${state.stdout.trim()}\n${logs.stdout}${logs.stderr}`)
  }
  process.exitCode = 1
} finally {
  cleanup()
  rmSync(dir, { recursive: true, force: true })
}
