/* eslint-disable @typescript-eslint/no-explicit-any -- a small fake database */
/**
 * GET /api/platform/projects/<ref>/connection: a full personal access token (read is refused),
 * only its own organization, only Supabase projects, and a body with nothing secret in it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  token: null as any,
  user: null as any,
  organization: null as any,
  membership: null as any,
  refs: [] as Array<{ ref: string; projectId: string }>,
  projects: [] as Array<{ id: string; slug: string; status: string; engine: string; organizationId: string; envVars: Array<{ key: string; value: string }> }>,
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
    project: {
      findFirst: async ({ where }: any) =>
        db.projects.find(
          (p) =>
            (where.id === undefined || p.id === where.id) &&
            (where.organizationId === undefined || p.organizationId === where.organizationId) &&
            (where.engine === undefined || p.engine === where.engine) &&
            (where.status?.not === undefined || p.status !== where.status.not),
        ) ?? null,
    },
    auditLog: {
      create: async ({ data }: any) => void db.audit.push(data),
      findUnique: async ({ where }: any) => db.audit.find((row) => row.id === where.id) ?? null,
      update: async ({ where, data }: any) => void Object.assign(db.audit.find((row) => row.id === where.id), data),
    },
  },
}))

import { mintAccessToken, resetRateLimits } from '@/lib/access-tokens'
import { GET } from '@/app/api/platform/projects/[id]/connection/route'
import { version } from '../package.json'

const minted = mintAccessToken()
const TOKEN_ENDS_AT = new Date('2027-01-15T12:34:56.000Z')
const REF_OWN = 'a'.repeat(20)
const REF_SECOND = 'b'.repeat(20)
const REF_OTHER_ORG = 'c'.repeat(20)
const REF_POCKETBASE = 'd'.repeat(20)
const REF_UNKNOWN = 'z'.repeat(20)

const personal = (token = minted.token, headers: Record<string, string> = {}) =>
  new Request('https://panel.example.test/api/platform/projects/' + REF_OWN + '/connection', {
    headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.1', ...headers },
  })
const anonymous = (headers: Record<string, string> = {}) =>
  new Request('https://panel.example.test/api/platform/projects/' + REF_OWN + '/connection', {
    headers: { 'x-forwarded-for': '203.0.113.1', ...headers },
  })
const call = (request: Request, ref = REF_OWN) =>
  GET(request as never, { params: Promise.resolve({ id: ref }) })

beforeEach(() => {
  resetRateLimits()
  db.token = {
    id: 't1',
    name: 'laptop',
    tokenHash: minted.tokenHash,
    access: 'full',
    userId: 'u1',
    organizationId: 'o1',
    projectId: null,
    revokedAt: null,
    expiresAt: TOKEN_ENDS_AT,
  }
  db.user = { id: 'u1', email: 'a@example.test', disabled: false, approval: 'approved' }
  db.organization = { id: 'o1', ownerId: 'someone-else' }
  db.membership = { role: 'developer', customRoleId: null, customRole: null }
  db.refs = [
    { ref: REF_OWN, projectId: 'p1' },
    { ref: REF_SECOND, projectId: 'p2' },
    { ref: REF_OTHER_ORG, projectId: 'p3' },
    { ref: REF_POCKETBASE, projectId: 'p4' },
  ]
  db.projects = [
    {
      id: 'p1',
      slug: 'db-one',
      status: 'asleep',
      engine: 'supabase',
      organizationId: 'o1',
      envVars: [
        { key: 'POSTGRES_DB', value: 'appdb' },
        { key: 'POSTGRES_PORT', value: '5433' },
        { key: 'POSTGRES_PASSWORD', value: 'do-not-return-this' },
        { key: 'SERVICE_ROLE_KEY', value: 'do-not-return-this-either' },
      ],
    },
    { id: 'p2', slug: 'db-two', status: 'paused', engine: 'supabase', organizationId: 'o1', envVars: [] },
    { id: 'p3', slug: 'db-three', status: 'active', engine: 'supabase', organizationId: 'o2', envVars: [] },
    { id: 'p4', slug: 'pb-one', status: 'active', engine: 'pocketbase', organizationId: 'o1', envVars: [] },
  ]
  db.audit = []
})

describe('GET /api/platform/projects/<ref>/connection', () => {
  it('returns exactly ref, slug, database, port, status and version to a full token', async () => {
    const response = await call(personal())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({
      ref: REF_OWN,
      slug: 'db-one',
      database: 'appdb',
      port: 5433,
      status: 'asleep',
      version,
      token_expires_at: '2027-01-15T12:34:56.000Z',
    })
    expect(Object.keys(body).sort()).toEqual(['database', 'port', 'ref', 'slug', 'status', 'token_expires_at', 'version'])
    expect(JSON.stringify(body)).not.toContain('do-not-return-this')
  })

  it('falls back to postgres/5432 when the project has no database env', async () => {
    db.token.projectId = 'p2'
    const response = await call(personal(), REF_SECOND)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ref: REF_SECOND,
      slug: 'db-two',
      database: 'postgres',
      port: 5432,
      status: 'paused',
      version,
      token_expires_at: '2027-01-15T12:34:56.000Z',
    })
  })

  it('reports token_expires_at as null for a token with no end', async () => {
    // The stored column is currently required, but the guard tolerates a token without an end and
    // the answer says null rather than inventing a date.
    db.token.expiresAt = null
    const response = await call(personal())
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.token_expires_at).toBeNull()
    expect(Object.keys(body).sort()).toEqual(['database', 'port', 'ref', 'slug', 'status', 'token_expires_at', 'version'])
  })

  it('refuses a read token with 403', async () => {
    db.token.access = 'read'
    const response = await call(personal())
    expect(response.status).toBe(403)
    expect((await response.json()).message).toMatch(/full access token/)
  })

  it('answers 404 for a project of another organization', async () => {
    const response = await call(personal(), REF_OTHER_ORG)
    expect(response.status).toBe(404)
    expect((await response.json()).message).toBe('Project not found')
  })

  it('answers 404 for another project of the same organization when the token is limited to one', async () => {
    db.token.projectId = 'p1'
    const response = await call(personal(), REF_SECOND)
    expect(response.status).toBe(404)
  })

  it('answers 404 for a PocketBase project: only Supabase projects have this layout', async () => {
    const response = await call(personal(), REF_POCKETBASE)
    expect(response.status).toBe(404)
  })

  it('answers 404 for an unknown ref', async () => {
    const response = await call(personal(), REF_UNKNOWN)
    expect(response.status).toBe(404)
  })

  it('refuses a request with no token at all with 401', async () => {
    const response = await call(anonymous())
    expect(response.status).toBe(401)
    expect((await response.json()).message).toBe('Unauthorized')
  })

  it('refuses a signed-in browser session: this endpoint is not for sessions', async () => {
    const response = await call(anonymous({ cookie: '__Host-smbt-session=a-signed-in-session' }))
    expect(response.status).toBe(401)
    expect((await response.json()).message).toBe('Unauthorized')
  })

  it('refuses a platform API token (smbt_), read or any scope, with 401', async () => {
    for (const token of ['smbt_platform-read-token', 'smbt_platform-admin-token']) {
      const response = await call(anonymous({ authorization: `Bearer ${token}` }))
      expect(response.status).toBe(401)
      expect((await response.json()).message).toBe('Unauthorized')
    }
  })

  it('refuses an unknown personal token with 401', async () => {
    const response = await call(personal('sbp_' + '0'.repeat(40)))
    expect(response.status).toBe(401)
    expect((await response.json()).message).toBe('Unauthorized')
  })

})
