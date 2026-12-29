import { describe, expect, it } from 'vitest'

import { platformFrom, publicUrl, routerConfig, routesFile } from '../src/lib/engines/pocketbase/names'

describe('PocketBase names and files', () => {
  it('publishes the proxy on one host address, never on all of them', () => {
    expect(platformFrom({}, true).bind).toEqual({ address: '10.0.2.1', port: 11150 })
    expect(platformFrom({}, false).bind.address).toBe('127.0.0.1')
    for (const value of ['0.0.0.0:11150', '11150', '[::]:11150', 'host:1']) {
      expect(() => platformFrom({ POCKETBASE_PROXY_BIND: value }, true)).toThrow('never 0.0.0.0')
    }
  })

  it('serves a machine-local name over the proxy port and every other over TLS', () => {
    const platform = platformFrom({}, false)
    expect(publicUrl('a.localhost', platform)).toBe('http://a.localhost:11150')
    expect(publicUrl('a.db.example.com', platform)).toBe('https://a.db.example.com')
  })

  it('pauses projects that are not active or are held, and leaves the idle default to the proxy', () => {
    const row = (slug: string, status: string, idleMinutes: number | null) => ({ slug, status, idleMinutes, domain: null, host: `${slug}.localhost` })
    const file = JSON.parse(routesFile([row('a', 'active', null), row('b', 'paused', 0), row('c', 'active', 5)], 's', new Set(['c'])))
    expect(file.projects).toEqual([
      { container: 'a-pb', hosts: ['a.localhost'], paused: false },
      { container: 'b-pb', hosts: ['b.localhost'], idleMinutes: 0, paused: true },
      { container: 'c-pb', hosts: ['c.localhost'], idleMinutes: 5, paused: true },
    ])
  })

  it('routes each host with the header the proxy believes, and refuses a host that would break the file', () => {
    const platform = platformFrom({}, true)
    const file = routerConfig({ slug: 'a-1', hosts: ['a.db.example.com', 'api.example.org'], platform, routerSecret: 'abc_-9' })
    expect(file).toContain('Host(`api.example.org`)')
    expect(file).toContain('X-Multibasy-Router: "abc_-9"')
    expect(file).toContain('url: http://10.0.2.1:11150')
    expect(() => routerConfig({ slug: 'a', hosts: ['x`) || PathPrefix(`/'], platform, routerSecret: 's' })).toThrow('Not a hostname')
  })
})
