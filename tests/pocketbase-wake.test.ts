/**
 * specs/018: decideWake is the only thing the proxy's wake-on-request ever asks the panel, and
 * only for an ASLEEP project (a RESTING one holds its slot and wakes on its own; a paused one is
 * refused by the proxy before it ever gets here). A free slot claims it directly through the
 * engine's own guarded start; none free, it frees the owner's longest-idle RESTING sibling first
 * (never a Supabase one, never one with idleMinutes === 0, never one that is actually running);
 * none RESTING, it refuses and tells the owner once a day, not once a request.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  auditLog: { findFirst: vi.fn(), create: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

const capacity = vi.hoisted(() => ({ previewActiveSlot: vi.fn() }))
vi.mock('@/lib/account-capacity', () => capacity)

vi.mock('@/lib/project-lock', () => ({ withProjectLock: (_key: string, work: () => unknown) => work() }))

const access = vi.hoisted(() => ({ recordAudit: vi.fn() }))
vi.mock('@/lib/access', () => access)

const docker = vi.hoisted(() => ({ containerState: vi.fn(), readProxyStatus: vi.fn() }))
vi.mock('../src/lib/engines/pocketbase/docker', () => docker)

const engineModule = vi.hoisted(() => ({ syncRoutes: vi.fn(), pocketbaseEngine: { start: vi.fn() } }))
vi.mock('../src/lib/engines/pocketbase', () => engineModule)

import { decideWake } from '@/lib/engines/pocketbase/wake'

const project = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1', slug: 'p1-slug', engine: 'pocketbase', status: 'asleep', engineVersion: null,
  idleMinutes: null, domain: null, organizationId: 'org1', ownerId: 'owner1', ...overrides,
})

describe('decideWake', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    engineModule.syncRoutes.mockResolvedValue(undefined)
    docker.readProxyStatus.mockResolvedValue({})
  })

  it('a non-pocketbase or missing project is refused outright', async () => {
    db.project.findUnique.mockResolvedValue(null)
    expect(await decideWake('nope')).toEqual({ ok: false })
  })

  it('an already-active project is a no-op success; the proxy\'s own RESTING path does the rest', async () => {
    db.project.findUnique.mockResolvedValue(project({ status: 'active' }))
    expect(await decideWake('p1-slug')).toEqual({ ok: true })
    expect(engineModule.pocketbaseEngine.start).not.toHaveBeenCalled()
  })

  it('paused, stopped, failed or provisioning are refused with no attempt at all', async () => {
    for (const status of ['paused', 'stopped', 'failed', 'provisioning']) {
      db.project.findUnique.mockResolvedValue(project({ status }))
      expect(await decideWake('p1-slug')).toEqual({ ok: false })
    }
    expect(engineModule.pocketbaseEngine.start).not.toHaveBeenCalled()
  })

  it('a free slot starts it directly, never looking at siblings', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: true })
    engineModule.pocketbaseEngine.start.mockResolvedValue(undefined)
    expect(await decideWake('p1-slug')).toEqual({ ok: true })
    expect(db.project.findMany).not.toHaveBeenCalled()
  })

  it('a free slot that fails to actually start is a plain refusal, not a sibling sleep', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: true })
    engineModule.pocketbaseEngine.start.mockRejectedValue(new Error('docker is having a bad day'))
    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(db.project.findMany).not.toHaveBeenCalled()
  })

  it('no free slot: puts the longest-idle RESTING sibling to sleep and retries', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([
      { id: 'sib-newer', slug: 'newer-slug', idleMinutes: null },
      { id: 'sib-older', slug: 'older-slug', idleMinutes: null },
    ])
    docker.containerState.mockImplementation(async (slug: string) => ({ running: false, oomKilled: false }))
    // Keyed the way report() in proxy.mjs really keys it: by the container name (slug-pb), not
    // the slug alone - this is exactly the bug that made the pick arbitrary before the fix.
    docker.readProxyStatus.mockResolvedValue({
      'newer-slug-pb': { running: false, lastActiveAt: new Date('2026-01-02').toISOString() },
      'older-slug-pb': { running: false, lastActiveAt: new Date('2026-01-01').toISOString() },
    })
    db.project.updateMany.mockResolvedValue({ count: 1 })
    engineModule.pocketbaseEngine.start.mockResolvedValue(undefined)

    expect(await decideWake('p1-slug')).toEqual({ ok: true })
    expect(db.project.updateMany).toHaveBeenCalledWith({
      where: { id: 'sib-older', status: 'active' }, data: { status: 'asleep' },
    })
    expect(engineModule.syncRoutes).toHaveBeenCalled()
    expect(engineModule.pocketbaseEngine.start).toHaveBeenCalledTimes(1)
  })

  it('never sleeps a sibling with idleMinutes 0, or one that is actually running', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([
      { id: 'sib-always-on', slug: 'always-on-slug', idleMinutes: 0 },
      { id: 'sib-running', slug: 'running-slug', idleMinutes: null },
    ])
    docker.containerState.mockImplementation(async (slug: string) => ({ running: slug === 'running-slug', oomKilled: false }))

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(db.project.updateMany).not.toHaveBeenCalled()
    expect(access.recordAudit).toHaveBeenCalledOnce()
  })

  it('no RESTING sibling at all: refuses and records one audit line, not several', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([])

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(access.recordAudit).toHaveBeenCalledOnce()
    expect(access.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'pocketbase.wake_refused', targetId: 'p1' }))
  })

  it('a refusal already recorded for this project today is not recorded again', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([])
    db.auditLog.findFirst.mockResolvedValue({ id: 'already-there' })

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(access.recordAudit).not.toHaveBeenCalled()
  })

  it('freeing a sibling but still failing to start is a plain refusal; the sibling gets its slot back, not stuck asleep for nothing', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([{ id: 'sib-older', slug: 'older-slug', idleMinutes: null }])
    docker.containerState.mockResolvedValue({ running: false, oomKilled: false })
    db.project.updateMany.mockResolvedValue({ count: 1 })
    engineModule.pocketbaseEngine.start.mockRejectedValue(new Error('still broken'))

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(db.project.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'sib-older', status: 'active' }, data: { status: 'asleep' },
    })
    expect(db.project.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'sib-older', status: 'asleep' }, data: { status: 'active' },
    })
    expect(db.project.updateMany).toHaveBeenCalledTimes(2)
    expect(engineModule.syncRoutes).toHaveBeenCalledTimes(2) // once for the sleep, once for giving it back
  })

  it('the start throws but the container actually came up: the sibling stays asleep, not one slot too many', async () => {
    db.project.findUnique
      .mockResolvedValueOnce(project()) // the asked-for project, at the top of decideWake
      .mockResolvedValueOnce({ status: 'active' }) // re-checked after the throw: it landed anyway
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([{ id: 'sib-older', slug: 'older-slug', idleMinutes: null }])
    docker.containerState.mockResolvedValue({ running: false, oomKilled: false })
    db.project.updateMany.mockResolvedValue({ count: 1 })
    engineModule.pocketbaseEngine.start.mockRejectedValue(new Error('a later step failed, but it is up'))

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(db.project.updateMany).toHaveBeenCalledTimes(1) // only the sleep - never given back
    expect(db.project.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'active' } }))
  })

  it('another call already claimed this exact sibling: this attempt fails rather than steal it twice', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([{ id: 'sib-older', slug: 'older-slug', idleMinutes: null }])
    docker.containerState.mockResolvedValue({ running: false, oomKilled: false })
    db.project.updateMany.mockResolvedValue({ count: 0 }) // someone else moved it first

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(engineModule.pocketbaseEngine.start).not.toHaveBeenCalled()
  })

  it('the proxy wakes the sibling for a real visitor in the gap: the sleep is given back and this wake is refused', async () => {
    db.project.findUnique.mockResolvedValue(project())
    capacity.previewActiveSlot.mockResolvedValue({ ok: false, status: 403, error: 'no slot' })
    db.project.findMany.mockResolvedValue([{ id: 'sib-older', slug: 'older-slug', idleMinutes: null }])
    db.project.updateMany.mockResolvedValue({ count: 1 })
    // Not running during the initial RESTING scan; running again by the time it is rechecked
    // right after the asleep write lands - exactly the window a real visitor's request fills.
    docker.containerState.mockResolvedValueOnce({ running: false, oomKilled: false })
    docker.containerState.mockResolvedValueOnce({ running: true, oomKilled: false })

    expect(await decideWake('p1-slug')).toEqual({ ok: false })
    expect(engineModule.pocketbaseEngine.start).not.toHaveBeenCalled()
    expect(db.project.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: 'sib-older', status: 'active' }, data: { status: 'asleep' },
    })
    expect(db.project.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'sib-older', status: 'asleep' }, data: { status: 'active' },
    })
    expect(db.project.updateMany).toHaveBeenCalledTimes(2)
    expect(engineModule.syncRoutes).toHaveBeenCalledTimes(2) // once for the sleep, once for giving it back
  })
})
