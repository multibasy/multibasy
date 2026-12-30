import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { findMany: vi.fn() }, projectBackup: { groupBy: vi.fn(), findMany: vi.fn() } }))
const backup = vi.hoisted(() => vi.fn())
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/engines/index', () => ({ engineOf: () => ({ backup }) }))
vi.mock('@/lib/backup', () => ({ DEFAULT_RETENTION: {}, pruneBackups: vi.fn() }))

import { backUpOtherEngines } from '@/lib/engines/archives'

const HOUR = 3_600_000

beforeEach(() => {
  vi.clearAllMocks()
  db.project.findMany.mockResolvedValue([{ id: 'old', slug: 'old-1' }, { id: 'fresh', slug: 'fresh-1' }])
  db.projectBackup.groupBy.mockResolvedValue([
    { projectId: 'old', _max: { createdAt: new Date(Date.now() - 25 * HOUR) } },
    { projectId: 'fresh', _max: { createdAt: new Date(Date.now() - HOUR) } },
  ])
})

describe('daily copies of engines with their own archive', () => {
  it('copies only running projects of those engines that are due', async () => {
    await backUpOtherEngines(24 * HOUR)
    expect(db.project.findMany.mock.calls[0][0].where).toEqual({ status: 'active', NOT: { engine: 'supabase' } })
    expect(backup.mock.calls.map(([project]) => project.id)).toEqual(['old'])
  })

  it('does not retry a failed project at once', async () => {
    backup.mockRejectedValueOnce(new Error('disk full'))
    await backUpOtherEngines(24 * HOUR)
    await backUpOtherEngines(24 * HOUR)
    expect(backup).toHaveBeenCalledTimes(1)
  })
})
