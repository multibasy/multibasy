// The only part with the Docker socket. It listens on an internal network shared with the proxy
// alone, and does exactly three things, only to containers that carry the engine label.
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const LABEL = 'multibasy.engine'
export const LABEL_VALUE = 'pocketbase'
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/

// Mirrors ESTIMATED_START_MEMORY_GB.pocketbase in src/lib/server-capacity.ts: this process has no
// database access, so it cannot read that value or the account's own reservations, only apply the
// same floor to a RESTING wake it starts entirely on its own (specs/018's full-server guard).
const ESTIMATED_START_MEMORY_GB = 0.5

async function freeMemoryGb() {
  try {
    const meminfo = await readFile('/proc/meminfo', 'utf8')
    const match = meminfo.match(/^MemAvailable:\s+(\d+) kB/m)
    return match ? (Number(match[1]) * 1024) / 2 ** 30 : null
  } catch {
    return null
  }
}

export function createController({ socketPath = '/var/run/docker.sock', memoryFloorGb = null } = {}) {
  const docker = (method, path) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, timeout: 30_000 }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('timeout', () => req.destroy(new Error('docker timeout')))
    req.on('error', reject)
    req.end()
  })

  async function act(action, name) {
    const found = await docker('GET', `/containers/${name}/json`)
    if (found.status === 404) return [404, { error: 'not found' }]
    if (found.status !== 200) return [502, { error: 'docker inspect failed' }]
    const info = JSON.parse(found.body)
    // Refuse anything that is not an engine container, and say no more than for a missing one.
    if (info.Config?.Labels?.[LABEL] !== LABEL_VALUE) return [404, { error: 'not found' }]
    if (action === 'inspect') return [200, { running: info.State?.Running === true }]
    // The full-server guard applies here too: a RESTING container wakes with no panel involved
    // at all, so this is the only place that can refuse it on memory grounds.
    if (action === 'start' && memoryFloorGb !== null) {
      const free = await freeMemoryGb()
      if (free !== null && free - ESTIMATED_START_MEMORY_GB < memoryFloorGb) {
        return [503, { error: 'not enough memory free on this server right now' }]
      }
    }
    // By id, so the container acted on is the one whose label was checked.
    const query = action === 'stop' ? '?t=10' : ''
    const done = await docker('POST', `/containers/${info.Id}/${action}${query}`)
    if (done.status !== 204 && done.status !== 304) return [502, { error: `docker ${action} failed` }]
    return [200, { running: action === 'start' }]
  }

  return http.createServer(async (req, res) => {
    const [, action, name, extra] = req.url.split('/')
    const wanted = action === 'inspect' ? 'GET' : 'POST'
    let answer = [404, { error: 'no such action' }]
    try {
      if (['start', 'stop', 'inspect'].includes(action) && req.method === wanted && NAME.test(name ?? '') && extra === undefined) {
        answer = await act(action, name)
      }
    } catch (e) {
      console.error('controller', action, name, e.message)
      answer = [502, { error: 'docker unreachable' }]
    }
    res.writeHead(answer[0], { 'content-type': 'application/json' }).end(JSON.stringify(answer[1]))
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createController({
    memoryFloorGb: process.env.MEMORY_FLOOR_GB !== undefined ? Number(process.env.MEMORY_FLOOR_GB) : null,
  }).listen(Number(process.env.PORT || 8070), () => console.log('controller ready'))
}
