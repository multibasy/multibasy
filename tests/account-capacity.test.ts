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

import { readAccountLimits, withActiveSlot, DEFAULT_ACCOUNT_ACTIVE_LIMIT, DEFAULT_ACCOUNT_TOTAL_LIMIT } from '@/lib/account-capacity'

describe('account database limits', () => {
  beforeEach(() => {
    db.panelSettings.findMany.mockResolvedValue([])
    db.project.count.mockResolvedValue(0)
  })

  it('is unlimited for an invited account or the owner (projectLimit null)', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: null })
    const result = await withActiveSlot('owner-1', async () => 'created')
    expect(result).toEqual({ ok: true, result: 'created' })
    expect(db.project.count).not.toHaveBeenCalled()
  })

  it('falls back to the default limits when no setting is stored', async () => {
    expect(await readAccountLimits()).toEqual({ activeLimit: DEFAULT_ACCOUNT_ACTIVE_LIMIT, totalLimit: DEFAULT_ACCOUNT_TOTAL_LIMIT })
  })

  it('refuses a third active database for a limited account', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.count.mockImplementation(({ where }: { where: { status?: string } }) =>
      Promise.resolve(where.status === 'active' ? 2 : 2),
    )
    const result = await withActiveSlot('limited-1', async () => 'created')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/active database/)
  })

  it('refuses an 11th sleeping database (12th in all) even while under the active limit', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.count.mockImplementation(({ where }: { where: { status?: string } }) =>
      Promise.resolve(where.status === 'active' ? 0 : 12),
    )
    const result = await withActiveSlot('limited-1', async () => 'created')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/12 databases in all/)
  })

  it('allows a database under both limits', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.count.mockImplementation(({ where }: { where: { status?: string } }) =>
      Promise.resolve(where.status === 'active' ? 1 : 3),
    )
    const result = await withActiveSlot('limited-1', async () => 'created')
    expect(result).toEqual({ ok: true, result: 'created' })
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

  it('serializes two requests racing for the account’s last active slot: only one succeeds', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    let active = 1 // one slot left before either request runs
    db.project.count.mockImplementation(({ where }: { where: { status?: string } }) =>
      Promise.resolve(where.status === 'active' ? active : active),
    )
    const land = async () => {
      active += 1
      return 'landed'
    }
    const [first, second] = await Promise.all([
      withActiveSlot('racer', land),
      withActiveSlot('racer', land),
    ])
    const outcomes = [first, second]
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
    expect(outcomes.filter((r) => !r.ok)).toHaveLength(1)
  })

  it('leaves nothing to give back when the work itself fails', async () => {
    db.user.findUnique.mockResolvedValue({ projectLimit: 2 })
    db.project.count.mockResolvedValue(0)
    await expect(withActiveSlot('limited-1', async () => { throw new Error('create failed') })).rejects.toThrow('create failed')
    // The next check re-reads the same (unchanged) counts; nothing was reserved ahead of time.
    const result = await withActiveSlot('limited-1', async () => 'ok')
    expect(result).toEqual({ ok: true, result: 'ok' })
  })
})
