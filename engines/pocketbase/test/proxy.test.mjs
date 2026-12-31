import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createServer } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProxy, forwardHeaders } from '../router/proxy.mjs'

const listen = (server, port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (check, ms = 3000) => { const t = Date.now(); while (!check()) { assert.ok(Date.now() - t < ms, 'timed out'); await sleep(10) } }

// A pretend project: a controller and an upstream that only listens while "running". `panel`,
// when given, stands in for the panel's own wake endpoint: a function of the request body to an
// answer object, or the string 'down' for one that cannot be reached at all.
async function setup(t, { route = {}, running = false, stopMs = 0, tickMs = 20, panel = undefined, ...proxyOptions } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-'))
  const actions = []
  const panelCalls = []
  let upstream = null
  let port = 0
  const up = async () => {
    upstream = http.createServer((req, res) => {
      if (req.url === '/stream') { res.writeHead(200); res.write('open\n'); return }
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => res.end(`${req.method} ${req.url} ${body}`))
    })
    await listen(upstream, port)
    port = upstream.address().port
  }
  const down = async () => {
    if (!upstream) return
    const gone = new Promise((r) => upstream.close(r))
    upstream.closeAllConnections()
    await gone
    upstream = null
  }
  await up(); await down() // reserve a port
  if (running) await up()
  const controller = await listen(http.createServer(async (req, res) => {
    const [, action] = req.url.split('/')
    actions.push(action)
    if (action === 'start' && !upstream) await up()
    if (action === 'stop') { await sleep(stopMs); await down(); actions.push('stopped') }
    res.end(JSON.stringify({ running: Boolean(upstream) }))
  }))
  const routesFile = join(dir, 'routes.json')
  const statusFile = join(dir, 'status.json')
  const write = (patch = {}) => writeFileSync(routesFile, JSON.stringify({ projects: [{ container: 'p-pb', hosts: ['p.test'], idleMinutes: 1, ...route, ...patch }], routerSecret: 'test-secret' }))
  write()
  let panelServer = null
  let panelWakeUrl = null
  if (panel === 'down') {
    // A real server, closed right away: nothing answers there, but the port is real (refused
    // fast), not a DNS failure that could behave differently.
    const dead = await listen(http.createServer())
    panelWakeUrl = `http://127.0.0.1:${dead.address().port}/wake`
    await new Promise((r) => dead.close(r))
  } else if (panel !== undefined) {
    panelServer = await listen(http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', async () => {
        const parsed = JSON.parse(body || '{}')
        panelCalls.push({ secret: req.headers['x-multibasy-router'], body: parsed })
        const answer = typeof panel === 'function' ? await panel(parsed, { up }) : panel
        res.writeHead(answer.ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
      })
    }))
    panelWakeUrl = `http://127.0.0.1:${panelServer.address().port}/wake`
  }
  const proxy = await listen(createProxy({
    routesFile, statusFile, controller: `http://127.0.0.1:${controller.address().port}`,
    upstream: () => ({ host: '127.0.0.1', port }), tickMs, minute: 200, log: () => {},
    panelWakeUrl, panelWakeTimeoutMs: 2000, ...proxyOptions,
  }))
  t.after(async () => {
    proxy.closeAllConnections(); proxy.close(); controller.close(); await down()
    if (panelServer) panelServer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const request = (path = '/', { method = 'GET', host = 'p.test', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.address().port, path, method, headers: { host, ...headers }, agent: false }, (res) => {
      let text = ''
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve([res.statusCode, text]))
    })
    req.on('error', reject)
    req.end(body)
  })
  const stream = () => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: proxy.address().port, path: '/stream', headers: { host: 'p.test' }, agent: false }, (res) => res.once('data', () => resolve(req)))
  })
  return { request, stream, actions, write, down, statusFile, routesFile, panelCalls }
}

test('the first request starts the project and its body arrives whole', async (t) => {
  const { request, actions } = await setup(t)
  assert.deepEqual(await request('/a', { method: 'POST', body: 'hello' }), [200, 'POST /a hello'])
  assert.equal(actions.filter((a) => a === 'start').length, 1)
})

test('many requests at once start it once', async (t) => {
  const { request, actions } = await setup(t)
  const answers = await Promise.all(Array.from({ length: 20 }, () => request()))
  assert.ok(answers.every(([s]) => s === 200))
  assert.equal(actions.filter((a) => a === 'start').length, 1)
})

test('it stops after the quiet period and wakes again', async (t) => {
  const { request, actions } = await setup(t)
  await request()
  await until(() => actions.includes('stopped'))
  assert.equal((await request())[0], 200)
})

test('a request arriving while a stop is under way is not dropped', async (t) => {
  const { request, actions } = await setup(t, { stopMs: 300 })
  await request()
  await until(() => actions.includes('stop'))
  assert.ok(!actions.includes('stopped'))
  const late = await Promise.all([request('/late1'), request('/late2', { method: 'POST', body: 'x' })])
  assert.deepEqual(late, [[200, 'GET /late1 '], [200, 'POST /late2 x']])
  assert.deepEqual(actions.filter((a) => a !== 'inspect'), ['start', 'stop', 'stopped', 'start'])
})

test('an open stream keeps it awake; closing it lets it sleep', async (t) => {
  const { stream, actions } = await setup(t)
  const open = await stream()
  await sleep(600)
  assert.ok(!actions.includes('stop'))
  open.destroy()
  await until(() => actions.includes('stopped'))
})

test('an open stream reports as current the whole time, not stuck at whenever it opened', async (t) => {
  const { stream, statusFile } = await setup(t, { tickMs: 20 })
  const open = await stream()
  await sleep(100)
  const whileOpen = JSON.parse(readFileSync(statusFile)).projects['p-pb'].lastActiveAt
  assert.ok(Date.now() - Date.parse(whileOpen) < 100, 'should read as current while the stream is still open')
  const beforeClose = Date.now()
  open.destroy()
  await sleep(100)
  const afterClose = JSON.parse(readFileSync(statusFile)).projects['p-pb'].lastActiveAt
  assert.ok(Date.parse(afterClose) <= beforeClose + 20, 'should stop advancing once the stream is closed')
})

test('idle 0 means never sleep, and it is brought up without a request', async (t) => {
  const { actions } = await setup(t, { route: { idleMinutes: 0 } })
  await until(() => actions.includes('start'))
  await sleep(600)
  assert.ok(!actions.includes('stop'))
})

test('a project already running is adopted and later put to sleep', async (t) => {
  const { actions } = await setup(t, { running: true })
  await until(() => actions.includes('stopped'))
  assert.ok(!actions.includes('start'))
})

test('a container stopped behind its back is started again for the next request', async (t) => {
  const { request, down, actions } = await setup(t, { route: { idleMinutes: 0 } })
  await request()
  await down()
  assert.deepEqual(await request('/b', { method: 'POST', body: 'kept' }), [200, 'POST /b kept'])
  assert.equal(actions.filter((a) => a === 'start').length, 2)
})

test('paused projects are not woken and are left to whoever paused them; unknown hosts get 404', async (t) => {
  const { request, write, actions } = await setup(t)
  await request()
  await sleep(30)
  write({ paused: true })
  // Longer than the quiet period: an upgrade or restore runs the project while it is paused.
  await sleep(500)
  assert.ok(!actions.includes('stop'))
  assert.equal((await request())[0], 503)
  assert.equal(actions.filter((a) => a === 'start').length, 1)
  assert.equal((await request('/', { host: 'nobody.test' }))[0], 404)
  assert.equal(actions.filter((a) => a === 'start').length, 1)
})

test('a broken routes file keeps the last good one, and status is written', async (t) => {
  const { request, routesFile, statusFile } = await setup(t)
  await request()
  writeFileSync(routesFile, '{ half')
  await sleep(60)
  assert.equal((await request())[0], 200)
  const written = JSON.parse(readFileSync(statusFile))
  assert.equal(written.projects['p-pb'].running, true)
  assert.ok(!Number.isNaN(Date.parse(written.generatedAt)))
})

test('status.json is re-stamped on a heartbeat even with nothing new to report', async (t) => {
  const { statusFile } = await setup(t, { tickMs: 20, statusHeartbeatMs: 50 })
  await until(() => { try { return Boolean(JSON.parse(readFileSync(statusFile)).generatedAt) } catch { return false } })
  const first = JSON.parse(readFileSync(statusFile)).generatedAt
  await until(() => JSON.parse(readFileSync(statusFile)).generatedAt !== first, 2000)
})

test('a pause holds from the moment it is written, without waiting for the next tick', async (t) => {
  const { request, write, actions } = await setup(t, { tickMs: 60_000 })
  await sleep(30)
  write({ paused: true })
  assert.equal((await request())[0], 503)
  assert.ok(!actions.includes('start'))
})

test('an unknown host gets 404 and never reaches the controller to start anything', async (t) => {
  const { request, actions } = await setup(t)
  for (const host of ['nobody.test', 'p.test.evil', '10.0.2.1', '']) assert.equal((await request('/', { host }))[0], 404, host)
  assert.ok(!actions.includes('start'))
})

test('forwarded headers are kept only from the router, and its secret never reaches a project', () => {
  const sent = { host: 'p.test', 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '1.2.3.4', 'x-forwarded-proto': 'https', forwarded: 'for=1.2.3.4' }
  const fromRouter = forwardHeaders({ ...sent, 'x-multibasy-router': 's3cret' }, '::ffff:198.51.100.1', 's3cret')
  assert.deepEqual(fromRouter, sent)
  for (const [given, secret] of [[undefined, 's3cret'], ['guess', 's3cret'], ['', ''], ['x', null]]) {
    const headers = forwardHeaders(given === undefined ? sent : { ...sent, 'x-multibasy-router': given }, '::ffff:198.51.100.1', secret)
    assert.deepEqual(headers, { host: 'p.test', 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.1', 'x-forwarded-proto': 'http' })
  }
})

test('starts across projects are limited, and every waiting request is still answered', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-'))
  let now = 0
  let most = 0
  const upstream = await listen(http.createServer((req, res) => res.end('ok')))
  const controller = await listen(http.createServer(async (req, res) => {
    if (req.url.startsWith('/start/')) { most = Math.max(most, ++now); await sleep(80); now-- }
    res.end(JSON.stringify({ running: false }))
  }))
  const routesFile = join(dir, 'routes.json')
  writeFileSync(routesFile, JSON.stringify({ projects: Array.from({ length: 7 }, (_, i) => ({ container: `c${i}`, hosts: [`c${i}.test`] })) }))
  const proxy = await listen(createProxy({ routesFile, controller: `http://127.0.0.1:${controller.address().port}`,
    upstream: () => ({ host: '127.0.0.1', port: upstream.address().port }), maxStarts: 2, log: () => {} }))
  t.after(() => { proxy.close(); controller.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }) })
  const statuses = await Promise.all(Array.from({ length: 7 }, (_, i) => new Promise((resolve) =>
    http.get({ host: '127.0.0.1', port: proxy.address().port, headers: { host: `c${i}.test` }, agent: false }, (res) => { res.resume(); resolve(res.statusCode) }))))
  assert.deepEqual(statuses, Array(7).fill(200))
  assert.equal(most, 2)
})

test('a broken or strange answer fails that request only; the proxy keeps serving', async (t) => {
  let reply = ''
  const raw = createServer((socket) => socket.once('data', (data) => {
    socket.on('error', () => {})
    socket.end(String(data).startsWith('GET /api/health') ? 'HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n' : reply)
  }))
  await listen(raw)
  const dir = mkdtempSync(join(tmpdir(), 'proxy-raw-'))
  const routesFile = join(dir, 'routes.json')
  writeFileSync(routesFile, JSON.stringify({ projects: [{ container: 'p-pb', hosts: ['p.test'] }] }))
  const controller = await listen(http.createServer((req, res) => res.end('{"running":true}')))
  const proxy = await listen(createProxy({
    routesFile, controller: `http://127.0.0.1:${controller.address().port}`,
    upstream: () => ({ host: '127.0.0.1', port: raw.address().port }), log: () => {},
  }))
  t.after(() => { proxy.closeAllConnections(); proxy.close(); controller.close(); raw.close(); rmSync(dir, { recursive: true, force: true }) })
  const status = () => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: proxy.address().port, headers: { host: 'p.test' }, agent: false, timeout: 2000 }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
      res.on('error', () => resolve('cut'))
      res.on('close', () => resolve(res.complete ? res.statusCode : 'cut'))
    })
    req.on('error', () => resolve('cut'))
    req.on('timeout', () => { req.destroy(); resolve('hung') })
  })

  for (const broken of [
    'HTTP/1.1 099 Low\r\n\r\n',
    'HTTP/1.1 000 Zero\r\n\r\n',
    'HTTP/1.1 1000 High\r\n\r\n',
    'HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade\r\n\r\n',
    'HTTP/1.1 200 OK\r\nbad header: \u0001\r\n\r\n',
    'not http at all\r\n\r\n',
    '',
  ]) {
    reply = broken
    assert.equal(await status(), 502, JSON.stringify(broken))
  }
  reply = 'HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort'
  assert.equal(await status(), 'cut')
  reply = 'HTTP/1.1 204 No Content\r\n\r\n'
  assert.equal(await status(), 204)
})

// ASLEEP (specs/018): only this state ever calls the panel. RESTING (idleMinutes-based sleep,
// the pre-existing behaviour tested above) never does, panel reachable or not.

test('an asleep project asks the panel, which starts it itself; the controller is never told to start', async (t) => {
  const { request, actions, panelCalls } = await setup(t, { route: { asleep: true }, panel: async (_body, { up }) => { await up(); return { ok: true } } })
  assert.deepEqual(await request('/a', { method: 'POST', body: 'hello' }), [200, 'POST /a hello'])
  assert.equal(actions.filter((a) => a === 'start').length, 0)
  assert.equal(panelCalls.length, 1)
  assert.equal(panelCalls[0].secret, 'test-secret')
  assert.equal(panelCalls[0].body.name, 'p-pb')
})

test('many requests at once for one asleep project ask the panel exactly once', async (t) => {
  const { request, panelCalls } = await setup(t, { route: { asleep: true }, panel: async (_body, { up }) => { await up(); return { ok: true } } })
  const answers = await Promise.all(Array.from({ length: 20 }, () => request()))
  assert.ok(answers.every(([s]) => s === 200))
  assert.equal(panelCalls.length, 1)
})

test('the panel refusing an asleep project is a 503 that says only that it is asleep', async (t) => {
  const { request, panelCalls } = await setup(t, { route: { asleep: true }, panel: { ok: false } })
  const [status, body] = await request()
  assert.equal(status, 503)
  assert.ok(!/account|limit|owner/i.test(body))
  assert.equal(panelCalls.length, 1)
})

test('the panel unreachable refuses the same way, not differently', async (t) => {
  const { request } = await setup(t, { route: { asleep: true }, panel: 'down' })
  assert.equal((await request())[0], 503)
})

test('no panel configured at all refuses an asleep project outright, never silently serving it', async (t) => {
  const { request, actions } = await setup(t, { route: { asleep: true } })
  assert.equal((await request())[0], 503)
  assert.equal(actions.filter((a) => a === 'start').length, 0)
})

test('an address that keeps trying to wake asleep projects is rate-limited before the panel is asked', async (t) => {
  const { request, panelCalls } = await setup(t, {
    route: { asleep: true }, panel: { ok: false }, wakeAttemptsPerAddress: 2, wakeAttemptWindowMs: 60_000,
  })
  await request('/1'); await request('/2')
  const [status, body] = await request('/3')
  assert.equal(status, 503)
  assert.match(body, /slow down/)
  // Still only the first two reached the panel - the third never got that far.
  assert.equal(panelCalls.length, 2)
})

test('an already-RESTING project is never rate-limited or sent to the panel, even if also marked asleep by mistake', async (t) => {
  // Defensive: asleep + already up (adopted as running) must serve directly, not ask anything.
  const { request, panelCalls } = await setup(t, { route: { asleep: true, idleMinutes: 0 }, running: true })
  await sleep(100)
  assert.equal((await request())[0], 200)
  assert.equal(panelCalls.length, 0)
})

test('the wake rate limit counts by the trusted forwarded address, not the socket peer shared by everyone behind a gateway', async (t) => {
  const { request, panelCalls } = await setup(t, {
    route: { asleep: true }, panel: { ok: false }, wakeAttemptsPerAddress: 1, wakeAttemptWindowMs: 60_000,
  })
  // No router secret on these requests, so the socket peer (every request here, in this test)
  // governs: the second visitor, on a different real address in production, would still share it
  // behind a plain gateway - this one request already exhausts the limit for that shared peer.
  await request('/1')
  const [status, body] = await request('/2')
  assert.equal(status, 503)
  assert.match(body, /slow down/)
  assert.equal(panelCalls.length, 1)
})

test('rate limit entries expire and do not accumulate forever', async (t) => {
  const { request, panelCalls } = await setup(t, {
    route: { asleep: true }, panel: { ok: false }, wakeAttemptsPerAddress: 1, wakeAttemptWindowMs: 30,
  })
  await request('/1')
  await sleep(80) // past the window, and at least one prune tick (tickMs: 20 in setup)
  const [status] = await request('/2')
  assert.equal(status, 503) // still refused - this is the panel's own answer, not the rate limit
  assert.equal(panelCalls.length, 2) // but it did reach the panel again, proving the limit reset
})

test('a trusted caller (valid router secret) is rate-limited by its own forwarded address, two of them counted separately', async (t) => {
  const { request, panelCalls } = await setup(t, {
    route: { asleep: true }, panel: { ok: false }, wakeAttemptsPerAddress: 1, wakeAttemptWindowMs: 60_000,
  })
  const trusted = (forwardedFor) => ({ 'x-multibasy-router': 'test-secret', 'x-forwarded-for': forwardedFor })
  await request('/1', { headers: trusted('1.2.3.4') })
  // Same visitor address again, still refused by the rate limit (no second panel call for it)
  const [blocked] = await request('/2', { headers: trusted('1.2.3.4') })
  assert.equal(blocked, 503)
  assert.equal(panelCalls.length, 1)
  // A different forwarded address, still trusted: its own, fresh allowance.
  await request('/3', { headers: trusted('5.6.7.8') })
  assert.equal(panelCalls.length, 2)
})

test('the proxy briefly believing a project is still up, when it stopped behind its back, still ends up asking the panel - never serves past a sibling put asleep underneath it', async (t) => {
  // A large tickMs: nothing here should be explained by reap() or adopt() correcting s.up on its
  // own clock - the point is that the request path itself recovers, with no help from either.
  const { request, down, write, panelCalls } = await setup(t, {
    route: { idleMinutes: 5 }, running: true, panel: { ok: false }, tickMs: 60_000,
  })
  // A real request first, so s.up becomes genuinely true (not merely configured as running).
  assert.equal((await request())[0], 200)

  // The container stops with nothing telling the proxy - exactly what a direct stop (today's
  // transfer flow, or tomorrow's auto-sleep) looks like from here, as opposed to the proxy's own
  // reap(), which clears s.up itself before it ever touches the container.
  await down()
  write({ asleep: true })

  // s.up is still stale-true: this request's gate at the top of the handler sees "up" and skips
  // the rate limiter and the panel entirely on this first attempt - but there is nothing left to
  // connect to, so it cannot possibly be served. The existing retry-once-on-connection-failure
  // path (send()'s up.on('error', ...)) sets s.up = false and re-enters ensure() -> start(), which
  // checks route.asleep fresh regardless of how it got there, and asks the panel for real.
  const [status, body] = await request()
  assert.equal(status, 503)
  assert.match(body, /asleep/)
  assert.equal(panelCalls.length, 1)
})
