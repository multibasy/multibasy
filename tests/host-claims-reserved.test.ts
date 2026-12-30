import { describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { findFirst: vi.fn().mockResolvedValue(null) } }))
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => (args.at(-1) as (e: null, r: object) => void)(null, { stdout: '' }) }))

import { freeAddressName, platformKeeps } from '@/lib/host-claims'

const env = { AUTH_URL: 'https://panel.example.com', PANEL_ALIASES: 'other.example.org', SMBT_PROJECT_DOMAIN: 'apps.example.net' } as unknown as NodeJS.ProcessEnv

describe('names the platform keeps', () => {
  it('covers the panel, its aliases and reserved names beside them', () => {
    for (const host of ['panel.example.com', 'other.example.org', 'api.example.com', 'mail.example.org', 'db.apps.example.net']) {
      expect(platformKeeps(host, env), host).toBe(true)
    }
  })

  it('leaves other people\'s domains and ordinary names alone', () => {
    for (const host of ['api.customer.com', 'shop.example.com', 'api.shop.example.com']) expect(platformKeeps(host, env), host).toBe(false)
  })

  it('numbers a reserved name and one that is a custom domain of another project', async () => {
    vi.stubEnv('SMBT_PROJECT_DOMAIN', 'apps.example.net')
    vi.stubEnv('AUTH_URL', 'https://panel.example.com')
    expect(await freeAddressName('api', [], env)).toBe('api-2')
    db.project.findFirst.mockImplementation(async ({ where }) => (where.OR[0].domain === 'shop.apps.example.net' ? { id: 'x' } : null))
    expect(await freeAddressName('shop', [], env)).toBe('shop-2')
    vi.unstubAllEnvs()
  })
})
