import { describe, expect, it } from 'vitest'

import { freeLabel, platformFrom, publicUrl, routerConfig, routesFile } from '../src/lib/engines/pocketbase/names'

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
      { container: 'a-pb', hosts: ['a.localhost'], paused: false, asleep: false },
      { container: 'b-pb', hosts: ['b.localhost'], idleMinutes: 0, paused: true, asleep: false },
      { container: 'c-pb', hosts: ['c.localhost'], idleMinutes: 5, paused: true, asleep: false },
    ])
  })

  it('an asleep project is its own flag, never paused too, and held always wins (a restore in progress)', () => {
    const row = (slug: string, status: string) => ({ slug, status, idleMinutes: null, domain: null, host: `${slug}.localhost` })
    const file = JSON.parse(routesFile([row('d', 'asleep'), row('e', 'asleep')], 's', new Set(['e'])))
    expect(file.projects).toEqual([
      { container: 'd-pb', hosts: ['d.localhost'], paused: false, asleep: true },
      { container: 'e-pb', hosts: ['e.localhost'], paused: true, asleep: false },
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

  it('takes a free address: not a reserved name, another project or a claimed host', async () => {
    const free = async () => false
    expect(await freeLabel('My App!', [], free)).toBe('my-app')
    for (const name of ['api', 'db', 'www', 'panel', 'Multibasy']) expect(await freeLabel(name, [], free)).toBe(`${name.toLowerCase()}-2`)
    expect(await freeLabel('shop', ['shop'], async (label) => label === 'shop-2')).toBe('shop-3')
    expect(await freeLabel('shop-studio', [], free)).toBe('shop-app')
    expect(await freeLabel('!!!', [], free)).toBe('project')
    await expect(freeLabel('x', [], async () => true)).rejects.toThrow('No free address')
  })
})
