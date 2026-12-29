// Upgrade with a copy first, and the way back. Real Docker: `node test/upgrade.integration.mjs`.
// The older release comes from older-release.json and is never offered by the engine.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { catalogue } from '../versions.mjs'

const docker = (args, input) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ok = (m) => console.log('PASS', m)
const older = JSON.parse(readFileSync(new URL('./older-release.json', import.meta.url)))
const latest = catalogue().default
const image = (v) => `mbpb-up-image:${v}`
const [NAME, DATA, COPY, PORT] = ['mbpb-up-project', 'mbpb-up-data', 'mbpb-up-copy', 18951]
const harden = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp']
const password = randomBytes(18).toString('base64url')
const base = `http://127.0.0.1:${PORT}`

function cleanup() {
  const quiet = (...a) => spawnSync('docker', a, { stdio: 'ignore' })
  quiet('rm', '-f', NAME)
  quiet('volume', 'rm', DATA, COPY)
  quiet('image', 'rm', image(older.version), image(latest))
}

const build = (version, sha) => docker(['build', '-q', '-t', image(version), '--build-arg', `PB_VERSION=${version}`,
  '--build-arg', `PB_SHA256=${sha}`, fileURLToPath(new URL('../image', import.meta.url))])

async function serve(version) {
  docker(['run', '-d', '--name', NAME, '--init', '-p', `127.0.0.1:${PORT}:8090`, ...harden, '-v', `${DATA}:/pb/data`, image(version)])
  for (let i = 0; i < 300; i++) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) return
    await sleep(100)
  }
  throw new Error(`${version} did not become healthy`)
}
// A stopped project only: PocketBase must not be writing while its files are copied.
const remove = () => { docker(['stop', NAME]); docker(['rm', NAME]) }
// Replaces everything in `to` with the contents of `from`.
const copy = (from, to, version) => docker(['run', '--rm', '--network', 'none', ...harden, '-v', `${from}:/src:ro`, '-v', `${to}:/pb/data`,
  image(version), 'sh', '-c', 'find /pb/data -mindepth 1 -delete && cp -a /src/. /pb/data/'])
const runningVersion = () => docker(['exec', NAME, '/pb/pocketbase', '--version']).split(' ').pop()

const signIn = async () => {
  const res = await fetch(`${base}/api/collections/_superusers/auth-with-password`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identity: 'admin@example.com', password }) })
  assert.equal(res.status, 200, 'sign-in')
  return (await res.json()).token
}
const api = async (token, path, body) => {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  assert.equal(res.status, 200, path)
  return res.json()
}
const titles = async (token) => (await api(token, '/api/collections/notes/records')).items.map((r) => r.title).sort()

async function main() {
  cleanup()
  build(older.version, older.sha256)
  build(latest, catalogue().versions[latest].sha256)
  docker(['volume', 'create', DATA])
  docker(['volume', 'create', COPY])
  docker(['run', '-i', '--rm', '--network', 'none', ...harden, '-v', `${DATA}:/pb/data`, image(older.version), '/pb/pocketbase', 'migrate', 'up',
    '--dir=/pb/data/pb_data', '--migrationsDir=/pb/bootstrap'], JSON.stringify({ accounts: [{ email: 'admin@example.com', password }] }))

  await serve(older.version)
  assert.equal(runningVersion(), older.version)
  let token = await signIn()
  await api(token, '/api/collections', { name: 'notes', type: 'base', fields: [{ name: 'title', type: 'text' }] })
  await api(token, '/api/collections/notes/records', { title: 'before' })
  ok(`project on ${older.version} with data`)

  remove()
  copy(DATA, COPY, older.version)
  await serve(latest)
  assert.equal(runningVersion(), latest)
  token = await signIn()
  assert.deepEqual(await titles(token), ['before'])
  await api(token, '/api/collections/notes/records', { title: 'after' })
  ok(`upgraded to ${latest}: sign-in and data kept, new writes work`)

  remove()
  copy(COPY, DATA, older.version)
  await serve(older.version)
  assert.equal(runningVersion(), older.version)
  token = await signIn()
  assert.deepEqual(await titles(token), ['before'])
  ok(`back on ${older.version} from the copy: data as before the upgrade`)
}

try {
  await main()
} catch (e) {
  console.error('FAIL', e.message)
  process.exitCode = 1
} finally {
  cleanup()
}
