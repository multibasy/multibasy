/**
 * The internal wake endpoint (specs/018): authenticated by the router secret already in the
 * routes file, nothing new. It answers only ok true/false - never the account, never why - and
 * resolves the container name the proxy sends ("<slug>-pb") back to the project's own slug.
 */
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ panelSettings: { findUnique: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const wake = vi.hoisted(() => ({ decideWake: vi.fn() }))
vi.mock('@/lib/engines/pocketbase/wake', () => wake)

import { POST } from '@/app/api/internal/pocketbase-wake/route'

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new NextRequest('http://panel.test/api/internal/pocketbase-wake', {
    method: 'POST', body: JSON.stringify(body), headers,
  }))

describe('POST /api/internal/pocketbase-wake', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    db.panelSettings.findUnique.mockResolvedValue({ value: 'the-real-secret' })
  })

  it('refuses with no secret configured, a missing header, or the wrong secret', async () => {
    expect((await post({ name: 'p-pb' })).status).toBe(401)
    expect((await post({ name: 'p-pb' }, { 'x-multibasy-router': 'wrong' })).status).toBe(401)
    db.panelSettings.findUnique.mockResolvedValue(null)
    expect((await post({ name: 'p-pb' }, { 'x-multibasy-router': 'the-real-secret' })).status).toBe(401)
  })

  it('refuses a request carrying any forwarded-for header, even with the right secret - it did not come straight from the proxy', async () => {
    const headers = { 'x-multibasy-router': 'the-real-secret', 'x-forwarded-for': '1.2.3.4' }
    const res = await post({ name: 'p-pb' }, headers)
    expect(res.status).toBe(401)
    expect(wake.decideWake).not.toHaveBeenCalled()
  })

  it('a missing or wrong-shaped body is a 400, never reaching decideWake', async () => {
    const headers = { 'x-multibasy-router': 'the-real-secret' }
    const res = await post({}, headers)
    expect(res.status).toBe(400)
    expect(wake.decideWake).not.toHaveBeenCalled()
  })

  it('resolves the container name back to the project slug and reports the answer as the status', async () => {
    const headers = { 'x-multibasy-router': 'the-real-secret' }
    wake.decideWake.mockResolvedValue({ ok: true })
    const ok = await post({ name: 'my-project-pb' }, headers)
    expect(wake.decideWake).toHaveBeenCalledWith('my-project')
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true })

    wake.decideWake.mockResolvedValue({ ok: false })
    const refused = await post({ name: 'my-project-pb' }, headers)
    expect(refused.status).toBe(503)
    expect(await refused.json()).toEqual({ ok: false })
  })
})
