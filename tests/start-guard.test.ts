/**
 * specs/018: guardedStart is the single place every container-start path calls. It must claim
 * both limits up front (not be satisfied by the caller returning), hold the account lock only for
 * the brief claim rather than the whole (possibly minutes-long) start, and settle the row's status
 * on its own afterward: active once something lands, back to whatever it already was (a failed
 * Resume returns to paused, not stuck on provisioning) when nothing ends up running, or active
 * anyway - with the error still surfaced - when the containers are in fact up despite the failure,
 * so a redeploy's last step failing does not make a running database stop counting as active and
 * drop out of anything (backups included) that looks for one. Its own final write must never race
 * a Pause that lands in between, and two starts of the same project must not run at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  project: { count: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  panelSettings: { findMany: vi.fn(), upsert: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

const fsp = vi.hoisted(() => ({ readFile: vi.fn(), statfs: vi.fn() }))
vi.mock('node:fs/promises', () => fsp)
vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => '/data/projects' }))

import { __clearInFlightForTests, guardedStart } from '@/lib/start-guard'
import { __clearPendingStartsForTests } from '@/lib/server-capacity'

const GB = 2 ** 30
function setFreeMemoryGb(gb: number) {
  fsp.readFile.mockResolvedValue(`MemTotal: ${(64 * GB) / 1024} kB\nMemAvailable:   ${Math.round((gb * GB) / 1024)} kB\n`)
}

/** A minimal stand-in for Prisma's real conditional update: a where.status that does not match
 * the simulated row updates nothing, exactly like a real `updateMany` would. */
function trackRowStatus(initial: string) {
  const state = { status: initial }
  db.project.updateMany.mockImplementation(async ({ where, data }: { where: { status?: string }; data: { status: string } }) => {
    if (where.status !== undefined && where.status !== state.status) return { count: 0 }
    state.status = data.status
    return { count: 1 }
  })
  return state
}

describe('guardedStart', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __clearInFlightForTests()
    db.panelSettings.findMany.mockResolvedValue([])
    db.project.count.mockResolvedValue(0)
    db.project.findUnique.mockResolvedValue({ status: 'stopped' })
    db.project.update.mockResolvedValue({})
    db.project.updateMany.mockResolvedValue({ count: 1 })
    setFreeMemoryGb(50)
    fsp.statfs.mockResolvedValue({ bavail: 500, blocks: 2000, bsize: GB })
  })
  afterEach(() => {
    __clearPendingStartsForTests()
    __clearInFlightForTests()
  })

  it('claims the slot (writes provisioning) before running work, then marks it active once it lands', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    const isRunningNow = vi.fn(async () => true)
    const result = await guardedStart('acct', 'supabase', 'p-1', async () => 'landed', isRunningNow)
    expect(result).toEqual({ ok: true, result: 'landed' })
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'provisioning' } })
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1', status: 'provisioning' }, data: { status: 'active', lastActiveAt: expect.any(Date) } })
  })

  it('refuses with 403 when the account is already at its active limit, and never touches the row', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.count.mockResolvedValue(2)
    const work = vi.fn(async () => 'should not run')
    const result = await guardedStart('acct', 'supabase', 'p-3', work, async () => false)
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 403 }))
    expect(work).not.toHaveBeenCalled()
    expect(db.project.updateMany).not.toHaveBeenCalled()
  })

  it('refuses with 503 when the full-server guard says no, before even checking the account or claiming', async () => {
    setFreeMemoryGb(1)
    db.user.findUnique.mockResolvedValue({ projectLimit: null })
    const work = vi.fn(async () => 'should not run')
    const result = await guardedStart('acct', 'supabase', 'p-1', work, async () => false)
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 503 }))
    expect(work).not.toHaveBeenCalled()
    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('a failed first start (nothing landed) goes to failed, not stuck on provisioning', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'stopped' })
    await expect(
      guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('docker compose up failed') }, async () => false),
    ).rejects.toThrow('docker compose up failed')
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1', status: 'provisioning' }, data: { status: 'failed' } })
  })

  it('a failed Resume (nothing landed) goes back to paused, not stuck on provisioning', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'paused' })
    await expect(
      guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('could not resume') }, async () => false),
    ).rejects.toThrow('could not resume')
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1', status: 'provisioning' }, data: { status: 'paused' } })
  })

  it('a redeploy that fails but whose containers are still actually running stays active, not failed', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'active' })
    await expect(
      guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('a later step failed') }, async () => true),
    ).rejects.toThrow('a later step failed')
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1', status: 'provisioning' }, data: { status: 'active', lastActiveAt: expect.any(Date) } })
  })

  it('holds the account lock only for the claim, not for work: a second account operation is not kept waiting for a long start', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    let resolveWork: (v: string) => void = () => {}
    const workPromise = new Promise<string>((resolve) => { resolveWork = resolve })
    const slowStart = guardedStart('acct', 'supabase', 'p-1', () => workPromise, async () => true)
    const second = await Promise.race([
      guardedStart('acct', 'supabase', 'p-2', async () => 'second', async () => true),
      new Promise((resolve) => setTimeout(() => resolve('timed out'), 50)),
    ])
    expect(second).not.toBe('timed out')
    resolveWork('landed')
    await slowStart
  })

  it('a Pause that lands while a successful Resume is still finishing is not overwritten back to active', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    const row = trackRowStatus('provisioning')
    const result = await guardedStart(
      'acct',
      'supabase',
      'p-1',
      async () => {
        // A Pause, racing in - not through guardedStart, so nothing here knows about it.
        row.status = 'paused'
        return 'landed'
      },
      async () => true,
    )
    expect(result).toEqual({ ok: true, result: 'landed' })
    expect(row.status).toBe('paused')
  })

  it('a Pause that lands while a failing Resume is settling is not overwritten by the revert', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'active' })
    const row = trackRowStatus('provisioning')
    await expect(
      guardedStart(
        'acct',
        'supabase',
        'p-1',
        async () => {
          row.status = 'paused'
          throw new Error('could not resume')
        },
        async () => false,
      ),
    ).rejects.toThrow('could not resume')
    expect(row.status).toBe('paused')
  })

  it('refuses a second start of the same project with 409 while one is already running here', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    let resolveWork: (v: string) => void = () => {}
    const workPromise = new Promise<string>((resolve) => { resolveWork = resolve })
    const first = guardedStart('acct', 'supabase', 'p-1', () => workPromise, async () => true)
    const second = await guardedStart('acct', 'supabase', 'p-1', async () => 'should not run', async () => true)
    expect(second).toEqual({ ok: false, status: 409, error: 'This database is already starting.' })
    resolveWork('landed')
    await first
  })

  it('a row left on provisioning by a restart (nothing in flight in this fresh process) can still be started', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'provisioning' })
    const result = await guardedStart('acct', 'supabase', 'p-1', async () => 'landed', async () => true)
    expect(result).toEqual({ ok: true, result: 'landed' })
  })
})
