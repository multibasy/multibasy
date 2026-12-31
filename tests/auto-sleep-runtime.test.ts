/**
 * The live half of auto-sleep: this file covers only the reconciliation step added for the
 * transfer route's own best-effort stop (specs/018) - a project can land `asleep` with its
 * PocketBase container still running when that stop failed, and this is what corrects it on the
 * next pass. The decision logic itself (decideAutoSleep) is covered in auto-sleep.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { findMany: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const docker = vi.hoisted(() => ({ containerState: vi.fn(), readProxyStatus: vi.fn(), stopContainer: vi.fn() }))
vi.mock('@/lib/engines/pocketbase/docker', () => docker)

const capacity = vi.hoisted(() => ({ readAutoSleepDays: vi.fn() }))
vi.mock('@/lib/account-capacity', () => capacity)

vi.mock('@/lib/auto-sleep-action', () => ({ putProjectToSleep: vi.fn() }))
vi.mock('@/lib/access', () => ({ recordAudit: vi.fn() }))
vi.mock('@/lib/panel-mail', () => ({ sendAutoSleepMail: vi.fn() }))
vi.mock('@/lib/cron-database', () => ({ hasCronDatabase: vi.fn() }))
vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => '/data/projects' }))
vi.mock('@/lib/project-requests', () => ({ readProjectRequestActivity: vi.fn() }))

import { runOnce } from '@/lib/auto-sleep-runtime'

type FindManyArgs = { where: { status?: string } }

describe('runOnce: reconciling an asleep row whose container is still running', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capacity.readAutoSleepDays.mockResolvedValue(2)
    docker.readProxyStatus.mockResolvedValue({})
  })

  it('stops a container left running under an asleep row (a transfer whose own stop failed)', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      where.status === 'asleep' ? [{ slug: 'stranded-slug' }] : [])
    docker.containerState.mockResolvedValue({ running: true })

    await runOnce()

    expect(docker.stopContainer).toHaveBeenCalledWith('stranded-slug')
  })

  it('leaves an asleep project alone once its container is already stopped', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      where.status === 'asleep' ? [{ slug: 'already-down-slug' }] : [])
    docker.containerState.mockResolvedValue({ running: false })

    await runOnce()

    expect(docker.stopContainer).not.toHaveBeenCalled()
  })

  it('one project failing to check or stop does not break the pass for the rest, or auto-sleep itself', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      where.status === 'asleep' ? [{ slug: 'broken-slug' }] : [])
    docker.containerState.mockRejectedValue(new Error('docker unreachable'))

    await expect(runOnce()).resolves.toBeUndefined()
  })
})
