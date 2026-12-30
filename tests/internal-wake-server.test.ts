/**
 * The proxy's own call into the panel (specs/018), as its own listener rather than a Next.js
 * route - the point being that nothing here ever goes through Next's request pipeline, which
 * fills in x-forwarded-* headers on every request regardless of where it came from. These tests
 * drive the real http.Server this module creates, not a stand-in for it.
 */
import http from 'node:http'
import { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ panelSettings: { findUnique: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const wake = vi.hoisted(() => ({ decideWake: vi.fn() }))
vi.mock('@/lib/engines/pocketbase/wake', () => wake)

import { INTERNAL_WAKE_PORT } from '@/lib/engines/pocketbase/names'
import { createServer } from '@/lib/internal-wake-server'

describe('the internal wake listener', () => {
  let server: http.Server
  let port: number

  beforeEach(async () => {
    vi.clearAllMocks()
    db.panelSettings.findUnique.mockResolvedValue({ value: 'the-real-secret' })
    server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/', method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
        (res) => {
          let text = ''
          res.on('data', (c) => (text += c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }))
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })

  const postRaw = (raw: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'POST', headers }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      req.on('error', reject)
      req.end(raw)
    })

  it('refuses a missing or wrong secret with 401', async () => {
    expect((await post({ name: 'p-pb' })).status).toBe(401)
    expect((await post({ name: 'p-pb' }, { 'x-multibasy-router': 'wrong' })).status).toBe(401)
  })

  it('a request carrying x-forwarded-for is treated exactly like any other, with the right secret, since this listener never looks at that header - the whole reason it exists apart from the Next.js route, which cannot avoid Next synthesizing one on every request', async () => {
    wake.decideWake.mockResolvedValue({ ok: true })
    const res = await post({ name: 'p-pb' }, { 'x-multibasy-router': 'the-real-secret', 'x-forwarded-for': '1.2.3.4' })
    expect(res.status).toBe(200)
    expect(wake.decideWake).toHaveBeenCalledWith('p')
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
    expect(ok.body).toEqual({ ok: true })

    wake.decideWake.mockResolvedValue({ ok: false })
    const refused = await post({ name: 'my-project-pb' }, headers)
    expect(refused.status).toBe(503)
    expect(refused.body).toEqual({ ok: false })
  })

  it('a GET (or any non-POST) is a plain 404, not run through the wake logic at all', async () => {
    const res = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (r) => resolve(r.statusCode ?? 0))
      req.on('error', reject)
      req.end()
    })
    expect(res).toBe(404)
    expect(wake.decideWake).not.toHaveBeenCalled()
  })

  it('broken JSON is a 400, not a 500', async () => {
    const status = await postRaw('{not json', { 'x-multibasy-router': 'the-real-secret', 'content-type': 'application/json' })
    expect(status).toBe(400)
    expect(wake.decideWake).not.toHaveBeenCalled()
  })

  it.each(['null', '42', '"x"', '[]'])('a body that parses to valid JSON but not an object with a name (%s) is a 400, not a 500', async (raw) => {
    const status = await postRaw(raw, { 'x-multibasy-router': 'the-real-secret', 'content-type': 'application/json' })
    expect(status).toBe(400)
    expect(wake.decideWake).not.toHaveBeenCalled()
  })

  it('a body over 1 KB is refused with 400, never buffered in full or parsed', async () => {
    const status = await postRaw(
      JSON.stringify({ name: 'x'.repeat(2000) }),
      { 'x-multibasy-router': 'the-real-secret', 'content-type': 'application/json' },
    )
    expect(status).toBe(400)
    expect(wake.decideWake).not.toHaveBeenCalled()
  })
})

describe('startOnce', () => {
  it('logs and keeps the process alive when the port is already taken, rather than crash on an unhandled error event', async () => {
    const blocker = http.createServer()
    await new Promise<void>((resolve) => blocker.listen(INTERNAL_WAKE_PORT, '0.0.0.0', resolve))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      vi.resetModules()
      const mod = await import('@/lib/internal-wake-server')
      expect(() => mod.startOnce()).not.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 50)) // the 'error' event fires asynchronously
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('did not start'))
    } finally {
      errorSpy.mockRestore()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
})
