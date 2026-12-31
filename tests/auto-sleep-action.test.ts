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

import { putProjectToSleep } from '@/lib/auto-sleep-action'

const project = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1', slug: 'p1-slug', engine: 'pocketbase', status: 'active', ownerId: 'owner1', lastActiveAt: null, ...overrides,
})

describe('putProjectToSleep', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.project.update.mockResolvedValue({})
    pb.syncRoutes.mockResolvedValue(undefined)
  })

  it('stops the engine, marks it asleep, and resyncs routes for an engine that has them', async () => {
    db.project.findUnique.mockResolvedValue(project())
    expect(await putProjectToSleep('p1')).toBe(true)
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { status: 'asleep' } })
    expect(pb.syncRoutes).toHaveBeenCalled()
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
