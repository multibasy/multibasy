/** Names, hosts and generated files of PocketBase projects. No database, no Docker. */
import { createHash } from 'node:crypto'

export const ENGINE_LABEL = 'multibasy.engine=pocketbase'
export const HOST_KEY = 'PB_HOST'
export const ROUTER_SECRET_SETTING = 'pocketbase.routerSecret'

export const containerName = (slug: string) => `${slug}-pb`
export const volumeName = (slug: string) => `${slug}-pbdata`
/** Named like a project's compose network, so host firewall rules written for those cover it. */
export const networkName = (slug: string) => `${slug}_default`

export interface Platform {
  /** Shared containers and networks start with this; another value keeps a test apart. */
  prefix: string
  /** The host address the proxy is published on. Never every address. */
  bind: { address: string; port: number }
}

export function platformFrom(env: Record<string, string | undefined>, production: boolean): Platform {
  const value = env.POCKETBASE_PROXY_BIND?.trim() || (production ? '10.0.2.1:11150' : '127.0.0.1:11150')
  const match = value.match(/^((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/)
  if (!match || match[1] === '0.0.0.0') {
    throw new Error('POCKETBASE_PROXY_BIND must be one host address and a port, never 0.0.0.0')
  }
  return { prefix: env.POCKETBASE_PREFIX?.trim() || 'multibasy-pb', bind: { address: match[1], port: Number(match[2]) } }
}

/** A machine-local name: no certificate and no router, the proxy's own address is the way in. */
export const isLocalHost = (host: string) => host === 'localhost' || host.endsWith('.localhost')

export const publicUrl = (host: string, platform: Platform) =>
  isLocalHost(host) ? `http://${host}:${platform.bind.port}` : `https://${host}`

export interface RouteRow {
  slug: string
  status: string
  idleMinutes: number | null
  domain: string | null
  host: string
}

export function routesFile(rows: RouteRow[], routerSecret: string, held: ReadonlySet<string> = new Set()): string {
  return JSON.stringify({
    routerSecret,
    projects: rows.map((row) => ({
      container: containerName(row.slug),
      hosts: [row.host, row.domain].filter(Boolean),
      ...(row.idleMinutes === null ? {} : { idleMinutes: row.idleMinutes }),
      paused: row.status !== 'active' || held.has(row.slug),
    })),
  })
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i

/** The router's file for one project: TLS per host, and the header that lets the proxy believe it. */
export function routerConfig(input: { slug: string; hosts: string[]; platform: Platform; routerSecret: string }): string {
  const { slug, hosts, platform, routerSecret } = input
  for (const host of hosts) if (!HOSTNAME.test(host)) throw new Error(`Not a hostname: ${host}`)
  if (!/^[A-Za-z0-9_-]+$/.test(routerSecret)) throw new Error('The router secret has characters a header cannot carry')
  const routers = hosts
    .map(
      (host, index) => `    ${slug}-pb-http-${index}:
      entryPoints: [http]
      service: ${slug}-pb
      rule: Host(\`${host}\`)
      middlewares: [${slug}-pb-redirect]
    ${slug}-pb-https-${index}:
      entryPoints: [https]
      service: ${slug}-pb
      rule: Host(\`${host}\`)
      middlewares: [${slug}-pb-router]
      tls: { certResolver: letsencrypt }`
    )
    .join('\n')
  return `http:
  routers:
${routers}
  middlewares:
    ${slug}-pb-redirect:
      redirectScheme:
        scheme: https
    ${slug}-pb-router:
      headers:
        customRequestHeaders:
          X-Multibasy-Router: "${routerSecret}"
  services:
    ${slug}-pb:
      loadBalancer:
        servers:
          - url: http://${platform.bind.address}:${platform.bind.port}
`
}

export const contentTag = (contents: string[]) =>
  createHash('sha256').update(contents.join('\0')).digest('hex').slice(0, 12)
