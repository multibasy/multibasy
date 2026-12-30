/**
 * specs/018: the full-server guard. Refuses before memory or disk would drop below the owner's
 * floor, and counts a start already in progress as if it had already landed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ panelSettings: { findMany: vi.fn(), upsert: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const fsp = vi.hoisted(() => ({ readFile: vi.fn(), statfs: vi.fn() }))
vi.mock('node:fs/promises', () => fsp)

vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => '/data/projects' }))

import { checkServerCapacity, withCapacityReservation, readCapacityFloors, DEFAULT_MEMORY_FLOOR_GB, DEFAULT_DISK_FLOOR_GB } from '@/lib/server-capacity'

const GB = 2 ** 30

function setFreeMemoryGb(gb: number) {
  fsp.readFile.mockResolvedValue(`MemAvailable:   ${Math.round((gb * GB) / 1024)} kB\n`)
}

function setFreeDiskGb(gb: number) {
  fsp.statfs.mockResolvedValue({ bavail: gb, bsize: GB })
}

describe('the full-server guard', () => {
  beforeEach(() => {
    db.panelSettings.findMany.mockResolvedValue([])
    setFreeMemoryGb(50)
    setFreeDiskGb(500)
  })
  afterEach(() => vi.clearAllMocks())

  it('falls back to the default floors when no setting is stored', async () => {
    expect(await readCapacityFloors()).toEqual({ memoryFloorGb: DEFAULT_MEMORY_FLOOR_GB, diskFloorGb: DEFAULT_DISK_FLOOR_GB })
  })

  it('allows a start with plenty of headroom', async () => {
    expect(await checkServerCapacity()).toEqual({ ok: true })
  })

  it('refuses when memory would drop below the floor', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + 0.1)
    const result = await checkServerCapacity()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/memory/)
  })

  it('refuses when disk would drop below the floor', async () => {
    setFreeDiskGb(DEFAULT_DISK_FLOOR_GB - 1)
    const result = await checkServerCapacity()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/disk/)
  })

  it('counts a start already in progress, refusing a second one that would push memory under the floor', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + 1) // one more start's worth of room, not two
    let release: () => void = () => {}
    const pending = withCapacityReservation(() => new Promise((resolve) => { release = () => resolve('done') }), 1)
    const second = await checkServerCapacity(1)
    expect(second.ok).toBe(false)
    release()
    await pending
  })

  it('gives the counted memory back once a start finishes, succeeding or failing', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + 1)
    await withCapacityReservation(async () => 'done', 1).catch(() => undefined)
    expect((await checkServerCapacity(1)).ok).toBe(true)

    await withCapacityReservation(async () => { throw new Error('start failed') }, 1).catch(() => undefined)
    expect((await checkServerCapacity(1)).ok).toBe(true)
  })
})
