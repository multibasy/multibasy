/**
 * specs/018: guardedStart is the single place every container-start path calls. It must claim
 * both limits up front (not be satisfied by the caller returning), hold the account lock only for
 * the brief claim rather than the whole (possibly minutes-long) start, and settle the row's status
 * on its own afterward: active once something lands, back to whatever it already was (a failed
 * Resume returns to paused, not stuck on provisioning) when nothing ends up running, or active
 * anyway - with the error still surfaced - when the containers are in fact up despite the failure,
 * so a redeploy's last step failing does not make a running database stop counting as active and
 * drop out of anything (backups included) that looks for one.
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
    db.project.findUnique.mockResolvedValue({ status: 'stopped' })
    db.project.update.mockResolvedValue({})
    db.project.updateMany.mockResolvedValue({ count: 1 })
    setFreeMemoryGb(50)
    fsp.statfs.mockResolvedValue({ bavail: 500, bsize: GB })
  })
  afterEach(() => __clearPendingStartsForTests())

  it('claims the slot (writes provisioning) before running work, then marks it active once it lands', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    const isRunningNow = vi.fn(async () => true)
    const result = await guardedStart('acct', 'supabase', 'p-1', async () => 'landed', isRunningNow)
    expect(result).toEqual({ ok: true, result: 'landed' })
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'provisioning' } })
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'active' } })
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
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'failed' } })
  })

  it('a failed Resume (nothing landed) goes back to paused, not stuck on provisioning', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'paused' })
    await expect(
      guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('could not resume') }, async () => false),
    ).rejects.toThrow('could not resume')
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'paused' } })
  })

  it('a redeploy that fails but whose containers are still actually running stays active, not failed', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.findUnique.mockResolvedValue({ status: 'active' })
    await expect(
      guardedStart('acct', 'supabase', 'p-1', async () => { throw new Error('a later step failed') }, async () => true),
    ).rejects.toThrow('a later step failed')
    expect(db.project.updateMany).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { status: 'active' } })
  })

  it('holds the account lock only for the claim, not for work: a second account operation is not kept waiting for a long start', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    let resolveWork: (v: string) => void = () => {}
    const slowStart = guardedStart('acct', 'supabase', 'p-1', () => new Promise((resolve) => { resolveWork = resolve }), async () => true)
    const second = await Promise.race([
      guardedStart('acct', 'supabase', 'p-2', async () => 'second', async () => true),
      new Promise((resolve) => setTimeout(() => resolve('timed out'), 50)),
    ])
    expect(second).not.toBe('timed out')
    resolveWork('landed')
    await slowStart
  })
})
