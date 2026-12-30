/**
 * The proxy's one call into the panel (specs/018's wake-on-request): never routed through Next's
 * own request pipeline, because that pipeline fills in `x-forwarded-host`/`-proto`/`-for` on every
 * request that lacks them (`req.headers[...] ??= ...` in Next's base-server), so a container-to-
 * container call and one that crossed the public gateway look identical by their headers alone.
 * A real network boundary instead: this listens on its own port that nothing publishes and that
 * Traefik never routes to (the panel's Coolify labels only send traffic to the Next.js port), so
 * only another container already on the proxy's own `front` network can ever reach it at all.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'

import { prisma } from '@/lib/db'
import { ROUTER_SECRET_SETTING } from '@/lib/engines/pocketbase/names'
import { decideWake } from '@/lib/engines/pocketbase/wake'

// Matches ROUTER_HEADER in engines/pocketbase/router/proxy.mjs. No new secret: the proxy already
// carries this one, in the same routes file it reads for everything else.
const ROUTER_HEADER = 'x-multibasy-router'
export const DEFAULT_INTERNAL_WAKE_PORT = 3001

const digest = (text: string) => createHash('sha256').update(text).digest()

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => { data += chunk })
    req.on('end', () => resolve(data))
    req.on('error', reject)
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

  const body = JSON.parse((await readBody(req)) || '{}') as { name?: string }
  if (!body.name) {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }))
    return
  }

  // "name" here is the route file's container name (see routesFile in names.ts), the project's
  // slug with its container suffix - not the slug alone.
  const slug = body.name.replace(/-pb$/, '')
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

/** Safe to call more than once — instrumentation hooks can fire per runtime. */
export function startOnce(): void {
  if (server) return
  const port = Number(process.env.INTERNAL_WAKE_PORT ?? '') || DEFAULT_INTERNAL_WAKE_PORT
  server = createServer()
  server.listen(port, '0.0.0.0', () => console.log(`[internal-wake] listening on ${port}, reachable only from the front network`))
}
