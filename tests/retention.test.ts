import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = new Map<string, string>()
let broken = ''
const invitations = vi.fn(async (_: unknown) => ({ count: 2 }))
const tokens = vi.fn(async (_: unknown) => ({ count: 1 }))
const audit = vi.fn(async (_: unknown) => ({ count: 5 }))
vi.mock('@/lib/db', () => ({
  prisma: {
    panelSettings: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        if (where.key === broken) throw new Error('connection lost')
        return settings.has(where.key) ? { value: settings.get(where.key) } : null
      },
      upsert: async ({ where, create }: { where: { key: string }; create: { value: string } }) => settings.set(where.key, create.value),
    },
    invitation: { deleteMany: (args: unknown) => invitations(args) },
    verificationToken: { deleteMany: (args: unknown) => tokens(args) },
    auditLog: { deleteMany: (args: unknown) => audit(args) },
  },
}))

import { deleteOldRecords, monthsBefore, readRetention, retentionPassIfDue, validRetention, writeRetention } from '@/lib/retention'

const now = new Date('2026-06-15T12:00:00Z')

describe('how long records are kept', () => {
  beforeEach(() => {
    settings.clear()
    broken = ''
    vi.clearAllMocks()
  })

  it('keeps 30 days and 12 months unless the panel owner chose otherwise', async () => {
    expect(await readRetention()).toEqual({ recordDays: 30, auditMonths: 12 })
    await writeRetention({ recordDays: 7, auditMonths: 3 })
    expect(await readRetention()).toEqual({ recordDays: 7, auditMonths: 3 })
  })

  it('refuses values that are not whole numbers in range', () => {
    for (const bad of [null, {}, { recordDays: -1, auditMonths: 1 }, { recordDays: 1.5, auditMonths: 1 }, { recordDays: '30', auditMonths: 12 }, { recordDays: 30, auditMonths: 121 }]) {
      expect(validRetention(bad)).toBeNull()
    }
  })

  it('deletes only what is older than the limits, and leaves open invitations alone', async () => {
    expect(await deleteOldRecords({ recordDays: 30, auditMonths: 12 }, now)).toEqual({ invitations: 2, tokens: 1, auditEntries: 5 })
    const before = new Date('2026-05-16T12:00:00Z')
    expect(invitations).toHaveBeenCalledWith({ where: { OR: [{ expiresAt: { lt: before } }, { status: 'accepted', acceptedAt: { lt: before } }] } })
    expect(tokens).toHaveBeenCalledWith({ where: { expires: { lt: before } } })
    expect(audit).toHaveBeenCalledWith({ where: { createdAt: { lt: new Date('2025-06-15T12:00:00Z') } } })
  })

  it('deletes nothing for a limit of 0', async () => {
    await deleteOldRecords({ recordDays: 0, auditMonths: 0 }, now)
    expect(invitations).not.toHaveBeenCalled()
    expect(tokens).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('waits a day after the first start, then runs once a day', async () => {
    const after = (hours: number) => new Date(now.getTime() + hours * 60 * 60 * 1000)
    expect(await retentionPassIfDue(now)).toBeNull()
    expect(await retentionPassIfDue(after(23))).toBeNull()
    expect(audit).not.toHaveBeenCalled()
    expect(await retentionPassIfDue(after(25))).not.toBeNull()
    expect(await retentionPassIfDue(after(26))).toBeNull()
    expect(await retentionPassIfDue(after(50))).not.toBeNull()
    expect(audit).toHaveBeenCalledTimes(2)
  })

  it('deletes nothing when the stored rules cannot be read', async () => {
    settings.set('retentionLastRun', '2026-06-01T00:00:00Z')
    broken = 'retention'
    await expect(retentionPassIfDue(now)).rejects.toThrow('connection lost')
    expect(audit).not.toHaveBeenCalled()
    expect(invitations).not.toHaveBeenCalled()
  })

  it('deletes nothing when the stored rules are not valid', async () => {
    settings.set('retentionLastRun', '2026-06-01T00:00:00Z')
    for (const bad of ['', 'not json', '{"recordDays":-1,"auditMonths":12}', '{}']) {
      settings.set('retention', bad)
      await expect(retentionPassIfDue(now)).rejects.toThrow('cannot be read')
    }
    expect(audit).not.toHaveBeenCalled()
    expect(invitations).not.toHaveBeenCalled()
    expect(tokens).not.toHaveBeenCalled()
  })

  it('counts months by the calendar', () => {
    expect(monthsBefore(new Date('2026-03-31T00:00:00Z'), 1).toISOString()).toBe('2026-02-28T00:00:00.000Z')
  })
})
