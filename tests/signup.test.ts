import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  verificationToken: { count: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
  auditLog: { count: vi.fn(), create: vi.fn() },
  panelSettings: { findMany: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ hashPassword: async () => 'hashed', verifyPassword: async () => true }))
vi.mock('@/lib/panel-mail', () => ({ panelMailConfigured: () => true, sendSignupMail: vi.fn() }))

import { startEmailSignup } from '@/lib/signup'

const input = { email: 'new@example.com', password: 'long-enough-password', name: null, origin: 'http://panel', address: '203.0.113.5' }

describe('startEmailSignup - registration limits (specs/018)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.user.findUnique.mockResolvedValue(null) // no existing account
    db.verificationToken.count.mockResolvedValue(0) // under the hourly mail cap
    db.auditLog.count.mockResolvedValue(0) // no attempts recorded yet today
    db.panelSettings.findMany.mockResolvedValue([]) // default limits
    db.user.create.mockImplementation(async ({ data }) => ({ id: 'u1', ...data }))
  })

  it('creates the account and records an audit entry when every limit has room', async () => {
    expect(await startEmailSignup(input)).toBe('sent')
    expect(db.user.create).toHaveBeenCalled()
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'registration.signup',
        targetType: 'address',
        targetId: '203.0.113.5',
        metadata: { network: '203.0.113.0/24', userId: 'u1' },
      }),
    })
  })

  it('refuses once this address has reached its own daily limit, without creating a row', async () => {
    db.auditLog.count.mockResolvedValueOnce(3) // byAddress: at the default limit (3)
    expect(await startEmailSignup(input)).toBe('limited')
    expect(db.user.create).not.toHaveBeenCalled()
  })

  it('refuses once this network has reached its own daily limit', async () => {
    db.auditLog.count.mockResolvedValueOnce(0).mockResolvedValueOnce(10) // byAddress ok, byNetwork at the default limit (10)
    expect(await startEmailSignup(input)).toBe('limited')
    expect(db.user.create).not.toHaveBeenCalled()
  })

  it('refuses once the whole panel has reached its own daily ceiling', async () => {
    db.auditLog.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(100) // total at the default limit (100)
    expect(await startEmailSignup(input)).toBe('limited')
    expect(db.user.create).not.toHaveBeenCalled()
  })

  it('never applies the new-account limit to an address that already has one', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'existing', approval: 'unconfirmed', email: input.email })
    db.user.update.mockResolvedValue({ id: 'existing', email: input.email })
    db.auditLog.count.mockResolvedValue(999) // would refuse a *new* account; must not matter here
    expect(await startEmailSignup(input)).toBe('sent')
    expect(db.user.update).toHaveBeenCalled()
    expect(db.auditLog.create).not.toHaveBeenCalled()
  })

  it('an address networkOf cannot place is limited only by itself, never refused over the network check', async () => {
    db.auditLog.count.mockResolvedValueOnce(0) // byAddress ok; byNetwork is never even queried
    expect(await startEmailSignup({ ...input, address: 'unknown' })).toBe('sent')
    expect(db.auditLog.count).toHaveBeenCalledTimes(2) // byAddress and total only, not byNetwork
  })
})
