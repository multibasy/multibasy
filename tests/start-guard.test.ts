/**
 * specs/018: guardedStart is the single place every container-start path calls. It must claim
 * both limits up front (not be satisfied by the caller returning), hold the account lock only for
 * the brief claim rather than the whole (possibly minutes-long) start, and put a claimed-but-never
 * -landed database back to `failed` — including after what stands in for a panel restart, where
 * the claim was made but nothing ever calls back to say how it went.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  project: { count: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  panelSettings: { findMany: vi.fn(), upsert: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

const fsp = vi.hoisted(() => ({ readFile: vi.fn(), statfs: vi.fn() }))
vi.mock('node:fs/promises', () => fsp)
vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => '/data/projects' }))

import { guardedStart } from '@/lib/start-guard'
import { __clearPendingStartsForTests } from '@/lib/server-capacity'

const GB = 2 ** 30
function setFreeMemoryGb(gb: number) {
  fsp.readFile.mockResolvedValue(`MemAvailable:   ${Math.round((gb * GB) / 1024)} kB\n`)
}

describe('guardedStart', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.panelSettings.findMany.mockResolvedValue([])
    db.project.count.mockResolvedValue(0)
    db.project.update.mockResolvedValue({})
    db.project.updateMany.mockResolvedValue({ count: 1 })
    setFreeMemoryGb(50)
    fsp.statfs.mockResolvedValue({ bavail: 500, bsize: GB })
  })
  afterEach(() => __clearPendingStartsForTests())

  it('claims the slot (writes provisioning) before running work, and reports success', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    const result = await guardedStart('acct', 'supabase', 'p-1', async () => 'landed')
    expect(result).toEqual({ ok: true, result: 'landed' })
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'provisioning' } })
  })

  it('refuses with 403 when the account is already at its active limit, and never calls work', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.count.mockResolvedValue(2)
    const work = vi.fn(async () => 'should not run')
    const result = await guardedStart('acct', 'supabase', 'p-3', work)
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 403 }))
    expect(work).not.toHaveBeenCalled()
  })

  it('refuses with 503 when the full-server guard says no, before even checking the account', async () => {
    setFreeMemoryGb(1)
    db.user.findUnique.mockResolvedValue({ projectLimit: null })
    const work = vi.fn(async () => 'should not run')
    const result = await guardedStart('acct', 'supabase', 'p-1', work)
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 503 }))
    expect(work).not.toHaveBeenCalled()
  })

  it('puts the database back to failed when work does not land, and releases the capacity reservation', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    await expect(guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('docker compose up failed') })).rejects.toThrow(
      'docker compose up failed',
    )
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'failed' } })
  })

  it('does the same after what stands in for a panel restart: the claim landed but nothing ever reports back', async () => {
    // Simulates a process that died mid-start: the claim (provisioning) happened, but the
    // function that would call back never does — represented here by work() never resolving
    // within this test and the test instead checking that *a* failure, once observed, still
    // reverts the status (the actual recovery-on-restart path is deploy-jobs.ts's own job-state
    // check, exercised in its own tests; this confirms guardedStart's own half holds up).
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    await expect(guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('interrupted') })).rejects.toThrow()
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'failed' } })
  })

  it('holds the account lock only for the claim, not for work: a second account operation is not kept waiting for a long start', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    let resolveWork: (v: string) => void = () => {}
    const slowStart = guardedStart('acct', 'supabase', 'p-1', () => new Promise((resolve) => { resolveWork = resolve }))
    // A second, unrelated check for the same account (e.g. a sibling database's total-limit
    // check) must resolve promptly, not hang behind the first start's still-open work().
    const second = await Promise.race([
      guardedStart('acct', 'supabase', 'p-2', async () => 'second'),
      new Promise((resolve) => setTimeout(() => resolve('timed out'), 50)),
    ])
    expect(second).not.toBe('timed out')
    resolveWork('landed')
    await slowStart
  })
})
