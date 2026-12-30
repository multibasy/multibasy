/**
 * specs/018: the platform API-token route must see the same limits as the panel — a refused
 * active slot or a full server must not be bypassed just because the caller used a token instead
 * of a browser session.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fakeEngine = { id: 'pocketbase', create: vi.fn(async () => ({ project: { id: 'p1' }, credentials: [] })) }

vi.mock('@/lib/access-tokens', () => ({ isPersonalToken: () => false }))
vi.mock('@/lib/platform-token', () => ({ pocketbaseList: vi.fn() }))
vi.mock('@/lib/engines/requests', () => ({
  createWith: vi.fn(async (engine: typeof fakeEngine) => engine.create()),
  requestedEngine: () => fakeEngine,
}))
vi.mock('@/lib/api-tokens', () => ({
  requirePlatformAccess: vi.fn(async () => ({ userId: 'u1', email: 'a@example.test', kind: 'token' })),
  apiTokenErrorResponse: (error: unknown) => new Response(JSON.stringify({ error: String(error) }), { status: 500 }),
}))
vi.mock('@/lib/db', () => ({ prisma: { organization: { findFirst: vi.fn() }, auditLog: { create: vi.fn(async () => undefined) } } }))
vi.mock('@/lib/project', () => ({ createProject: vi.fn(async () => ({ success: false, error: 'stub' })) }))
vi.mock('@/lib/engines/live', () => ({ liveStates: vi.fn(async () => ({})) }))

const limits = vi.hoisted(() => ({ previewActiveSlot: vi.fn(), previewCapacity: vi.fn() }))
vi.mock('@/lib/account-capacity', () => ({ previewActiveSlot: limits.previewActiveSlot }))
vi.mock('@/lib/server-capacity', () => ({ previewCapacity: limits.previewCapacity }))

import { POST } from '@/app/api/platform/projects/route'

const request = (body: Record<string, unknown>) =>
  new Request('http://panel/api/platform/projects', { method: 'POST', body: JSON.stringify(body) }) as never

describe('POST /api/platform/projects (API token): same limits as the panel, same status codes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    limits.previewActiveSlot.mockResolvedValue({ ok: true })
    limits.previewCapacity.mockResolvedValue({ ok: true })
  })

  it('403s with the account’s own sentence when the active limit is already reached', async () => {
    limits.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'Your account can have 2 active databases at a time. Put one to sleep first, or ask the panel owner for more.' })
    const response = await POST(request({ name: 'db', engine: 'pocketbase' }))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: expect.stringMatching(/active database/) })
    expect(fakeEngine.create).not.toHaveBeenCalled()
  })

  it('503s with the server’s own sentence when the full-server guard refuses', async () => {
    limits.previewCapacity.mockResolvedValue({ ok: false, status: 503, error: 'Not enough memory is free on this server right now. Try again shortly, or ask the panel owner to free some up.' })
    const response = await POST(request({ name: 'db', engine: 'pocketbase' }))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: expect.stringMatching(/memory/) })
    expect(fakeEngine.create).not.toHaveBeenCalled()
  })
})
