import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createController } from '../router/controller.mjs'

const listen = (server, at) => new Promise((r) => server.listen(at, () => r(server)))

async function setup(t, { memoryFloorGb = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctl-'))
  const calls = []
  const containers = {
    mine: { Id: 'id-mine', Config: { Labels: { 'multibasy.engine': 'pocketbase' }, Env: ['SECRET=1'] }, State: { Running: false } },
    other: { Id: 'id-other', Config: { Labels: {} }, State: { Running: true } },
  }
  const docker = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`)
    const m = req.url.match(/^\/containers\/([^/]+)\/json$/)
    if (!m) return res.writeHead(204).end()
    const c = containers[m[1]]
    res.writeHead(c ? 200 : 404).end(JSON.stringify(c ?? {}))
  })
  await listen(docker, join(dir, 'docker.sock'))
  const ctl = await listen(createController({ socketPath: join(dir, 'docker.sock'), memoryFloorGb }), 0)
  t.after(() => { docker.close(); ctl.close(); rmSync(dir, { recursive: true, force: true }) })
  const ask = async (method, path) => {
    const res = await fetch(`http://127.0.0.1:${ctl.address().port}${path}`, { method })
    return [res.status, await res.json()]
  }
  return { ask, calls }
}

test('starts, stops and inspects a labelled container, acting by id', async (t) => {
  const { ask, calls } = await setup(t)
  assert.deepEqual(await ask('GET', '/inspect/mine'), [200, { running: false }])
  assert.deepEqual(await ask('POST', '/start/mine'), [200, { running: true }])
  assert.deepEqual(await ask('POST', '/stop/mine'), [200, { running: false }])
  assert.ok(calls.includes('POST /containers/id-mine/start'))
  assert.ok(calls.includes('POST /containers/id-mine/stop?t=10'))
})

test('a container without the engine label is never touched and looks missing', async (t) => {
  const { ask, calls } = await setup(t)
  for (const [method, path] of [['POST', '/start/other'], ['POST', '/stop/other'], ['GET', '/inspect/other']]) {
    assert.deepEqual(await ask(method, path), await ask(method, path.replace('other', 'absent')))
  }
  assert.ok(calls.every((c) => c.startsWith('GET ')), calls.join())
})

test('nothing but the three actions reaches docker', async (t) => {
  const { ask, calls } = await setup(t)
  for (const [method, path] of [
    ['POST', '/remove/mine'], ['POST', '/create/mine'], ['GET', '/start/mine'], ['DELETE', '/stop/mine'],
    ['POST', '/start/mine/extra'], ['POST', '/start/..%2F..%2Fimages'], ['POST', '/start/mine?signal=KILL'], ['GET', '/containers/json'],
  ]) {
    assert.equal((await ask(method, path))[0], 404, `${method} ${path}`)
  }
  assert.deepEqual(calls, [])
})

// The full-server guard (specs/018): a RESTING wake goes through this process alone, panel or no
// panel, so it is the only place that can apply the memory floor to that one case.

test('refuses to start when free memory would fall under an absurdly high floor', async (t) => {
  const { ask, calls } = await setup(t, { memoryFloorGb: 1_000_000 })
  assert.deepEqual(await ask('POST', '/start/mine'), [503, { error: 'not enough memory free on this server right now' }])
  assert.ok(!calls.some((c) => c.includes('/start')), 'docker was never asked to start it')
})

test('a stop or inspect is never blocked by the memory floor, only a start', async (t) => {
  const { ask } = await setup(t, { memoryFloorGb: 1_000_000 })
  assert.deepEqual(await ask('GET', '/inspect/mine'), [200, { running: false }])
  assert.deepEqual(await ask('POST', '/stop/mine'), [200, { running: false }])
})

test('with no floor configured, a start is never blocked on memory grounds', async (t) => {
  const { ask } = await setup(t, { memoryFloorGb: null })
  assert.deepEqual(await ask('POST', '/start/mine'), [200, { running: true }])
})
