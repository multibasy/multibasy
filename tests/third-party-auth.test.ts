import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { buildSharedGateway, type TenantGatewayInput } from '@/lib/gateway'
import { THIRD_PARTY_GUARD } from '@/lib/gateway-third-party'
import { fetchKeys, issuerFrom, publicKeys, wireThirdPartyKeys } from '@/lib/third-party-auth'
import { gatewayThirdParty } from '@/lib/third-party-gateway-input'
import { drainedStats } from '@/lib/tenant-gateway-apply'

const TEMPLATE = `resources:
  - '@type': type.googleapis.com/envoy.config.listener.v3.Listener
    name: supabase
    address:
      socket_address:
        address: 0.0.0.0
        port_value: 8000
    virtual_hosts:
      domains:
        - '*'
    routes:
      cluster: rest
    http_filters:
      - name: envoy.filters.http.cors
      - name: envoy.filters.http.rbac
      - name: envoy.filters.http.router
`
const tenant = (slug: string): TenantGatewayInput => ({
  slug,
  host: `${slug}.example.test`,
  secrets: { anonKey: `anon-${slug}-key`, serviceRoleKey: `service-${slug}-key`, publicUrl: `https://${slug}.example.test` },
})
const issuers = [{ id: '1', type: 'custom', issuer: 'https://idp.example.test', audiences: ['app'], jwksUri: 'https://idp.example.test:8443/jwks', keys: [] }]

describe('the gateway for a project with a third party', () => {
  it('leaves a project without one, and its neighbour, byte for byte as before', () => {
    const before = buildSharedGateway([tenant('a'), tenant('b')], TEMPLATE)
    expect(gatewayThirdParty({ JWT_SECRET: 's' })).toBeUndefined()
    expect(gatewayThirdParty({ JWT_SECRET: 's', THIRD_PARTY_AUTH: '[]' })).toBeUndefined()

    const thirdParty = gatewayThirdParty({ JWT_SECRET: 's', THIRD_PARTY_AUTH: JSON.stringify(issuers) })
    const after = buildSharedGateway([{ ...tenant('a'), thirdParty }, tenant('b')], TEMPLATE)
    const listenerOfB = (lds: string) => lds.slice(lds.indexOf('name: supabase-b'))
    expect(listenerOfB(after.lds)).toBe(listenerOfB(before.lds))
    expect(after.lds).toContain(THIRD_PARTY_GUARD)
    expect(after.lds.indexOf(THIRD_PARTY_GUARD)).toBeLessThan(after.lds.indexOf('- name: envoy.filters.http.rbac'))
    expect(after.cds).toContain('name: a-issuer-0')
    expect(after.cds).not.toContain('b-issuer')
    expect(after.cds).toContain('port_value":8443')
    expect(listenerOfB(after.lds)).not.toContain('jwt_authn')
  })

  it('gives the gateway the public half of the project keys, else the HS256 secret', () => {
    const env = { JWT_SECRET: 'secret', THIRD_PARTY_AUTH: JSON.stringify(issuers) }
    expect(gatewayThirdParty(env)?.ownJwks.keys).toEqual([{ kty: 'oct', k: Buffer.from('secret').toString('base64url'), alg: 'HS256' }])
    const own = gatewayThirdParty({ ...env, JWT_JWKS: '{"keys":[{"kty":"EC","d":"private","x":"x"}]}' })?.ownJwks.keys
    expect(own).toEqual([{ kty: 'EC', x: 'x' }])
  })

  it('refuses a stored list it cannot read rather than leaving the check out', () => {
    for (const bad of ['{', '{}', '[{"issuer":"x"}]']) expect(() => gatewayThirdParty({ THIRD_PARTY_AUTH: bad })).toThrow()
  })
})

describe('the wait for old connections', () => {
  it('opens only when Envoy says both counts are zero', () => {
    const stats = (a: number, b: number) => `listener_manager.total_filter_chains_draining: ${a}\nlistener_manager.total_listeners_draining: ${b}\n`
    expect(drainedStats(stats(0, 0))).toBe(true)
    expect(drainedStats(stats(1, 0))).toBe(false)
    expect(drainedStats(stats(0, 2))).toBe(false)
    expect(drainedStats('')).toBe(false)
  })
})

describe('what an issuer may send', () => {
  const answer = (body: string) => vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body))

  it('stops reading at 256 KB and takes at most 20 keys', async () => {
    let sent = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(new ReadableStream({ pull: (c) => (sent++ < 1000 ? c.enqueue(new Uint8Array(64 * 1024)) : c.close()) }))
    )
    await expect(fetchKeys('https://a.test/jwks')).rejects.toThrow('256 KB')
    expect(sent).toBeLessThan(10)
    answer(JSON.stringify({ keys: Array.from({ length: 21 }, () => ({ kty: 'RSA', n: 'n', e: 'AQAB' })) }))
    await expect(fetchKeys('https://a.test/jwks')).rejects.toThrow('more than 20 keys')
    vi.restoreAllMocks()
  })

  it('drops text that a configuration file could read as more', () => {
    for (const kid of ['${JWT_SECRET}', 'a"b', "a'b", 'a\\b', 'a\nb', 'x'.repeat(3000)]) expect(publicKeys({ keys: [{ kty: 'RSA', kid, n: 'n', e: 'AQAB' }] }), kid).toEqual([])
    for (const audience of ['${X}', 'a"b', 'x'.repeat(257), Array.from({ length: 11 }, (_, i) => `a${i}`).join(' ')]) {
      expect(() => issuerFrom({ type: 'custom', issuer: 'https://a.test', audience }), audience).toThrow()
    }
  })
})

describe('a project whose check cannot be built', () => {
  it('is left out alone', () => {
    const thirdParty = gatewayThirdParty({ JWT_SECRET: 's', THIRD_PARTY_AUTH: JSON.stringify(issuers) })!
    const broken = { ...thirdParty, issuers: [{ ...thirdParty.issuers[0], jwksUri: 'not an address' }] }
    const built = buildSharedGateway([{ ...tenant('a'), thirdParty: broken }, tenant('b')], TEMPLATE)
    expect(built.leftOut).toEqual(['a'])
    expect(Object.keys(built.ports)).toEqual(['b'])
    expect(built.lds + built.cds).not.toContain('supabase-a')
    expect(built.cds).not.toContain('a-rest')
    expect(built.lds).toContain('name: supabase-b')
  })
})

describe('third-party issuers', () => {
  it('knows where each provider keeps its keys and asks for an audience where keys are shared', () => {
    expect(issuerFrom({ type: 'firebase', projectId: 'my-app' })).toMatchObject({ issuer: 'https://securetoken.google.com/my-app', audiences: ['my-app'] })
    expect(issuerFrom({ type: 'clerk', domain: 'https://a.clerk.accounts.dev/' }).jwksUri).toBe('https://a.clerk.accounts.dev/.well-known/jwks.json')
    expect(issuerFrom({ type: 'cognito', userPoolId: 'eu-west-1_AbC', audience: 'id' }).issuer).toBe('https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_AbC')
    expect(issuerFrom({ type: 'workos', clientId: 'client_01A' }).jwksUri).toBe('https://api.workos.com/sso/jwks/client_01A')
    for (const sent of [null, {}, { type: 'auth0', domain: 'a.auth0.com' }, { type: 'custom', issuer: 'https://a.test' }, { type: 'custom', issuer: 'http://a.test', audience: 'x' },
      { type: 'custom', issuer: 'https://a.test/${DASHBOARD_BASIC_AUTH}', audience: 'x' }, { type: 'custom', issuer: 'https://127.0.0.1:1/', audience: 'x' }, { type: 'firebase', projectId: '../x' }]) {
      expect(() => issuerFrom(sent), JSON.stringify(sent)).toThrow()
    }
  })

  it('takes only public RSA and EC keys from outside', () => {
    expect(publicKeys({ keys: [{ kty: 'oct', k: 'x' }, { kty: 'RSA', n: 'n', e: 'AQAB', d: 'private', kid: '1' }] })).toEqual([{ kty: 'RSA', n: 'n', e: 'AQAB', kid: '1' }])
    expect(publicKeys('nonsense')).toEqual([])
  })

  it('gives the combined key set to REST and Storage and to nothing else', () => {
    const compose = [
      'services:', '  rest:', '    environment:', '      PGRST_JWT_SECRET: ${JWT_JWKS:-${JWT_SECRET}}',
      '  realtime:', '    environment:', '      API_JWT_JWKS: ${JWT_JWKS:-{"keys":[]}}',
      '  storage:', '    environment:', '      #JWT_JWKS: ${JWT_JWKS:-{"keys":[]}}',
      '  functions:', '    environment:', '      SUPABASE_JWKS: ${JWT_JWKS}', '',
    ].join('\n')
    const wired = wireThirdPartyKeys(compose)
    expect(wired).toContain('PGRST_JWT_SECRET: ${THIRD_PARTY_JWKS:-${JWT_JWKS:-${JWT_SECRET}}}')
    expect(wired).toContain('\n      JWT_JWKS: ${THIRD_PARTY_JWKS:-${JWT_JWKS:-}}\n')
    expect(wired.match(/THIRD_PARTY_JWKS/g)).toHaveLength(2)
    expect(wireThirdPartyKeys(wired)).toBe(wired)
    expect(() => wireThirdPartyKeys('services:\n  rest:\n    environment:\n      PGRST_JWT_SECRET: x\n')).toThrow()
  })
})
