/**
 * The proxy's one call into the panel (specs/018's wake-on-request): never routed through Next's
 * own request pipeline, because that pipeline fills in `x-forwarded-host`/`-proto`/`-for` on every
 * request that lacks them (`req.headers[...] ??= ...` in Next's base-server), so a container-to-
 * container call and one that crossed the public gateway look identical by their headers alone.
 * A real network boundary instead: this listens on its own port that nothing publishes and that
 * Traefik never routes to (the panel's Coolify labels only send traffic to the Next.js port). It
 * binds every interface, so it is reachable on every network the panel's own container is in
 * (today: `default`, `master`, and `front` once joined) - not "only from front". Nothing except
 * the proxy is expected to ever dial it; that it stays unreachable from a project's own container
 * is a property of which networks a project joins (never `front`), proven on real Docker, not of
 * this listener's own bind address.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'

import { prisma } from '@/lib/db'
import { INTERNAL_WAKE_PORT, ROUTER_SECRET_SETTING } from '@/lib/engines/pocketbase/names'
import { decideWake } from '@/lib/engines/pocketbase/wake'

// Matches ROUTER_HEADER in engines/pocketbase/router/proxy.mjs. No new secret: the proxy already
// carries this one, in the same routes file it reads for everything else.
const ROUTER_HEADER = 'x-multibasy-router'
const MAX_BODY_BYTES = 1024

const digest = (text: string) => createHash('sha256').update(text).digest()

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      data += chunk
      // Left to drain, not destroyed: destroying the request also kills the socket, which would
      // give the caller a hung-up connection instead of the 400 handle() still means to send.
      if (data.length > MAX_BODY_BYTES) { settled = true; reject(new Error('body too large')) }
    })
    req.on('end', () => { if (!settled) { settled = true; resolve(data) } })
    req.on('error', (error) => { if (!settled) { settled = true; reject(error) } })
  })
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(404).end()
    return
  }

  const given = req.headers[ROUTER_HEADER]
  const row = await prisma.panelSettings.findUnique({ where: { key: ROUTER_SECRET_SETTING } })
  const secret = row?.value
  if (!secret || typeof given !== 'string' || !timingSafeEqual(digest(given), digest(secret))) {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }))
    return
  }

  let raw: string
  try {
    raw = await readBody(req)
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }))
    return
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw || '{}')
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }))
    return
  }
  // JSON.parse accepts any JSON value, not only an object - "null", "42" and "\"x\"" all parse
  // without throwing, so the shape still has to be checked before `.name` is read off it.
  const name = parsed !== null && typeof parsed === 'object' ? (parsed as { name?: unknown }).name : undefined
  if (typeof name !== 'string' || !name) {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }))
    return
  }

  // "name" here is the route file's container name (see routesFile in names.ts), the project's
  // slug with its container suffix - not the slug alone.
  const slug = name.replace(/-pb$/, '')
  const { ok } = await decideWake(slug)
  res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok }))
}

export function createServer(): http.Server {
  return http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      console.error('[internal-wake] request failed:', error)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
}

let server: http.Server | null = null

/**
 * Safe to call more than once — instrumentation hooks can fire per runtime. `listen()` reports a
 * taken port as an `'error'` event, not as a thrown exception, so a plain try/catch around this
 * call (as instrumentation.ts has for every other optional startup hook) would not catch it, and
 * the whole panel process would crash on an unhandled 'error' event instead. A wake that never
 * starts is only this one feature degraded; the panel not starting at all is everything down.
 */
export function startOnce(): void {
  if (server) return
  server = createServer()
  server.on('error', (error) => console.error(`[internal-wake] did not start: ${error.message}`))
  server.listen(INTERNAL_WAKE_PORT, '0.0.0.0', () => console.log(`[internal-wake] listening on ${INTERNAL_WAKE_PORT}`))
}
