/**
 * putProjectToSleep: the real stop, under the project lock, with its own re-check of the live
 * status (racing a Resume or another pass) and, for auto-sleep (specs/018, point 6), the caller's
 * own `stillIdle` re-check of last use, schedule and the owner's limit - all read inside the same
 * lock as the stop itself, since a pass over many projects can take minutes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { findUnique: vi.fn(), update: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

vi.mock('@/lib/project-lock', () => ({ withProjectLock: (_key: string, work: () => unknown) => work() }))

const engines = vi.hoisted(() => ({
  can: vi.fn((project: { engine: string }) => project.engine === 'pocketbase'),
  engineOf: vi.fn(() => ({ stop: vi.fn().mockResolvedValue(undefined) })),
}))
vi.mock('@/lib/engines', () => engines)

const pb = vi.hoisted(() => ({ syncRoutes: vi.fn() }))
vi.mock('@/lib/engines/pocketbase', () => pb)

// PocketBase's own stop is never called by putProjectToSleep any more - a candidate must already
// be RESTING (this is the real, direct Docker query idlestRestingSibling also uses), so by
// default every mock here is already resting, the normal case for a candidate this function is
// ever asked to sleep.
const pbDocker = vi.hoisted(() => ({ containerState: vi.fn() }))
vi.mock('@/lib/engines/pocketbase/docker', () => pbDocker)

import { putProjectToSleep } from '@/lib/auto-sleep-action'

const project = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1', slug: 'p1-slug', engine: 'pocketbase', status: 'active', ownerId: 'owner1', lastActiveAt: null, ...overrides,
})

describe('putProjectToSleep', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.project.update.mockResolvedValue({})
    pb.syncRoutes.mockResolvedValue(undefined)
    pbDocker.containerState.mockResolvedValue({ running: false, oomKilled: false })
  })

  it('stops the engine, marks it asleep, and resyncs routes for an engine that has them', async () => {
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(true)
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { status: 'asleep' } })
    expect(pb.syncRoutes).toHaveBeenCalled()
  })

  it('never calls the engine stop for PocketBase - only reclassifies a container already resting', async () => {
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(true)
    expect(engines.engineOf).not.toHaveBeenCalled()
  })

  it('refuses, with no write at all, when the container is actually running right now', async () => {
    pbDocker.containerState.mockResolvedValue({ running: true, oomKilled: false })
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(false)
    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('refuses, with no write at all, when the container cannot be found (unknown is never resting)', async () => {
    pbDocker.containerState.mockResolvedValue(null)
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(false)
    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('reverts to active and resyncs routes a second time, if a request wakes it between the write and the recheck', async () => {
    pbDocker.containerState
      .mockResolvedValueOnce({ running: false, oomKilled: false }) // the write proceeds
      .mockResolvedValueOnce({ running: true, oomKilled: false }) // woken in the gap, right after
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(false)
    expect(db.project.update).toHaveBeenNthCalledWith(1, { where: { id: 'p1' }, data: { status: 'asleep' } })
    expect(db.project.update).toHaveBeenNthCalledWith(2, { where: { id: 'p1' }, data: { status: 'active' } })
    // Synced once right after the asleep write itself (so a request from this point on is never
    // self-woken on a stale, pre-asleep route entry) and once more after reverting, so nothing is
    // left believing the asleep write that was just undone.
    expect(pb.syncRoutes).toHaveBeenCalledTimes(2)
  })

  it('calls the test-only onAsleepWritten hook right after the write, before syncRoutes and the recheck', async () => {
    const order: string[] = []
    pbDocker.containerState.mockImplementation(async () => {
      order.push('containerState')
      return { running: false, oomKilled: false }
    })
    db.project.update.mockImplementation(async (args: { data: { status: string } }) => {
      order.push(`update:${args.data.status}`)
      return {}
    })
    pb.syncRoutes.mockImplementation(async () => { order.push('syncRoutes') })
    db.project.findUnique.mockResolvedValue(project())

    const hook = vi.fn(async () => { order.push('hook') })
    expect(await putProjectToSleep('p1', undefined, hook)).toBe(true)
    expect(hook).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['containerState', 'update:asleep', 'hook', 'syncRoutes', 'containerState'])
  })

  it('does nothing to an engine with no routes to resync', async () => {
    db.project.findUnique.mockResolvedValue(project({ engine: 'supabase' }))
    expect(await putProjectToSleep('p1')).toBe(true)
    expect(pb.syncRoutes).not.toHaveBeenCalled()
  })

  it('refuses outright when the row already changed under it (not active)', async () => {
    db.project.findUnique.mockResolvedValue(project({ status: 'paused' }))
    expect(await putProjectToSleep('p1')).toBe(false)
    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('refuses outright when the project no longer exists', async () => {
    db.project.findUnique.mockResolvedValue(null)
    expect(await putProjectToSleep('p1')).toBe(false)
  })

  it('with no stillIdle given, stops unconditionally once the row is active', async () => {
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(true)
  })

  it('calls stillIdle with the freshly-read row, under the same lock, before the real stop', async () => {
    const row = project()
    db.project.findUnique.mockResolvedValue(row)
    const stillIdle = vi.fn().mockResolvedValue(true)
    expect(await putProjectToSleep('p1', stillIdle)).toBe(true)
    expect(stillIdle).toHaveBeenCalledWith(row)
    expect(db.project.update).toHaveBeenCalled()
  })

  it('stillIdle saying no refuses the stop - last use, schedule or the owner limit changed since the snapshot', async () => {
    db.project.findUnique.mockResolvedValue(project())
    const stillIdle = vi.fn().mockResolvedValue(false)
    expect(await putProjectToSleep('p1', stillIdle)).toBe(false)
    expect(db.project.update).not.toHaveBeenCalled()
    expect(engines.engineOf).not.toHaveBeenCalled()
  })
})
