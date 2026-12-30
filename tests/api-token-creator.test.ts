import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  apiToken: { findUnique: vi.fn(), update: vi.fn(async () => ({})) },
  user: { findUnique: vi.fn() },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

import { resolvePlatformActor } from '@/lib/api-tokens'

const call = () => resolvePlatformActor(new Request('http://panel/api/platform/projects', { headers: { authorization: 'Bearer smbt_token' } }))
const creator = { id: 'u1', email: 'admin@example.com', role: 'admin', disabled: false, approval: 'approved' }

beforeEach(() => {
  vi.clearAllMocks()
  db.apiToken.findUnique.mockResolvedValue({ id: 't1', createdById: 'u1', scope: 'admin', name: 'ci' })
})

describe('a token acts only as long as the account that made it', () => {
  it('works for an active administrator', async () => {
    db.user.findUnique.mockResolvedValue(creator)
    expect((await call())?.userId).toBe('u1')
  })

  it.each([
    ['disabled', { disabled: true }],
    ['not approved', { approval: 'pending' }],
  ])('refuses one whose account is %s', async (_name, change) => {
    db.user.findUnique.mockResolvedValue({ ...creator, ...change })
    await expect(call()).rejects.toMatchObject({ status: 403 })
    expect(db.apiToken.update).not.toHaveBeenCalled()
  })
})
