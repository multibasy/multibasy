/**
 * The CLI and MCP server reach a project only through /v1, never through its own tenant gateway
 * (specs/018, point 2 of the coordinator's review) - nothing else ever recorded that as use. v1()
 * is the one place every /v1 route shares, so the write belongs here, not per route.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ projectRef: { findUnique: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const activity = vi.hoisted(() => ({ recordProjectActivity: vi.fn() }))
vi.mock('@/lib/project-activity', () => activity)

const tokens = vi.hoisted(() => ({
  resolveAccessToken: vi.fn(),
  recordTokenUse: vi.fn(),
  TokenError: class TokenError extends Error {
    status: number
    known: unknown
    constructor(message: string, status = 401, known: unknown = null) {
      super(message)
      this.status = status
      this.known = known
    }
  },
}))
vi.mock('@/lib/access-tokens', () => tokens)

import { v1 } from '@/lib/v1'

const actor = { tokenId: 't1', tokenName: 'tok', access: 'full', userId: 'u1', email: 'a@x.test', organizationId: 'o1', projectId: null }

describe('v1(): recording a project\'s own use through the CLI/MCP token path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tokens.resolveAccessToken.mockResolvedValue(actor)
  })

  it('a project-scoped call records activity on that project, found by its ref', async () => {
    db.projectRef.findUnique.mockResolvedValue({ projectId: 'proj-1' })
    const route = v1<{ ref: string }>('/v1/projects/{ref}/database/query', async () => ({ ok: true }))
    await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'abcdefgh' }) })
    expect(db.projectRef.findUnique).toHaveBeenCalledWith({ where: { ref: 'abcdefgh' }, select: { projectId: true } })
    expect(activity.recordProjectActivity).toHaveBeenCalledWith('proj-1')
  })

  it('a ref that resolves to nothing records nothing, and never throws', async () => {
    db.projectRef.findUnique.mockResolvedValue(null)
    const route = v1<{ ref: string }>('/v1/projects/{ref}', async () => ({ ok: true }))
    const res = await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'gone' }) })
    expect(res.status).toBe(200)
    expect(activity.recordProjectActivity).not.toHaveBeenCalled()
  })

  it('a route with no project ref (e.g. /v1/profile) never looks one up', async () => {
    const route = v1('/v1/profile', async () => ({ ok: true }))
    await route(new Request('https://p.example.test'), { params: Promise.resolve({}) })
    expect(db.projectRef.findUnique).not.toHaveBeenCalled()
    expect(activity.recordProjectActivity).not.toHaveBeenCalled()
  })

  it('an expired token resolves to no actor, so nothing is recorded even with a ref in the path', async () => {
    tokens.resolveAccessToken.mockRejectedValue(new tokens.TokenError('token expired', 401))
    const route = v1<{ ref: string }>('/v1/projects/{ref}', async () => ({ ok: true }))
    await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'abcdefgh' }) })
    expect(db.projectRef.findUnique).not.toHaveBeenCalled()
    expect(activity.recordProjectActivity).not.toHaveBeenCalled()
  })

  it('a foreign token (another organization\'s, or any refusal) records nothing, even though resolveAccessToken itself succeeded', async () => {
    const route = v1<{ ref: string }>('/v1/projects/{ref}/database/query', async () => {
      // The real tokenProject/reached() always throws here - another org's ref looks "not found".
      throw new tokens.TokenError('Project not found', 404, actor)
    })
    const res = await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'someone-elses-ref' }) })
    expect(res.status).toBe(404)
    expect(db.projectRef.findUnique).not.toHaveBeenCalled()
    expect(activity.recordProjectActivity).not.toHaveBeenCalled()
  })

  it('an allowed token whose own handler answers with a refusal status (401/403/404/429) records nothing, even without throwing', async () => {
    db.projectRef.findUnique.mockResolvedValue({ projectId: 'proj-1' })
    const route = v1<{ ref: string }>('/v1/projects/{ref}/database/query', async () => new Response(null, { status: 429 }))
    await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'abcdefgh' }) })
    expect(activity.recordProjectActivity).not.toHaveBeenCalled()
  })

  it('an allowed token with a failing query still counts - that is a real use of the token, just a failing one', async () => {
    db.projectRef.findUnique.mockResolvedValue({ projectId: 'proj-1' })
    const route = v1<{ ref: string }>(
      '/v1/projects/{ref}/database/query',
      async () => new Response(JSON.stringify({ message: 'syntax error' }), { status: 400 })
    )
    const res = await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'abcdefgh' }) })
    expect(res.status).toBe(400)
    expect(activity.recordProjectActivity).toHaveBeenCalledWith('proj-1')
  })

  it('the handler throwing an unrelated error still records activity - a real, allowed attempt that happened to fail', async () => {
    db.projectRef.findUnique.mockResolvedValue({ projectId: 'proj-1' })
    const route = v1<{ ref: string }>('/v1/projects/{ref}/database/query', async () => {
      throw new Error('boom')
    })
    const res = await route(new Request('https://p.example.test'), { params: Promise.resolve({ ref: 'abcdefgh' }) })
    expect(res.status).toBe(500)
    expect(activity.recordProjectActivity).toHaveBeenCalledWith('proj-1')
  })
})
