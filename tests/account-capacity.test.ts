/**
 * specs/018: a limited (self-registered) account's active/total limits, and that two requests
 * racing for the account's last slot cannot both pass.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  project: { count: vi.fn() },
  panelSettings: { findMany: vi.fn(), upsert: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

import { readAccountLimits, withinTotalLimit, withActiveSlot, DEFAULT_ACCOUNT_ACTIVE_LIMIT, DEFAULT_ACCOUNT_TOTAL_LIMIT } from '@/lib/account-capacity'

describe('account database limits', () => {
  beforeEach(() => {
    db.panelSettings.findMany.mockResolvedValue([])
    db.project.count.mockResolvedValue(0)
  })

  it('is unlimited for an invited account or the owner (projectLimit null)', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: null })
    expect(await withActiveSlot('owner-1', async () => 'created')).toEqual({ ok: true, result: 'created' })
    expect(await withinTotalLimit('owner-1', async () => 'created')).toEqual({ ok: true, result: 'created' })
    expect(db.project.count).not.toHaveBeenCalled()
  })

  it('falls back to the default limits when no setting is stored', async () => {
    expect(await readAccountLimits()).toEqual({ activeLimit: DEFAULT_ACCOUNT_ACTIVE_LIMIT, totalLimit: DEFAULT_ACCOUNT_TOTAL_LIMIT })
  })

  describe('the total limit (12, where a row is made)', () => {
    it('refuses a 13th database', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(12)
      const result = await withinTotalLimit('limited-1', async () => 'created')
      expect(result.ok).toBe(false)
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

    it('creating 12 (all sleeping) then deploying all of them stops at 2 active', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let total = 0
      let active = 0
      db.project.count.mockImplementation(({ where }: { where: { status?: unknown } }) =>
        Promise.resolve(where.status !== undefined ? active : total),
      )
      for (let i = 0; i < 12; i++) {
        expect((await withinTotalLimit('deployer', async () => { total += 1; return 'created' })).ok).toBe(true)
      }
      let deployed = 0
      for (let i = 0; i < 12; i++) {
        const result = await withActiveSlot('deployer', async () => { active += 1; deployed += 1; return 'deployed' })
        if (!result.ok) break
      }
      expect(deployed).toBe(2)
    })
  })

  describe('the active limit (2, where containers start)', () => {
    it('refuses a third active database', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2)
      const result = await withActiveSlot('limited-1', async () => 'started')
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toMatch(/active database/)
    })

    it('counts provisioning (and anything not paused/stopped/failed) as active, not only the active status', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let seenStatus: unknown
      db.project.count.mockImplementation(({ where }: { where: { status?: unknown } }) => {
        seenStatus = where.status
        return Promise.resolve(2) // a provisioning row and an active one: still "2 active" for the limit
      })
      const result = await withActiveSlot('limited-1', async () => 'started')
      expect(result.ok).toBe(false)
      expect(seenStatus).toEqual({ notIn: ['paused', 'stopped', 'failed'] })
    })

    it('allows a database under the limit', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(1)
      expect(await withActiveSlot('limited-1', async () => 'started')).toEqual({ ok: true, result: 'started' })
    })

    it('does not count the database itself when it is the one going active again', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let seenExclusion: unknown
      db.project.count.mockImplementation(({ where }: { where: { id?: unknown } }) => {
        seenExclusion = where.id
        return Promise.resolve(1)
      })
      await withActiveSlot('limited-1', async () => 'resumed', { excludeProjectId: 'p-1' })
      expect(seenExclusion).toEqual({ not: 'p-1' })
    })

    it('Resume is refused with two already active', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(2)
      const result = await withActiveSlot('limited-1', async () => 'resumed', { excludeProjectId: 'p-3' })
      expect(result.ok).toBe(false)
    })

    it('serializes two requests racing for the account’s last active slot: only one succeeds', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      let active = 1 // one slot left before either request runs
      db.project.count.mockImplementation(() => Promise.resolve(active))
      const land = async () => { active += 1; return 'landed' }
      const [first, second] = await Promise.all([withActiveSlot('racer', land), withActiveSlot('racer', land)])
      const outcomes = [first, second]
      expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
      expect(outcomes.filter((r) => !r.ok)).toHaveLength(1)
    })

    it('leaves nothing to give back when the work itself fails', async () => {
      db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
      db.project.count.mockResolvedValue(0)
      await expect(withActiveSlot('limited-1', async () => { throw new Error('start failed') })).rejects.toThrow('start failed')
      // The next check re-reads the same (unchanged) counts; nothing was reserved ahead of time.
      expect(await withActiveSlot('limited-1', async () => 'ok')).toEqual({ ok: true, result: 'ok' })
    })
  })
})
