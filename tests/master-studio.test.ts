import fs from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const findUnique = vi.fn()
vi.mock('@/auth', () => ({ auth: async () => null }))
vi.mock('@/lib/db', () => ({ prisma: { user: { findUnique: () => findUnique() }, project: { findUnique: async () => null } } }))

import { canOpenStudio } from '@/lib/studio-access'
import { MASTER_SLUG, masterStudioHost } from '@/lib/master'
import { platformKeeps } from '@/lib/host-claims'
import { ensurePanelFileRoute } from '@/lib/traefik'

describe('the master database Studio', () => {
  beforeEach(() => {
    vi.stubEnv('MASTER_STUDIO_URL', 'http://studio:3000')
    vi.stubEnv('AUTH_URL', 'https://panel.example.test')
    vi.stubEnv('SMBT_PROJECT_DOMAIN', '')
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined)
    vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('opens for the platform owner and nobody else, not even a platform admin', async () => {
    findUnique.mockResolvedValue({ role: 'owner', disabled: false })
    expect(await canOpenStudio('u', MASTER_SLUG)).toBe(true)
    for (const user of [{ role: 'admin', disabled: false }, { role: 'member', disabled: false }, { role: 'owner', disabled: true }, null]) {
      findUnique.mockResolvedValue(user)
      expect(await canOpenStudio('u', MASTER_SLUG)).toBe(false)
    }
  })

  it('does not exist on an installation without the stack', async () => {
    vi.stubEnv('MASTER_STUDIO_URL', '')
    findUnique.mockResolvedValue({ role: 'owner', disabled: false })
    expect(await canOpenStudio('u', MASTER_SLUG)).toBe(false)
    expect(masterStudioHost()).toBeNull()
    await ensurePanelFileRoute()
    expect(String(vi.mocked(fs.writeFile).mock.calls[0][1])).not.toContain('master-studio')
  })

  it('keeps its host, so no project or custom domain can take it', () => {
    for (const host of [masterStudioHost()!, 'multibasy-system.example.test']) {
      expect(platformKeeps(host, { AUTH_URL: 'https://panel.example.test' })).toBe(true)
    }
  })

  it('has a host of its own that goes to the panel, marked for the Studio gateway', async () => {
    expect(masterStudioHost()).toBe('multibasy-system-studio.example.test')
    await ensurePanelFileRoute()
    const config = String(vi.mocked(fs.writeFile).mock.calls[0][1])
    expect(config).toContain('Host(`multibasy-system-studio.example.test`)')
    expect(config).toContain('X-Studio-Gateway: "/gateway/studio/multibasy-system"')
    expect(config).not.toContain('studio:3000')
  })
})
