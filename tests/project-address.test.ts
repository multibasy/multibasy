import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { findUnique: vi.fn() } }))
const certificate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/traefik', () => ({ getCertificateInfo: certificate }))

import { ADDRESS_PATIENCE_MS, projectAddress } from '@/lib/project-address'

const made = new Date('2026-12-30T00:00:00Z')
const at = (ms: number) => made.getTime() + ms
const row = (host?: string) => ({ createdAt: made, envVars: host ? [{ value: host }] : [] })

beforeEach(() => {
  vi.clearAllMocks()
  db.project.findUnique.mockResolvedValue(row('shop.example.com'))
})

describe('the address of a new project', () => {
  it('is ready only with a certificate a browser accepts', async () => {
    certificate.mockResolvedValue({ authorized: true })
    expect((await projectAddress('p', at(1000))).ready).toBe(true)
    certificate.mockResolvedValue({ authorized: false })
    expect(await projectAddress('p', at(1000))).toMatchObject({ ready: false, failing: false })
    certificate.mockResolvedValue(null)
    expect(await projectAddress('p', at(ADDRESS_PATIENCE_MS + 1))).toMatchObject({ ready: false, failing: true })
  })

  it('has nothing to wait for without a public host', async () => {
    for (const host of [undefined, 'shop.localhost']) {
      db.project.findUnique.mockResolvedValue(row(host))
      expect((await projectAddress('p', at(1000))).ready).toBe(true)
    }
    expect(certificate).not.toHaveBeenCalled()
  })
})
