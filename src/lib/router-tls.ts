/**
 * The `tls:` value of a router for a project host.
 *
 * `WILDCARD_CERT_DOMAIN` names a domain for which the proxy already holds a `*.<domain>` certificate.
 * A host exactly one level under it then asks for none of its own. Unset by default: without such a
 * certificate every host gets one from the resolver. Custom domains are never under it.
 */
export function routerTls(host: string, env: Record<string, string | undefined> = process.env): string {
  const domain = env.WILDCARD_CERT_DOMAIN?.trim().toLowerCase()
  const covered = Boolean(domain) && host.toLowerCase().slice(host.indexOf('.') + 1) === domain && host.includes('.')
  return covered ? '{}' : '{ certResolver: letsencrypt }'
}
