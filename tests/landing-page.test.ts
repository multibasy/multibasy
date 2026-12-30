import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionUser = vi.fn()
const findUnique = vi.fn()
vi.mock('@/lib/auth', () => ({ getSessionUser: () => sessionUser() }))
vi.mock('@/lib/db', () => ({ prisma: { user: { findUnique: () => findUnique() } } }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`)
  },
}))

import LandingPage from '@/app/auth/landing/page'

const visit = (next?: string) => LandingPage({ searchParams: Promise.resolve({ next }) })

describe('coming back from a sign-in provider', () => {
  beforeEach(() => {
    sessionUser.mockResolvedValue({ id: 'u1' })
    findUnique.mockResolvedValue({ role: 'owner', disabled: false })
  })

  it('sends a system administrator to the system view and a member to their organizations', async () => {
    await expect(visit()).rejects.toThrow('redirect:/admin')
    findUnique.mockResolvedValue({ role: 'member', disabled: false })
    await expect(visit()).rejects.toThrow('redirect:/organizations')
  })

  it('lets an explicit path win, and ignores one that leaves the site', async () => {
    await expect(visit('/project/p1')).rejects.toThrow('redirect:/project/p1')
    await expect(visit('//evil.example')).rejects.toThrow('redirect:/admin')
  })

  it('goes to the sign-in form when there is no session', async () => {
    sessionUser.mockResolvedValue(null)
    await expect(visit('/project/p1')).rejects.toThrow('redirect:/auth/login?next=%2Fproject%2Fp1')
  })

  it('is where both provider buttons come back to', () => {
    const login = readFileSync('src/app/auth/login/page.tsx', 'utf8')
    expect(login).toContain("signIn('google', { redirectTo: after() })")
    expect(login).toContain("signIn('github', { redirectTo: after() })")
    expect(login).toContain("'/auth/landing'")
    expect(readFileSync('src/app/auth/register/page.tsx', 'utf8')).toContain("'/auth/landing'")
  })
})
