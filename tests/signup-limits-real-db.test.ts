/**
 * specs/018, registration limits, against a real database: only real transactions can show that
 * sign-ups arriving together cannot pass a limit.
 *   DATABASE_URL=<throwaway database> SIGNUP_LIMITS_INTEGRATION=1 npx vitest run tests/signup-limits-real-db
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const wanted = process.env.SIGNUP_LIMITS_INTEGRATION === '1'
const HOUR = 60 * 60 * 1000

describe.skipIf(!wanted)('sign-up limits against a real database', async () => {
  process.env.AUTH_SECRET ||= 'only-for-this-test'
  const { prisma } = await import('../src/lib/db')
  const limits = await import('../src/lib/signup-limits')

  beforeEach(async () => {
    await prisma.verificationToken.deleteMany({})
    await limits.writeSignupLimits({ perAddress: 3, perNetwork: 5, perDay: 8 })
  })

  const many = async (addresses: string[], now?: number) => (await Promise.all(addresses.map((a) => limits.reserveSignup(a, now)))).filter((r) => r.ok).length

  it('lets exactly the limit through when they arrive together, from one address', async () => {
    expect(await many(Array(40).fill('203.0.113.9'))).toBe(3)
  })

  it('holds the network limit over several addresses, and the day ceiling over several networks', async () => {
    expect(await many(Array.from({ length: 20 }, (_, i) => `198.51.100.${i + 1}`))).toBe(5)
    expect(await many(Array.from({ length: 20 }, (_, i) => `10.${i}.0.1`))).toBe(3)
  })

  it('counts one IPv6 network however many addresses it uses', async () => {
    expect(await many(Array.from({ length: 20 }, (_, i) => `2001:db8:1:2::${i + 1}`))).toBe(3)
  })

  it('survives a restart of the panel', async () => {
    await many(Array(3).fill('203.0.113.9'))
    vi.resetModules()
    const again = await import('../src/lib/signup-limits')
    expect((await again.reserveSignup('203.0.113.9')).ok).toBe(false)
  })

  it('says when the next one is possible, and lets it through then', async () => {
    const start = Date.now()
    await limits.reserveSignup('203.0.113.9', start)
    await limits.reserveSignup('203.0.113.9', start + HOUR)
    await limits.reserveSignup('203.0.113.9', start + 2 * HOUR)
    const refused = await limits.reserveSignup('203.0.113.9', start + 3 * HOUR)
    expect(refused).toEqual({ ok: false, retryAt: new Date(start + 24 * HOUR) })
    expect((await limits.reserveSignup('203.0.113.9', start + 24 * HOUR + 1)).ok).toBe(true)
  })

  it('keeps no address, and nothing once the day is over', async () => {
    const start = Date.now()
    await many(Array(5).fill('203.0.113.9'), start)
    const rows = await prisma.verificationToken.findMany()
    expect(rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(rows)).not.toContain('203.0.113')
    await limits.purgeSignupRecords(start + 24 * HOUR + 1)
    expect(await prisma.verificationToken.count()).toBe(0)
  })

  it('tells the owner the accepted and the refused of the last day', async () => {
    await many(Array(10).fill('203.0.113.9'))
    expect(await limits.signupStats()).toEqual({ accepted: 3, refused: 7 })
  })

  it('takes nobody when a limit is zero', async () => {
    await limits.writeSignupLimits({ perAddress: 3, perNetwork: 5, perDay: 0 })
    expect((await limits.reserveSignup('203.0.113.9')).ok).toBe(false)
  })
})
