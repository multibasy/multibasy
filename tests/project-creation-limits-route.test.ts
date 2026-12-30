/**
 * specs/018: what the person actually sees. A refused limit comes back as 403 with the sentence;
 * a full server as 503 — not the generic 500 "Project creation failed" the route used to return
 * for every kind of failure alike.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api-auth', () => ({
  getSession: vi.fn(async () => ({ user: { id: 'u1', email: 'a@example.test' } })),
  unauthorized: () => new Response(null, { status: 401 }),
}))
vi.mock('@/lib/access', () => ({
  listAccessibleOrganizationIds: vi.fn(async () => []),
  recordAudit: vi.fn(async () => undefined),
  requireOrgPermission: vi.fn(async () => ({})),
}))
vi.mock('@/lib/engines/requests', () => ({ createWith: vi.fn(), requestedEngine: () => null }))
vi.mock('@/lib/engines/live', () => ({ liveStates: vi.fn(async () => ({})) }))
vi.mock('@/lib/deploy-jobs', () => ({ startDeploy: vi.fn(async () => undefined) }))
vi.mock('@/lib/new-project-options', () => ({ databasePasswordError: () => null }))
vi.mock('@/lib/db', () => ({ prisma: { project: { findMany: vi.fn(async () => []) } } }))
vi.mock('@/lib/project', () => ({ createProject: vi.fn(async () => ({ success: false, error: 'stub' })) }))

const limits = vi.hoisted(() => ({ previewActiveSlot: vi.fn(), previewCapacity: vi.fn() }))
vi.mock('@/lib/account-capacity', () => ({ previewActiveSlot: limits.previewActiveSlot }))
vi.mock('@/lib/server-capacity', () => ({ previewCapacity: limits.previewCapacity }))

import { POST } from '@/app/api/projects/route'

const request = (body: Record<string, unknown>) =>
  new Request('http://panel/api/projects', { method: 'POST', body: JSON.stringify(body) }) as never

describe('POST /api/projects (panel): the limit sentences reach the person, with the right status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    limits.previewActiveSlot.mockResolvedValue({ ok: true })
    limits.previewCapacity.mockResolvedValue({ ok: true })
  })

  it('403s with the account’s own sentence when the active limit is already reached', async () => {
    limits.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'Your account can have 2 active databases at a time. Put one to sleep first, or ask the panel owner for more.' })
    const response = await POST(request({ name: 'db', deploy: true }))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: expect.stringMatching(/active database/) })
  })

  it('503s with the server’s own sentence when the full-server guard refuses', async () => {
    limits.previewCapacity.mockResolvedValue({ ok: false, status: 503, error: 'Not enough memory is free on this server right now. Try again shortly, or ask the panel owner to free some up.' })
    const response = await POST(request({ name: 'db', deploy: true }))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: expect.stringMatching(/memory/) })
  })

  it('does not even ask the limits when the request does not deploy (configure-first)', async () => {
    await POST(request({ name: 'db' }))
    expect(limits.previewActiveSlot).not.toHaveBeenCalled()
    expect(limits.previewCapacity).not.toHaveBeenCalled()
  })
})
