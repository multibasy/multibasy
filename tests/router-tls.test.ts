import { afterEach, describe, expect, it, vi } from 'vitest'

import { routerTls } from '@/lib/router-tls'
import { buildTenantRouterConfig } from '@/lib/tenant-gateway'

const env = { WILDCARD_CERT_DOMAIN: 'apps.example.net' }
const OWN = '{ certResolver: letsencrypt }'

afterEach(() => vi.unstubAllEnvs())

describe('certificates for project hosts', () => {
  it('asks for one per host unless a wildcard covers it', () => {
    expect(routerTls('shop.apps.example.net', {})).toBe(OWN)
    expect(routerTls('shop.apps.example.net', env)).toBe('{}')
    for (const host of ['a.shop.apps.example.net', 'apps.example.net', 'shop.customer.com', 'shopapps.example.net']) {
      expect(routerTls(host, env), host).toBe(OWN)
    }
  })

  it('leaves custom domains on the resolver in a project router file', () => {
    vi.stubEnv('WILDCARD_CERT_DOMAIN', 'apps.example.net')
    const file = buildTenantRouterConfig({ slug: 'shop-1', baseDomain: 'apps.example.net', publishedPort: 11100, customApiDomain: 'api.customer.com' })
    expect(file.match(/certResolver/g)).toHaveLength(1)
    expect(file.match(/tls: \{\}/g)).toHaveLength(2)
  })
})
