/**
 * The token check of the shared gateway, run by the Envoy image install.sh ships, with the core's
 * own listener template. A change in either that opens a way in fails here.
 *
 * Needs Docker: ENVOY_TEST=1 LDS_TEMPLATE=<core>/docker/volumes/api/envoy/lds.template.yaml
 */
import { execFileSync } from 'node:child_process'
import { createHmac, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { buildSharedGateway, tenantContainerName, TENANT_UPSTREAMS, type TenantGatewayInput } from '@/lib/gateway'
import { gatewayThirdParty } from '@/lib/third-party-gateway-input'

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const name = `mbgw-${randomBytes(4).toString('hex')}`
const issuerHost = 'idp.example.test'
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const now = () => Math.floor(Date.now() / 1000)

const secrets = { a: randomBytes(32).toString('hex'), b: randomBytes(32).toString('hex') }
const hs256 = (secret: string, claims: object) => {
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ exp: now() + 600, iss: 'supabase', ...claims })}`
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`
}
// Made once: the gateway compares API keys as text.
const made = new Map<string, string>()
const keyOf = (slug: 'a' | 'b', role: string) => made.get(slug + role) ?? made.set(slug + role, hs256(secrets[slug], { role })).get(slug + role)!
const outside = generateKeyPairSync('rsa', { modulusLength: 2048 })
/** Signed with the issuer's one key, whatever it claims: the Firebase case. */
function token(claims: Record<string, unknown> = {}) {
  const data = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64({ iss: `https://${issuerHost}:8443/a`, aud: 'app-a', role: 'authenticated', exp: now() + 600, ...claims })}`
  return `${data}.${createSign('RSA-SHA256').update(data).sign(outside.privateKey, 'base64url')}`
}

const tenant = (slug: 'a' | 'b'): TenantGatewayInput => ({
  slug,
  host: `${slug}.example.test`,
  port: slug === 'a' ? 8100 : 8101,
  secrets: { anonKey: keyOf(slug, 'anon'), serviceRoleKey: keyOf(slug, 'service_role'), publicUrl: `https://${slug}.example.test` },
})
const withIssuer = (): TenantGatewayInput => ({
  ...tenant('a'),
  thirdParty: gatewayThirdParty({
    JWT_SECRET: secrets.a,
    THIRD_PARTY_AUTH: JSON.stringify([{ id: '1', type: 'custom', issuer: `https://${issuerHost}:8443/a`, audiences: ['app-a'], jwksUri: `https://${issuerHost}:8443/jwks`, keys: [] }]),
  }),
})

describe.skipIf(!process.env.ENVOY_TEST)('the token check in the shipped Envoy', () => {
  let dir = ''
  const ports: Record<string, number> = {}

  function call(slug: 'a' | 'b', url: string, headers: Record<string, string | string[]> = {}): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const all = { host: `${slug}.example.test`, ...headers }
      http
        .get({ host: '127.0.0.1', port: ports[slug], path: url, headers: all }, (res) => {
          let text = ''
          res.on('data', (d) => (text += d))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        })
        .on('error', reject)
    })
  }
  const rest = (bearer: string, slug: 'a' | 'b' = 'a') => call(slug, '/rest/v1/notes', { apikey: keyOf(slug, 'anon'), authorization: `Bearer ${bearer}` })

  beforeAll(async () => {
    const image = readFileSync('install.sh', 'utf8').match(/^ENVOY_IMAGE=(\S+)$/m)![1]
    dir = mkdtempSync(path.join(tmpdir(), 'gateway-'))
    const file = (f: string) => path.join(dir, f)
    run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', file('ca.key'), '-out', file('ca.pem'), '-days', '2', '-subj', '/CN=test only'])
    run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', file('leaf.key'), '-out', file('leaf.csr'), '-subj', '/CN=test'])
    writeFileSync(file('ext'), `subjectAltName=DNS:${issuerHost}\n`)
    run('openssl', ['x509', '-req', '-in', file('leaf.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'), '-CAcreateserial', '-out', file('leaf.pem'), '-days', '2', '-extfile', file('ext')])
    writeFileSync(file('jwks.json'), JSON.stringify({ keys: [{ ...outside.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] }))
    copyFileSync('tests/envoy/stubs.mjs', file('stubs.mjs'))

    process.env.SHARED_GATEWAY_BASIC_AUTH = Buffer.from('test:test').toString('base64')
    const template = readFileSync(process.env.LDS_TEMPLATE!, 'utf8')
    const built = buildSharedGateway([withIssuer(), tenant('b')], template)
    writeFileSync(file('lds.yaml'), built.lds)
    writeFileSync(file('cds.yaml'), built.cds)
    writeFileSync(file('envoy.yaml'), `dynamic_resources:
  cds_config: { path_config_source: { path: /etc/envoy/cds.yaml }, resource_api_version: V3 }
  lds_config: { path_config_source: { path: /etc/envoy/lds.yaml }, resource_api_version: V3 }
node: { cluster: test, id: test }
`)
    // The containers read these as other users.
    chmodSync(dir, 0o755)
    for (const f of ['leaf.key', 'ca.pem', 'lds.yaml', 'cds.yaml', 'envoy.yaml']) chmodSync(file(f), 0o644)

    run('docker', ['network', 'create', name])
    const aliases = [issuerHost, ...['a', 'b'].flatMap((slug) => TENANT_UPSTREAMS.map((u) => tenantContainerName(slug, u.service)))]
    run('docker', ['run', '-d', '--name', `${name}-stubs`, '--network', name, ...aliases.flatMap((a) => ['--network-alias', a]), '-v', `${dir}:/w:ro`, 'node:22-alpine', 'node', '/w/stubs.mjs'])
    run('docker', ['run', '-d', '--name', `${name}-envoy`, '--network', name, '-p', '127.0.0.1::8100', '-p', '127.0.0.1::8101',
      ...['envoy.yaml', 'lds.yaml', 'cds.yaml'].flatMap((f) => ['-v', `${file(f)}:/etc/envoy/${f}:ro`]),
      '-v', `${file('ca.pem')}:/etc/ssl/certs/ca-certificates.crt:ro`, image, '--config-path', '/etc/envoy/envoy.yaml', '--log-level', 'warn'])
    ports.a = Number(run('docker', ['port', `${name}-envoy`, '8100/tcp']).split(':').pop())
    ports.b = Number(run('docker', ['port', `${name}-envoy`, '8101/tcp']).split(':').pop())

    for (let i = 0; i < 60; i++) {
      const ready = await rest(keyOf('a', 'anon')).then((r) => r.status === 200, () => false)
      if (ready) return
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new Error(`The gateway did not start:\n${run('docker', ['logs', '--tail', '40', `${name}-envoy`])}`)
  }, 180_000)

  afterAll(() => {
    for (const container of [`${name}-envoy`, `${name}-stubs`]) {
      try {
        run('docker', ['rm', '-f', container])
      } catch {}
    }
    try {
      run('docker', ['network', 'rm', name])
    } catch {}
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('passes the project\'s own token and a listed issuer\'s, and hands the token on', async () => {
    for (const bearer of [keyOf('a', 'anon'), keyOf('a', 'service_role'), token()]) {
      const r = await rest(bearer)
      expect(r.status, r.text).toBe(200)
      expect(JSON.parse(r.text).authorization).toBe(`Bearer ${bearer}`)
    }
  })

  it('refuses the same key with another audience, an unknown issuer and service_role from outside', async () => {
    expect((await rest(token({ aud: 'app-b' }))).status).toBe(403)
    expect((await rest(token({ iss: `https://${issuerHost}:8443/b` }))).status).toBe(401)
    expect((await rest(token({ role: 'service_role' }))).status).toBe(401)
    expect((await rest(token({ exp: now() - 600 }))).status).toBe(401)
  })

  it('refuses two tokens in one request', async () => {
    const bad = token({ aud: 'app-b' })
    const good = token()
    expect((await call('a', '/rest/v1/notes', { apikey: keyOf('a', 'anon'), authorization: [`Bearer ${bad}`, `Bearer ${good}`] })).status).toBe(401)
    expect((await call('a', '/storage/v1/bucket', { authorization: `Bearer ${bad}, Bearer ${good}` })).status).toBe(401)
    expect((await call('a', `/storage/v1/object/sign/x?token=${bad}&token=${keyOf('a', 'anon')}`)).status).toBe(401)
    expect((await call('a', '/storage/v1/bucket', { authorization: `bearer ${bad}` })).status).toBe(401)
  })

  it('verifies Storage\'s side tokens with the project\'s keys only', async () => {
    // Good in Authorization, so only its place refuses it.
    const good = token()
    expect((await call('a', `/storage/v1/object/sign/x?token=${good}`)).status).toBe(401)
    expect((await call('a', `/storage/v1/s3/x?X-Amz-Security-Token=${good}`)).status).toBe(401)
    for (const header of ['x-signature', 'x-amz-security-token']) expect((await call('a', '/storage/v1/bucket', { [header]: good })).status, header).toBe(401)
    expect((await call('a', `/storage/v1/object/sign/x?token=${keyOf('a', 'anon')}`)).status).toBe(200)
    expect((await call('a', '/storage/v1/bucket', { 'x-signature': keyOf('a', 'anon') })).status).toBe(200)
  })

  it('leaves a project without a third party as it was', async () => {
    const template = readFileSync(process.env.LDS_TEMPLATE!, 'utf8')
    const alone = buildSharedGateway([tenant('a'), tenant('b')], template).lds
    const beside = buildSharedGateway([withIssuer(), tenant('b')], template).lds
    const ofB = (lds: string) => lds.slice(lds.indexOf('name: supabase-b'))
    expect(ofB(beside)).toBe(ofB(alone))
    // Its gateway does not look inside tokens: the services do, as before.
    expect((await rest(token(), 'b')).status).toBe(200)
    expect((await rest(keyOf('b', 'anon'), 'b')).status).toBe(200)
  })
})
