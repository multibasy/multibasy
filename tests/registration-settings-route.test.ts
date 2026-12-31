import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const store = vi.hoisted(() => new Map<string, string>())
vi.mock('@/lib/db', () => ({
  prisma: {
    panelSettings: {
      findMany: vi.fn(async ({ where }: { where: { key: string | { in: string[] } } }) =>
        [...store].filter(([key]) => (typeof where.key === 'string' ? key === where.key : where.key.in.includes(key))).map(([key, value]) => ({ key, value }))),
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
        store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
      upsert: vi.fn(async ({ where, create }: { where: { key: string }; create: { value: string } }) => store.set(where.key, create.value)),
    },
    user: { findMany: vi.fn(async () => []) },
    verificationToken: { count: vi.fn(async () => 0) },
  },
}))
vi.mock('@/lib/access', () => ({ requirePanelOwner: async () => ({ session: { user: { id: 'o', email: 'o@x' } } }), recordAudit: vi.fn() }))
vi.mock('@/lib/panel-mail', () => ({ panelMailConfigured: () => true }))

import { GET, PUT } from '@/app/api/admin/registration/route'

const request = (body?: unknown) =>
  new NextRequest('http://panel/api/admin/registration', body === undefined ? undefined : { method: 'PUT', body: JSON.stringify(body) })

beforeEach(() => store.clear())

describe('the limits of a self-registered account in the settings', () => {
  it('shows the ones that are enforced', async () => {
    expect((await (await GET(request())).json()).account).toEqual({ activeLimit: 2, totalLimit: 12 })
  })

  it('changes them, and leaves what is not sent as it was', async () => {
    store.set('registrationProjectLimit', '7')
    expect((await PUT(request({ mode: 'open', account: { activeLimit: 1, totalLimit: 4 } }))).status).toBe(200)
    expect(store.get('accountActiveLimit')).toBe('1')
    expect(store.get('accountTotalLimit')).toBe('4')
    expect(store.get('registrationProjectLimit')).toBe('7')
    await PUT(request({ mode: 'invited' }))
    expect(store.get('accountTotalLimit')).toBe('4')
  })

  it.each([
    ['a negative one', { activeLimit: -1, totalLimit: 4 }],
    ['more active than in all', { activeLimit: 5, totalLimit: 4 }],
    ['not a number', { activeLimit: 'two', totalLimit: 4 }],
  ])('refuses %s and changes nothing', async (_name, account) => {
    expect((await PUT(request({ mode: 'open', account }))).status).toBe(400)
    expect(store.size).toBe(0)
  })
})

describe('the auto-sleep window in the settings (specs/018)', () => {
  it('shows the default when nothing is stored', async () => {
    expect((await (await GET(request())).json()).autoSleepDays).toBe(2)
  })

  it('changes it, and leaves it alone when left out', async () => {
    expect((await PUT(request({ mode: 'open', autoSleepDays: 5 }))).status).toBe(200)
    expect(store.get('accountAutoSleepDays')).toBe('5')
    await PUT(request({ mode: 'invited' }))
    expect(store.get('accountAutoSleepDays')).toBe('5')
  })

  it.each([
    ['zero - "never" is a different setting, per project', 0],
    ['a negative one', -1],
    ['not a number', 'five'],
    ['over a year', 400],
  ])('refuses %s and changes nothing', async (_name, autoSleepDays) => {
    expect((await PUT(request({ mode: 'open', autoSleepDays }))).status).toBe(400)
    expect(store.size).toBe(0)
  })
})
