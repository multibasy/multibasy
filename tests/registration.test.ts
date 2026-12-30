import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ panelSettings: { findMany: vi.fn(), upsert: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

import { readRegistrationLimits, writeRegistrationLimits } from '@/lib/registration'
import { DEFAULT_REGISTRATION_LIMITS } from '@/lib/registration-limits'

describe('registration limit settings (specs/018)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('falls back to sensible defaults when nothing is stored', async () => {
    db.panelSettings.findMany.mockResolvedValue([])
    expect(await readRegistrationLimits()).toEqual(DEFAULT_REGISTRATION_LIMITS)
  })

  it('reads back stored values', async () => {
    db.panelSettings.findMany.mockResolvedValue([
      { key: 'registrationPerAddressPerDay', value: '5' },
      { key: 'registrationPerNetworkPerDay', value: '20' },
      { key: 'registrationPerDay', value: '200' },
    ])
    expect(await readRegistrationLimits()).toEqual({ perAddressPerDay: 5, perNetworkPerDay: 20, perDay: 200 })
  })

  it('falls back to the default for a bad stored value, rather than stop every signup', async () => {
    db.panelSettings.findMany.mockResolvedValue([{ key: 'registrationPerAddressPerDay', value: 'garbage' }])
    expect((await readRegistrationLimits()).perAddressPerDay).toBe(DEFAULT_REGISTRATION_LIMITS.perAddressPerDay)
  })

  it('writes every key as an upsert', async () => {
    await writeRegistrationLimits({ perAddressPerDay: 1, perNetworkPerDay: 2, perDay: 3 })
    expect(db.panelSettings.upsert).toHaveBeenCalledTimes(3)
    expect(db.panelSettings.upsert).toHaveBeenCalledWith({
      where: { key: 'registrationPerAddressPerDay' },
      create: { key: 'registrationPerAddressPerDay', value: '1' },
      update: { value: '1' },
    })
  })
})
