/* eslint-disable @typescript-eslint/no-explicit-any -- a small fake database */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  token: null as any,
  user: null as any,
  organization: null as any,
  membership: null as any,
  refs: [] as Array<{ ref: string; projectId: string }>,
  projects: [] as Array<{ id: string; organizationId: string }>,
  audit: [] as any[],
}))

vi.mock('@/lib/api-auth', () => ({}))
vi.mock('@/lib/db', () => ({
  prisma: {
    accessToken: {
      findUnique: async ({ where }: any) => (db.token && db.token.tokenHash === where.tokenHash ? db.token : null),
      update: async () => ({}),
    },
    user: { findUnique: async () => db.user },
    organization: { findUnique: async () => db.organization },
    organizationMember: { findUnique: async () => db.membership },
    projectRef: { findUnique: async ({ where }: any) => db.refs.find((r) => r.ref === where.ref) ?? null },
    project: { findFirst: async ({ where }: any) => db.projects.find((p) => p.id === where.id && p.organizationId === where.organizationId) ?? null },
    auditLog: {
      create: async ({ data }: any) => void db.audit.push(data),
      findUnique: async ({ where }: any) => db.audit.find((row) => row.id === where.id) ?? null,
      update: async ({ where, data }: any) => void Object.assign(db.audit.find((row) => row.id === where.id), data),
    },
  },
}))

import { ACCESS_TOKEN_PATTERN, PER_MINUTE, TOKEN_PERMISSIONS, mintAccessToken, resetRateLimits, resolveAccessToken, tokenAllows, tokenProject } from '@/lib/access-tokens'
import { newRef, REF_PATTERN } from '@/lib/project-refs'
import { v1 } from '@/lib/v1'

const minted = mintAccessToken()
const request = (token = minted.token, address = '203.0.113.1', url = 'https://panel.example.test/v1/profile') =>
  new Request(url, { headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': address } })

beforeEach(() => {
  resetRateLimits()
  db.token = { id: 't1', name: 'laptop', tokenHash: minted.tokenHash, access: 'full', userId: 'u1', organizationId: 'o1', projectId: null, revokedAt: null, expiresAt: new Date(Date.now() + 600_000) }
  db.user = { id: 'u1', email: 'a@example.test', disabled: false, approval: 'approved' }
  db.organization = { id: 'o1', ownerId: 'someone-else' }
  db.membership = { role: 'developer', customRoleId: null, customRole: null }
  db.refs = [{ ref: 'a'.repeat(20), projectId: 'p1' }, { ref: 'b'.repeat(20), projectId: 'p2' }]
  db.projects = [{ id: 'p1', organizationId: 'o1' }, { id: 'p2', organizationId: 'o1' }]
  db.audit = []
})

const status = (promise: Promise<unknown>) => promise.then(() => 200, (error) => error.status)

describe('a personal access token', () => {
  it('has the one form the official CLI takes, and only its hash is kept', () => {
    expect(minted.token).toMatch(ACCESS_TOKEN_PATTERN)
    expect(minted.tokenHash).not.toContain(minted.token.slice(4))
    expect(newRef()).toMatch(REF_PATTERN)
  })

  it('is read from the header only', async () => {
    const inAddress = new Request(`https://panel.example.test/v1/profile?access_token=${minted.token}`)
    expect(await status(resolveAccessToken(inAddress))).toBe(401)
  })

  it.each([
    ['is revoked', () => (db.token.revokedAt = new Date()), 401],
    ['has ended', () => (db.token.expiresAt = new Date(Date.now() - 1)), 401],
    ["belongs to a disabled account", () => (db.user.disabled = true), 403],
    ['belongs to an account that is not approved', () => (db.user.approval = 'pending'), 403],
    ['belongs to a removed member', () => (db.membership = null), 403],
    ['belongs to a removed organization', () => (db.organization = null), 403],
  ])('stops at once when it %s', async (_what, change, code) => {
    expect(await status(resolveAccessToken(request()))).toBe(200)
    change()
    expect(await status(resolveAccessToken(request()))).toBe(code)
  })

  it('does no more than the person may at this moment', async () => {
    const actor = await resolveAccessToken(request())
    expect(await tokenAllows(actor, 'project:deploy')).toBe(true)
    db.membership.role = 'viewer'
    expect(await tokenAllows(actor, 'project:deploy')).toBe(false)
  })

  it('never makes tokens, deletes, or touches members, whoever owns it', async () => {
    db.organization.ownerId = 'u1'
    const actor = await resolveAccessToken(request())
    for (const permission of ['project:delete', 'org:delete', 'org:update', 'member:invite', 'member:update', 'member:remove', 'role:manage', 'system:manage'] as const) {
      expect(await tokenAllows(actor, permission)).toBe(false)
    }
    expect(TOKEN_PERMISSIONS.read).not.toContain('env:read')
  })

  it('reaches only its own organization and project, and says "not found" otherwise', async () => {
    const actor = await resolveAccessToken(request())
    expect(await status(tokenProject(actor, 'a'.repeat(20), 'project:read'))).toBe(200)
    db.projects[0].organizationId = 'o2' // moved away
    expect(await status(tokenProject(actor, 'a'.repeat(20), 'project:read'))).toBe(404)
    expect(await status(tokenProject({ ...actor, projectId: 'p1' }, 'b'.repeat(20), 'project:read'))).toBe(404)
  })

  it('has a limit of its own per minute', async () => {
    const now = Date.now()
    for (let i = 0; i < PER_MINUTE; i++) await resolveAccessToken(request(), now)
    expect(await status(resolveAccessToken(request(), now))).toBe(429)
    expect(await status(resolveAccessToken(request(), now + 60_001))).toBe(200)
  })

  it('counts failed guesses against their address, and then listens to it no more', async () => {
    const now = Date.now()
    for (let i = 0; i < PER_MINUTE; i++) expect(await status(resolveAccessToken(request(`sbp_${'0'.repeat(40)}`, '198.51.100.9'), now))).toBe(401)
    expect(await status(resolveAccessToken(request(minted.token, '198.51.100.9'), now))).toBe(429)
    expect(await status(resolveAccessToken(request(minted.token, '203.0.113.2'), now))).toBe(200)
  })

  it('is in the activity log with each call, and never in it or in an error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const route = v1('/v1/x', async () => {
      throw new Error(`boom ${minted.token}`)
    })
    const response = await route(request())
    expect(response.status).toBe(500)
    expect(db.audit).toHaveLength(1)
    expect(db.audit[0]).toMatchObject({ action: 'access_token.used', organizationId: 'o1', targetId: 't1', metadata: { route: '/v1/x', status: 500 } })
    expect(JSON.stringify([db.audit, logged.mock.calls, await response.text()])).not.toContain(minted.token.slice(4))
    logged.mockRestore()
  })
})

describe('the activity log', () => {
  const read = v1('/v1/read', async () => ({}))
  const change = v1('/v1/change', async () => ({}))
  const post = () => new Request('https://panel.example.test/v1/change', { method: 'POST', headers: { authorization: `Bearer ${minted.token}` } })

  it('counts successful reads in one row for each token, route and hour', async () => {
    await Promise.all(Array.from({ length: 20 }, () => read(request())))
    expect(db.audit).toHaveLength(1)
    expect(db.audit[0].metadata).toMatchObject({ route: '/v1/read', calls: 20 })
  })

  it('has a row for each change and each refusal of a known token', async () => {
    await change(post())
    await change(post())
    db.token.revokedAt = new Date()
    expect((await read(request())).status).toBe(401)
    expect((await read(request())).status).toBe(401)
    expect(db.audit.map((row) => row.metadata.status)).toEqual([201, 201, 401, 401])
  })

  it('has no row for a token nobody made', async () => {
    await read(request(`sbp_${'1'.repeat(40)}`))
    expect(db.audit).toHaveLength(0)
  })
})

describe('the second host of a project', () => {
  it('is routed to the same listener, and the project keeps its name', async () => {
    const { buildTenantRouterConfig } = await import('@/lib/tenant-gateway')
    const { refHostFor } = await import('@/lib/tenant-gateway')
    const base = { slug: 'shop-1', baseDomain: 'example.test', publishedPort: 11130 }
    const ref = 'c'.repeat(20)
    // Without a wildcard certificate or the switch, nothing new is published.
    expect(refHostFor(ref, 'example.test', {})).toBeNull()
    expect(buildTenantRouterConfig({ ...base, ref })).not.toContain('api-ref')
    expect(refHostFor(ref, 'example.test', { WILDCARD_CERT_DOMAIN: 'example.test' })).toBe(`${ref}.example.test`)
    expect(refHostFor(ref, 'other.test', { WILDCARD_CERT_DOMAIN: 'example.test' })).toBeNull()
    vi.stubEnv('PROJECT_REF_HOSTS', '1')
    const withRef = buildTenantRouterConfig({ ...base, ref })
    expect(withRef).toContain(`Host(\`${ref}.example.test\`)`)
    expect(withRef).toContain('Host(`shop.example.test`)')
    expect(buildTenantRouterConfig(base)).not.toContain('api-ref')
    vi.unstubAllEnvs()
  })
})
