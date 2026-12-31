// Faces the internet, holds no Docker socket. Routes by host name, asks the controller to start a
// sleeping project, holds requests until it is healthy, and stops it after a quiet period.
// It depends on the routes file and the controller only, so it keeps working while the panel is down.
import http from 'node:http'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createHash, timingSafeEqual } from 'node:crypto'

export const DEFAULT_IDLE_MINUTES = 60
export const ROUTER_HEADER = 'x-multibasy-router'

const digest = (text) => createHash('sha256').update(text).digest()

const routerHeaderMatches = (headers, secret) => {
  const given = headers[ROUTER_HEADER]
  return Boolean(secret) && typeof given === 'string' && timingSafeEqual(digest(given), digest(secret))
}

// The same visitor address `forwardHeaders` trusts enough to forward on: only when this request
// itself carries a valid router secret (set by something already configured to tell us the real
// address, such as the gateway in front of this proxy) is its own X-Forwarded-For believed; every
// other request is identified by the raw socket peer, which behind a plain reverse proxy is the
// gateway itself for everyone - the safe default when nothing establishes more.
function trustedClientAddress(headers, remoteAddress, secret) {
  if (routerHeaderMatches(headers, secret)) {
    const forwarded = headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim()
    if (typeof headers['x-real-ip'] === 'string' && headers['x-real-ip'].trim()) return headers['x-real-ip'].trim()
  }
  return (remoteAddress || '').replace(/^::ffff:/, '')
}

// Who the project is told the visitor is. Published on a host address, every connection (the router's too) arrives
// from the same gateway, so the router is recognised by a secret its router files add, not by its address.
export function forwardHeaders(incoming, remoteAddress, secret) {
  const headers = { ...incoming }
  delete headers[ROUTER_HEADER] // project code must never see it
  if (routerHeaderMatches(incoming, secret)) return headers
  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) delete headers[name]
  }
  const address = (remoteAddress || '').replace(/^::ffff:/, '')
  return { ...headers, 'x-forwarded-for': address, 'x-real-ip': address, 'x-forwarded-proto': 'http' }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function createProxy({
  routesFile,
  statusFile = null,
  controller = 'http://controller:8070',
  upstream = (container) => ({ host: container, port: 8090 }),
  tickMs = 1000,
  startTimeoutMs = 60_000,
  minute = 60_000,
  maxStarts = 4,
  // Only an ASLEEP project's wake calls the panel at all (specs/018: ACTIVE/RESTING/ASLEEP) — a
  // RESTING one still wakes through the controller alone, panel up or down. null disables it: any
  // such project then simply cannot be woken, which is the safe failure, never a silent bypass.
  panelWakeUrl = null,
  // The panel's own answer can take as long as a real start does - the same ceiling as any other
  // wake, not an arbitrarily shorter one that would 503 a visitor mid-start.
  panelWakeTimeoutMs = startTimeoutMs,
  // Per address, not per project: a visitor hammering any one asleep project's host, or trying
  // several, must not be able to spam the panel.
  wakeAttemptsPerAddress = 10,
  wakeAttemptWindowMs = 60_000,
  // report() only rewrites status.json when a project's own state changes, so its age alone
  // cannot tell a reader "the proxy is alive but quiet" from "the proxy stopped writing" -
  // stamped and re-written at least this often regardless, so a reader can tell the two apart
  // (specs/018: an auto-sleep decision must never mistake a stale file for an empty one).
  statusHeartbeatMs = 2 * 60_000,
  log = (...a) => console.log(new Date().toISOString(), ...a),
}) {
  let hosts = new Map()
  let routes = new Map() // container -> route
  let loadedAt = 0
  const state = new Map()
  let routerSecret = null
  let starts = 0
  const queue = []
  const wakeAttempts = new Map() // address -> { count, resetAt }

  const get = (name) => {
    if (!state.has(name)) state.set(name, { up: false, starting: null, stopping: null, inflight: 0, last: Date.now() })
    return state.get(name)
  }

  const call = async (action, name) => {
    const res = await fetch(`${controller}/${action}/${name}`, {
      method: action === 'inspect' ? 'GET' : 'POST',
      signal: AbortSignal.timeout(40_000),
    })
    if (!res.ok) throw new Error(`controller ${action}: HTTP ${res.status}`)
    return res.json()
  }

  // True the first `wakeAttemptsPerAddress` times in a rolling window, false after — a flat
  // refusal, not a queue; an address that keeps tripping it is trying something, not waiting.
  function allowWakeAttempt(address) {
    const now = Date.now()
    const entry = wakeAttempts.get(address)
    if (!entry || now >= entry.resetAt) {
      wakeAttempts.set(address, { count: 1, resetAt: now + wakeAttemptWindowMs })
      return true
    }
    if (entry.count >= wakeAttemptsPerAddress) return false
    entry.count++
    return true
  }

  // Otherwise every address that ever tried to wake something stays in memory forever.
  function pruneWakeAttempts() {
    const now = Date.now()
    for (const [address, entry] of wakeAttempts) if (now >= entry.resetAt) wakeAttempts.delete(address)
  }

  // The only call this process ever makes to the panel: may this ASLEEP project wake? The panel
  // claims the slot (or frees one, or refuses) and does the real start itself; by the time this
  // resolves true the container is already up, so the caller does not go through the controller.
  async function askPanel(name) {
    if (!panelWakeUrl) return false
    try {
      const res = await fetch(panelWakeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [ROUTER_HEADER]: routerSecret ?? '' },
        body: JSON.stringify({ name }),
        signal: AbortSignal.timeout(panelWakeTimeoutMs),
      })
      if (!res.ok) return false
      return (await res.json())?.ok === true
    } catch (e) {
      log('panel wake unreachable', name, e.message)
      return false
    }
  }

  const healthy = (name) => new Promise((resolve) => {
    const req = http.get({ ...upstream(name), path: '/api/health', timeout: 1000, agent: false }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('error', () => resolve(false))
    req.on('timeout', () => req.destroy())
  })

  // At most maxStarts projects start at once, whoever is asking.
  async function takeSlot() {
    if (starts < maxStarts) return void starts++
    await new Promise((resolve, reject) => {
      const waiter = { resolve, timer: setTimeout(() => {
        queue.splice(queue.indexOf(waiter), 1)
        reject(new Error('too many projects starting'))
      }, startTimeoutMs) }
      queue.push(waiter)
    })
  }
  // The slot passes straight to the next in line, so the count only drops when nobody waits.
  function freeSlot() {
    const next = queue.shift()
    if (!next) return void starts--
    clearTimeout(next.timer)
    next.resolve()
  }

  async function start(name) {
    await takeSlot()
    try {
      const route = routes.get(name)
      if (route?.paused) throw new Error('paused')
      const t0 = Date.now()
      if (route?.asleep) {
        // The panel does the claim and the real start; this process only waits on it. Reusing
        // ensure()'s own single-flight (s.starting below) means 20 requests at once for the same
        // asleep project still ask the panel exactly once.
        if (!(await askPanel(name))) throw new Error('asleep')
        log('woke (panel)', name, `${Date.now() - t0}ms`)
        return
      }
      await call('start', name)
      while (!(await healthy(name))) {
        if (Date.now() - t0 > startTimeoutMs) throw new Error('not healthy in time')
        await sleep(50)
      }
      log('woke', name, `${Date.now() - t0}ms`)
    } finally {
      freeSlot()
    }
  }

  async function ensure(name) {
    const s = get(name)
    // A stop that has begun is waited out, then the project is started again.
    while (s.stopping) await s.stopping
    // Paused while this request waited: nothing may start it, an upgrade or restore could be running.
    if (routes.get(name)?.paused) throw new Error('paused')
    if (s.up) return
    s.starting ??= start(name)
      .then(() => { s.up = true; s.last = Date.now() })
      .finally(() => { s.starting = null })
    await s.starting
  }

  // Running containers this process did not start (after a restart, or started by the panel).
  async function adopt() {
    for (const name of routes.keys()) {
      const s = get(name)
      if (s.starting || s.stopping) continue
      try {
        const { running } = await call('inspect', name)
        if (running && !s.up && !s.starting && !s.stopping) { s.up = true; s.last = Date.now() }
        if (!running && !s.starting) s.up = false
      } catch (e) {
        log('inspect failed', name, e.message)
      }
    }
  }

  function load() {
    try {
      const mtime = statSync(routesFile).mtimeMs
      if (mtime === loadedAt) return false
      const file = JSON.parse(readFileSync(routesFile, 'utf8'))
      const list = file.projects
      const nextHosts = new Map()
      const nextRoutes = new Map()
      for (const route of list) {
        nextRoutes.set(route.container, route)
        for (const host of route.hosts) nextHosts.set(host.toLowerCase(), route.container)
      }
      routerSecret = file.routerSecret ?? null
      hosts = nextHosts
      routes = nextRoutes
      loadedAt = mtime
      for (const name of state.keys()) if (!routes.has(name)) state.delete(name)
      return true
    } catch (e) {
      log('routes not loaded, keeping the last good ones:', e.message)
      return false
    }
  }

  function reap() {
    for (const [name, s] of state) {
      const route = routes.get(name)
      // Paused means the proxy leaves it alone. Whoever paused it stops it, and may be running it on
      // purpose: an upgrade or restore starts a paused project to check it.
      if (!route || route.paused || !s.up || s.stopping || s.starting) continue
      const idle = route.idleMinutes ?? DEFAULT_IDLE_MINUTES
      const expired = idle > 0 && s.inflight === 0 && Date.now() - s.last >= idle * minute
      if (!expired) continue
      s.up = false
      s.stopping = call('stop', name)
        .then(() => log('slept', name))
        .catch((e) => { s.up = true; s.last = Date.now(); log('stop failed', name, e.message) })
        .finally(() => { s.stopping = null })
    }
  }

  let writtenProjects = ''
  let lastWriteAt = 0
  function report() {
    if (!statusFile) return
    const now = Date.now()
    // An open connection (a Realtime subscription, a long poll) only ever touches s.last when it
    // closes (the send() handler below) - reap() already treats inflight > 0 as active regardless
    // of s.last's age, and this must agree, or a project with a live client connected the whole
    // time would still report as idle since whenever that connection opened.
    const projects = JSON.stringify(Object.fromEntries([...state].map(([name, s]) =>
      [name, { running: s.up, lastActiveAt: new Date(s.inflight > 0 ? now : s.last).toISOString() }])))
    if (projects === writtenProjects && now - lastWriteAt < statusHeartbeatMs) return
    try {
      writeFileSync(`${statusFile}.tmp`, `{"generatedAt":${JSON.stringify(new Date(now).toISOString())},"projects":${projects}}`)
      renameSync(`${statusFile}.tmp`, statusFile)
      writtenProjects = projects
      lastWriteAt = now
    } catch (e) {
      log('status not written:', e.message)
    }
  }

  // Projects that never sleep are brought up without waiting for a request (after a reboot).
  function wakeAlwaysOn() {
    for (const [name, route] of routes) {
      if (route.idleMinutes === 0 && !route.paused && !get(name).up) ensure(name).catch((e) => log('wake failed', name, e.message))
    }
  }

  // A project's answer is its own code's doing. Whatever it sends fails that one request, never the proxy,
  // which every other project depends on.
  function refuse(res, name, error) {
    log('upstream', name, error.code || error.message)
    try {
      if (res.headersSent) return void res.destroy()
      res.writeHead(502).end()
    } catch {
      res.destroy()
    }
  }

  // ensure() failing is never just "upstream trouble" (refuse()'s case): it means nothing was
  // ever reachable to answer at all, which the visitor is told differently depending on why. Used
  // both on the first attempt and on the retry send() makes for a project it believed was already
  // up (a stale s.up, from a container stopped by something other than this proxy's own reap())
  // — that retry must land on the exact same wording, not the generic 502 refuse() gives for an
  // upstream that answered badly once it was reached.
  function wakeFailed(res, name, error) {
    log('wake failed', name, error.message)
    if (res.headersSent) return void res.destroy()
    if (error.message === 'asleep') {
      res.writeHead(503, { 'retry-after': '60' })
      return void res.end('This app is asleep. Try again in a minute.')
    }
    res.writeHead(503, { 'retry-after': '5' })
    res.end('project could not start')
  }

  function send(req, res, name, retried) {
    const s = get(name)
    const headers = forwardHeaders(req.headers, req.socket.remoteAddress, routerSecret)
    const up = http.request({ ...upstream(name), method: req.method, path: req.url, headers, agent: false })
    let connected = false
    up.on('socket', (socket) => socket.once('connect', () => { connected = true; req.pipe(up) }))
    up.on('response', (r) => {
      try {
        r.on('error', (e) => refuse(res, name, e))
        res.writeHead(r.statusCode, r.headers)
        res.flushHeaders()
        r.pipe(res)
      } catch (e) {
        up.destroy()
        refuse(res, name, e)
      }
    })
    // Upgrades are not offered; without this an unasked 101 would leave the visitor waiting.
    up.on('upgrade', (_r, socket) => {
      socket.destroy()
      refuse(res, name, new Error('unasked protocol upgrade'))
    })
    up.on('error', async (e) => {
      if (res.destroyed) return
      try {
        // Nothing of the request was sent yet: the container had stopped behind our back. Start it once more.
        if (!connected && !retried) {
          s.up = false
          await ensure(name)
          return send(req, res, name, true)
        }
        refuse(res, name, e)
      } catch (err) {
        wakeFailed(res, name, err)
      }
    })
    res.once('close', () => up.destroy())
  }

  const server = http.createServer(async (req, res) => {
    const host = (req.headers.host || '').split(':')[0].toLowerCase()
    // Read before every request, so that a pause holds from the moment the file is written.
    if (load()) adopt().then(wakeAlwaysOn)
    const name = hosts.get(host)
    if (!name) return void res.writeHead(404).end('unknown project')
    const route = routes.get(name)
    if (route.paused) return void res.writeHead(503).end('project is paused')
    const s = get(name)
    if (route.asleep && !s.up && !s.starting) {
      const address = trustedClientAddress(req.headers, req.socket.remoteAddress, routerSecret)
      if (!allowWakeAttempt(address)) {
        res.writeHead(503, { 'retry-after': '30' })
        return void res.end('too many attempts to wake a database; slow down')
      }
    }
    // Counted before any await, so the reaper cannot stop a project with a request waiting on it.
    s.inflight++
    res.once('close', () => { s.inflight--; s.last = Date.now() })
    try {
      await ensure(name)
    } catch (e) {
      return void wakeFailed(res, name, e)
    }
    if (res.destroyed) return
    try {
      send(req, res, name, false)
    } catch (e) {
      refuse(res, name, e)
    }
  })
  server.requestTimeout = 60 * 60 * 1000

  const timers = []
  server.on('listening', async () => {
    load()
    await adopt()
    wakeAlwaysOn()
    timers.push(setInterval(() => { if (load()) adopt().then(wakeAlwaysOn); reap(); report(); pruneWakeAttempts() }, tickMs))
    timers.push(setInterval(adopt, 30 * tickMs))
  })
  server.on('close', () => timers.forEach(clearInterval))
  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createProxy({
    routesFile: process.env.ROUTES_FILE || '/routes/routes.json',
    statusFile: process.env.STATUS_FILE || null,
    controller: process.env.CONTROLLER_URL || 'http://controller:8070',
    maxStarts: Number(process.env.MAX_CONCURRENT_STARTS || 4),
    panelWakeUrl: process.env.PANEL_WAKE_URL || null,
  }).listen(Number(process.env.PORT || 8090), () => console.log('proxy ready'))
}
