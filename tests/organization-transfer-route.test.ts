/**
 * Transferring org ownership can force a project dormant for capacity reasons (specs/018). Each
 * engine must actually be stopped, not just have its status column flipped: PocketBase stops its
 * container and lands `asleep` (wakeable later by request); Supabase has no wake-on-request at
 * all, so it runs its own real pause and lands `paused` instead.
 */
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  organization: { findUnique: vi.fn(), update: vi.fn() },
  organizationMember: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  project: { findMany: vi.fn() },
  $transaction: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

const auth = vi.hoisted(() => ({ getSessionUser: vi.fn() }))
vi.mock('@/lib/auth', () => auth)

const access = vi.hoisted(() => ({ recordAudit: vi.fn() }))
vi.mock('@/lib/access', () => access)

const capacity = vi.hoisted(() => ({ transferProjectOwner: vi.fn() }))
vi.mock('@/lib/account-capacity', () => capacity)

const pb = vi.hoisted(() => ({ syncRoutes: vi.fn() }))
vi.mock('@/lib/engines/pocketbase', () => pb)

const pbDocker = vi.hoisted(() => ({ stopContainer: vi.fn() }))
vi.mock('@/lib/engines/pocketbase/docker', () => pbDocker)

const engines = vi.hoisted(() => ({
  can: vi.fn((project: { engine: string }) => project.engine === 'pocketbase'),
  engineOf: vi.fn(() => ({ stop: vi.fn().mockResolvedValue(undefined) })),
}))
vi.mock('@/lib/engines', () => engines)

import { POST } from '@/app/api/organizations/[orgId]/transfer/route'

const post = (orgId: string, memberId: string) =>
  POST(
    new NextRequest(`http://panel.test/api/organizations/${orgId}/transfer`, {
      method: 'POST', body: JSON.stringify({ memberId }),
    }),
    { params: Promise.resolve({ orgId }) },
  )

describe('POST /api/organizations/[orgId]/transfer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auth.getSessionUser.mockResolvedValue({ id: 'owner-1', email: 'owner@example.com' })
    db.organization.findUnique.mockResolvedValue({ id: 'org-1', name: 'Acme', ownerId: 'owner-1' })
    db.organizationMember.findFirst.mockResolvedValue({ id: 'member-1', userId: 'new-owner' })
    db.$transaction.mockResolvedValue(undefined)
    access.recordAudit.mockResolvedValue(undefined)
  })

  it('stops a PocketBase project for real and lands it asleep; a Supabase one runs its own pause and lands paused', async () => {
    db.project.findMany.mockResolvedValue([
      { id: 'p-pb', slug: 'p-pb-slug', name: 'PB Project', engine: 'pocketbase' },
      { id: 'p-sb', slug: 'p-sb-slug', name: 'SB Project', engine: 'supabase' },
    ])
    capacity.transferProjectOwner.mockResolvedValue({ wentDormant: true })

    const res = await post('org-1', 'member-1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.sleptProjects.sort()).toEqual(['PB Project', 'SB Project'])

    expect(capacity.transferProjectOwner).toHaveBeenCalledWith('p-pb', 'new-owner', 'asleep')
    expect(capacity.transferProjectOwner).toHaveBeenCalledWith('p-sb', 'new-owner', null)
    expect(pbDocker.stopContainer).toHaveBeenCalledWith('p-pb-slug')
    expect(pbDocker.stopContainer).not.toHaveBeenCalledWith('p-sb-slug')
    expect(engines.engineOf).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-sb' }))
    expect(pb.syncRoutes).toHaveBeenCalledTimes(1) // only because a PocketBase project was among them
  })

  it('a project that kept its slot is never stopped and never reported as slept', async () => {
    db.project.findMany.mockResolvedValue([{ id: 'p-pb', slug: 'p-pb-slug', name: 'PB Project', engine: 'pocketbase' }])
    capacity.transferProjectOwner.mockResolvedValue({ wentDormant: false })

    const res = await post('org-1', 'member-1')
    const body = await res.json()
    expect(body.sleptProjects).toEqual([])
    expect(pbDocker.stopContainer).not.toHaveBeenCalled()
  })

  it('one project failing to stop does not stop the loop from handling the rest', async () => {
    db.project.findMany.mockResolvedValue([
      { id: 'p-1', slug: 'p-1-slug', name: 'First', engine: 'pocketbase' },
      { id: 'p-2', slug: 'p-2-slug', name: 'Second', engine: 'pocketbase' },
    ])
    capacity.transferProjectOwner.mockResolvedValue({ wentDormant: true })
    pbDocker.stopContainer.mockRejectedValueOnce(new Error('docker is briefly unreachable'))

    const res = await post('org-1', 'member-1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.sleptProjects.sort()).toEqual(['First', 'Second'])
    expect(pbDocker.stopContainer).toHaveBeenCalledTimes(2)
  })

  it('one project failing to move at all does not 500 the whole transfer or stop the rest from moving, and is named', async () => {
    db.project.findMany.mockResolvedValue([
      { id: 'p-1', slug: 'p-1-slug', name: 'First', engine: 'pocketbase' },
      { id: 'p-2', slug: 'p-2-slug', name: 'Second', engine: 'pocketbase' },
    ])
    capacity.transferProjectOwner
      .mockRejectedValueOnce(new Error('database briefly unreachable'))
      .mockResolvedValueOnce({ wentDormant: true })

    const res = await post('org-1', 'member-1')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.failedProjects).toEqual(['First'])
    expect(body.sleptProjects).toEqual(['Second'])
    expect(capacity.transferProjectOwner).toHaveBeenCalledTimes(2)
    expect(pbDocker.stopContainer).toHaveBeenCalledWith('p-2-slug')
    expect(pbDocker.stopContainer).not.toHaveBeenCalledWith('p-1-slug')
  })
})
