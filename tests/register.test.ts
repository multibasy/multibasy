import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({
  user: { count: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  panelSettings: { findMany: vi.fn(async () => []) },
  invitation: { findUnique: vi.fn(), findMany: vi.fn(async () => [{ invitedById: 'admin' }]), count: vi.fn(async () => 1) },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ hashPassword: async () => 'hashed' }))
vi.mock('@/lib/platform-mail', () => ({ refreshPlatformMail: vi.fn() }))

import { POST } from '@/app/api/auth/register/route'
import { hashInviteToken } from '@/lib/invitations'

const TOKEN = 'the-token-of-the-link'
const pending = { email: 'invited@example.com', status: 'pending', expiresAt: new Date(Date.now() + 60_000) }
let stored: Record<string, typeof pending>

const register = (body: Record<string, unknown>) =>
  POST(new NextRequest('http://panel/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email: 'Invited@example.com', password: 'long-enough', ...body }),
  }))

beforeEach(() => {
  vi.clearAllMocks()
  stored = { [hashInviteToken(TOKEN)]: { ...pending } }
  db.user.count.mockResolvedValue(3)
  db.user.findUnique.mockResolvedValue(null)
  db.user.create.mockImplementation(async ({ data }) => ({ id: 'u1', ...data }))
  db.invitation.findUnique.mockImplementation(async ({ where }) => stored[where.tokenHash] ?? null)
})

describe('registration after the first account', () => {
  it('accepts the token of the invitation with its address', async () => {
    expect((await register({ invite: TOKEN })).status).toBe(200)
    expect(db.user.create.mock.calls[0][0].data).toMatchObject({ email: 'invited@example.com', role: 'member' })
  })

  it.each([
    ['no token', {}],
    ['a wrong token', { invite: 'something-else' }],
    ['another address', { invite: TOKEN, email: 'stranger@example.com' }],
  ])('refuses %s, always with the same answer', async (_name, body) => {
    const res = await register(body)
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('Registration is invite-only.')
    expect(db.user.create).not.toHaveBeenCalled()
  })

  it.each([
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
    ['revoked', { status: 'revoked' }],
    ['already used', { status: 'accepted' }],
  ])('refuses an invitation that is %s', async (_name, change) => {
    Object.assign(stored[hashInviteToken(TOKEN)], change)
    expect((await register({ invite: TOKEN })).status).toBe(403)
    expect(db.user.create).not.toHaveBeenCalled()
  })

  it('still lets the first account in without any invitation', async () => {
    db.user.count.mockResolvedValue(0)
    expect((await register({})).status).toBe(200)
    expect(db.user.create.mock.calls[0][0].data.role).toBe('owner')
  })
})
