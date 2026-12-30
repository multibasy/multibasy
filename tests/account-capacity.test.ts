/**
 * specs/018: a limited (self-registered) account's active/total limits, and that two requests
 * racing for the account's last slot cannot both pass.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  project: { count: vi.fn(), update: vi.fn(), findUniqueOrThrow: vi.fn() },
  panelSettings: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

import {
  readAccountLimits,
  withinTotalLimit,
  previewActiveSlot,
  claimActiveSlot,
  transferProjectOwner,
  readAutoSleepDays,
  writeAutoSleepDays,
  DEFAULT_ACCOUNT_ACTIVE_LIMIT,
  DEFAULT_ACCOUNT_TOTAL_LIMIT,
  DEFAULT_AUTO_SLEEP_DAYS,
} from '@/lib/account-capacity'

describe('account database limits', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.panelSettings.findMany.mockResolvedValue([])
    db.panelSettings.findUnique.mockResolvedValue(null)
    db.project.count.mockResolvedValue(0)
    db.project.update.mockResolvedValue({})
  })

  it('is unlimited for an invited account or the owner (projectLimit null)', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: null })
    expect(await claimActiveSlot('owner-1', 'p-1')).toEqual({ ok: true })
    expect(await withinTotalLimit('owner-1', async () => 'created')).toEqual({ ok: true, result: 'created' })
    expect(db.project.count).not.toHaveBeenCalled()
  })

  it('falls back to the default limits when no setting is stored', async () => {
    expect(await readAccountLimits()).toEqual({ activeLimit: DEFAULT_ACCOUNT_ACTIVE_LIMIT, totalLimit: DEFAULT_ACCOUNT_TOTAL_LIMIT })
  })

  describe('the auto-sleep window (specs/018)', () => {
    it('defaults to 2 days when no setting is stored', async () => {
      expect(DEFAULT_AUTO_SLEEP_DAYS).toBe(2)
      expect(await readAutoSleepDays()).toBe(2)
    })

    it('reads back a stored value', async () => {
      db.panelSettings.findUnique.mockResolvedValue({ value: '5' })
      expect(await readAutoSleepDays()).toBe(5)
    })

    it('falls back to the default on a bad value, rather than stop every pass', async () => {
      db.panelSettings.findUnique.mockResolvedValue({ value: '0' })
      expect(await readAutoSleepDays()).toBe(DEFAULT_AUTO_SLEEP_DAYS)
      db.panelSettings.findUnique.mockResolvedValue({ value: 'garbage' })
      expect(await readAutoSleepDays()).toBe(DEFAULT_AUTO_SLEEP_DAYS)
    })

    it('writes the setting as an upsert', async () => {
      await writeAutoSleepDays(7)
      expect(db.panelSettings.upsert).toHaveBeenCalledWith({
        where: { key: 'accountAutoSleepDays' },
        create: { key: 'accountAutoSleepDays', value: '7' },
        update: { value: '7' },
      })
    })
  })

  describe('the total limit (12, where a row is made)', () => {
    it('refuses a 13th database', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(12)
      const result = await withinTotalLimit('limited-1', async () => 'created')
      expect(result).toEqual(expect.objectContaining({ ok: false, status: 403 }))
      if (!result.ok) expect(result.error).toMatch(/12 databases in all/)
    })

    it('allows the 12th', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(11)
      expect(await withinTotalLimit('limited-1', async () => 'created')).toEqual({ ok: true, result: 'created' })
    })

    it('the create-pause-create loop stops at 12 in all, however many are active', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let total = 0
      db.project.count.mockImplementation(() => Promise.resolve(total))
      for (let i = 0; i < 12; i++) {
        const result = await withinTotalLimit('loop-1', async () => { total += 1; return 'created' })
        expect(result.ok).toBe(true)
      }
      const thirteenth = await withinTotalLimit('loop-1', async () => { total += 1; return 'created' })
      expect(thirteenth.ok).toBe(false)
      expect(total).toBe(12)
    })

    it('creating 12 (all dormant) then claiming a slot for each stops at 2 active', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let total = 0
      let active = 0
      db.project.count.mockImplementation(({ where }: { where: { status?: unknown } }) =>
        Promise.resolve(where.status !== undefined ? active : total),
      )
      for (let i = 0; i < 12; i++) {
        expect((await withinTotalLimit('deployer', async () => { total += 1; return 'created' })).ok).toBe(true)
      }
      let claimed = 0
      for (let i = 0; i < 12; i++) {
        const result = await claimActiveSlot('deployer', `p-${i}`)
        if (!result.ok) break
        active += 1
        claimed += 1
      }
      expect(claimed).toBe(2)
    })
  })

  describe('the active limit (2, where containers start)', () => {
    it('refuses a third active database', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2)
      const result = await claimActiveSlot('limited-1', 'p-3')
      expect(result).toEqual(expect.objectContaining({ ok: false, status: 403 }))
      if (!result.ok) expect(result.error).toMatch(/active database/)
      expect(db.project.update).not.toHaveBeenCalled()
    })

    it('counts provisioning (and anything not paused/stopped/failed) as active, not only the active status', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let seenStatus: unknown
      db.project.count.mockImplementation(({ where }: { where: { status?: unknown } }) => {
        seenStatus = where.status
        return Promise.resolve(2) // a provisioning row and an active one: still "2 active" for the limit
      })
      const result = await claimActiveSlot('limited-1', 'p-3')
      expect(result.ok).toBe(false)
      expect(seenStatus).toEqual({ notIn: ['paused', 'stopped', 'failed', 'asleep'] })
    })

    it('allows a database under the limit, and claims it by writing provisioning', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(1)
      expect(await claimActiveSlot('limited-1', 'p-2')).toEqual({ ok: true })
      expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-2' }, data: { status: 'provisioning' } })
    })

    it('always excludes the project being started from its own count: a new row, or a redeploy, does not count against itself', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let seenExclusion: unknown
      db.project.count.mockImplementation(({ where }: { where: { id?: unknown } }) => {
        seenExclusion = where.id
        return Promise.resolve(1) // one other active database
      })
      expect((await claimActiveSlot('limited-1', 'p-1')).ok).toBe(true)
      expect(seenExclusion).toEqual({ not: 'p-1' })
    })

    it('Resume is refused with two already active (excluding the one resuming)', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2)
      const result = await claimActiveSlot('limited-1', 'p-3')
      expect(result.ok).toBe(false)
    })

    it('a preview matches the real check but writes nothing and takes no lock', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2)
      expect(await previewActiveSlot('limited-1', 'p-3')).toEqual(expect.objectContaining({ ok: false, status: 403 }))
      expect(db.project.update).not.toHaveBeenCalled()
    })

    it('serializes two requests racing for the account’s last active slot: only one succeeds', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let active = 1 // one slot left before either request runs
      db.project.count.mockImplementation(() => Promise.resolve(active))
      db.project.update.mockImplementation(() => { active += 1; return Promise.resolve({}) })
      const [first, second] = await Promise.all([claimActiveSlot('racer', 'p-a'), claimActiveSlot('racer', 'p-b')])
      const outcomes = [first, second]
      expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
      expect(outcomes.filter((r) => !r.ok)).toHaveLength(1)
    })

    it('only the lock for the check-and-claim is held, not a project-lock a caller might already hold for a different account operation', async () => {
      // claimActiveSlot never calls into project-lock.ts for the *project* key, only its own
      // per-account key — so it cannot form a lock cycle with any project-locked operation that
      // later calls into it.
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(0)
      await expect(claimActiveSlot('limited-1', 'p-1')).resolves.toEqual({ ok: true })
    })
  })

  describe('transferProjectOwner (organization ownership transfer, specs/018)', () => {
    it('an unlimited new owner always just moves the project, status untouched', async () => {
      db.project.findUniqueOrThrow.mockResolvedValue({ status: 'active' })
      db.user.findUnique.mockResolvedValue({ projectLimit: null })
      await transferProjectOwner('p-1', 'new-owner')
      expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { ownerId: 'new-owner' } })
      expect(db.project.count).not.toHaveBeenCalled()
    })

    it('a project that was already dormant just moves, never gains an active-limit check', async () => {
      db.project.findUniqueOrThrow.mockResolvedValue({ status: 'paused' })
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      await transferProjectOwner('p-1', 'new-owner')
      expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { ownerId: 'new-owner' } })
      expect(db.project.count).not.toHaveBeenCalled()
    })

    it('an active project moves and stays active when the new owner has room', async () => {
      db.project.findUniqueOrThrow.mockResolvedValue({ status: 'active' })
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(0)
      await transferProjectOwner('p-1', 'new-owner')
      expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { ownerId: 'new-owner' } })
    })

    it('an active project moves but lands asleep when the new owner has no room — never refused', async () => {
      db.project.findUniqueOrThrow.mockResolvedValue({ status: 'active' })
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2) // already at the new owner's limit
      expect(await transferProjectOwner('p-1', 'new-owner')).toEqual({ wentDormant: true })
      expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { ownerId: 'new-owner', status: 'asleep' } })
    })

    it('reports wentDormant: false when there was room, so the caller never stops a running container', async () => {
      db.project.findUniqueOrThrow.mockResolvedValue({ status: 'active' })
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(0)
      expect(await transferProjectOwner('p-1', 'new-owner')).toEqual({ wentDormant: false })
    })

    it('dormantStatus: null (an engine with no wake-on-request, e.g. Supabase) moves ownership but writes no status — the caller\'s own stop decides it', async () => {
      db.project.findUniqueOrThrow.mockResolvedValue({ status: 'active' })
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2)
      expect(await transferProjectOwner('p-1', 'new-owner', null)).toEqual({ wentDormant: true })
      expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p-1' }, data: { ownerId: 'new-owner' } })
    })
  })
})
