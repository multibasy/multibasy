import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const db = vi.hoisted(() => ({
  user: { count: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  account: { findUnique: vi.fn(async () => null) },
  panelSettings: { findMany: vi.fn(async () => [{ key: 'registration', value: 'open' }]) },
  invitation: { findUnique: vi.fn(async () => null), findMany: vi.fn(async (): Promise<{ invitedById: string }[]> => []), count: vi.fn(async () => 0) },
  verificationToken: { count: vi.fn(async () => 0), deleteMany: vi.fn(), create: vi.fn() },
}))
const reserve = vi.hoisted(() => vi.fn())
const mail = vi.hoisted(() => vi.fn())
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ hashPassword: async () => 'hashed', verifyPassword: async () => true }))
vi.mock('@/lib/panel-mail', () => ({ panelMailConfigured: () => true, sendSignupMail: mail }))
vi.mock('@/lib/signup-limits', () => ({ reserveSignup: reserve }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '1.1.1.1, 203.0.113.9' }) }))
vi.mock('next-auth', () => ({ default: () => ({ handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }) }))
vi.mock('@auth/prisma-adapter', () => ({ PrismaAdapter: () => ({}) }))

import { POST } from '@/app/api/auth/register/route'
import { authConfig } from '@/auth'

const register = (email: string) =>
  POST(new NextRequest('http://panel/api/auth/register', {
    method: 'POST',
    headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' },
    body: JSON.stringify({ email, password: 'long-enough-password' }),
  }))

const google = (email = 'new@example.com') =>
  authConfig.callbacks!.signIn!({
    user: { id: 'x', email },
    account: { provider: 'google', providerAccountId: 'g1', type: 'oidc' },
    profile: { email, email_verified: true },
  } as never)

beforeEach(() => {
  vi.clearAllMocks()
  process.env.AUTH_URL = 'https://panel.example'
  db.user.count.mockResolvedValue(3)
  db.user.findUnique.mockResolvedValue(null)
  db.user.create.mockImplementation(async ({ data }) => ({ id: 'u1', ...data }))
  reserve.mockResolvedValue({ ok: true })
})

describe('registering with a password', () => {
  it('asks the limit with the address the router saw', async () => {
    expect((await register('new@example.com')).status).toBe(202)
    expect(reserve).toHaveBeenCalledWith('203.0.113.9')
    expect(mail).toHaveBeenCalled()
  })

  it('refuses with one sentence and the time, the same whether the address has an account', async () => {
    reserve.mockResolvedValue({ ok: false, retryAt: new Date(Date.now() + 5 * 60 * 60 * 1000 - 1000) })
    const stranger = await register('new@example.com')
    db.user.findUnique.mockResolvedValue({ id: 'u9', approval: 'approved' })
    const known = await register('known@example.com')
    for (const res of [stranger, known]) {
      expect(res.status).toBe(429)
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(17_000)
    }
    const body = await stranger.json()
    expect(body).toEqual({ error: 'Too many new accounts just now. Try again in about 5 hours.' })
    expect(await known.json()).toEqual(body)
    expect(db.user.create).not.toHaveBeenCalled()
    expect(mail).not.toHaveBeenCalled()
  })

  it('counts an address that has an account too, so the count gives nothing away', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u9', approval: 'approved' })
    expect((await register('known@example.com')).status).toBe(202)
    expect(reserve).toHaveBeenCalled()
  })

  it('does not count the first account, the panel owner', async () => {
    db.user.count.mockResolvedValue(0)
    expect((await register('owner@example.com')).status).toBe(200)
    expect(reserve).not.toHaveBeenCalled()
  })
})

describe('registering with Google', () => {
  it('asks the same limit for a new account', async () => {
    expect(await google()).toBe(true)
    expect(reserve).toHaveBeenCalledWith('203.0.113.9')
  })

  it('refuses over the limit, with the time on the way to the sign-in page', async () => {
    reserve.mockResolvedValue({ ok: false, retryAt: new Date(Date.now() + 30 * 60 * 1000 - 1000) })
    expect(await google()).toBe('https://panel.example/auth/login?error=oauth_denied&reason=signup_limit&wait=30')
  })

  it('does not count somebody who has an account', async () => {
    db.user.findUnique.mockResolvedValue({ id: 'u9', approval: 'approved', emailVerified: new Date() })
    expect(await google()).toBe(true)
    expect(reserve).not.toHaveBeenCalled()
  })

  it('does not count an invited person', async () => {
    db.invitation.count.mockResolvedValue(1)
    db.invitation.findMany.mockResolvedValue([{ invitedById: 'admin' }])
    db.user.count.mockResolvedValue(1)
    expect(await google()).toBe(true)
    expect(reserve).not.toHaveBeenCalled()
  })
})
