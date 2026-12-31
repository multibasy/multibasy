/**
 * specs/018: the full-server guard. Refuses before memory or disk would drop below the owner's
 * floor, registers a start's estimate before any await (so two at once cannot both slip through),
 * and counts a start already in progress as if it had already landed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ panelSettings: { findMany: vi.fn(), upsert: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const fsp = vi.hoisted(() => ({ readFile: vi.fn(), statfs: vi.fn() }))
vi.mock('node:fs/promises', () => fsp)

vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => '/data/projects' }))

import {
  reserveCapacity,
  withCapacityReservation,
  readCapacityFloors,
  previewCapacity,
  DEFAULT_MEMORY_FLOOR_GB,
  DEFAULT_DISK_FLOOR_GB,
  ESTIMATED_START_MEMORY_GB,
  __clearPendingStartsForTests,
} from '@/lib/server-capacity'

const GB = 2 ** 30

let totalMemory = 64
let totalDisk = 2000

function setFreeMemoryGb(gb: number) {
  fsp.readFile.mockImplementation(async () => `MemTotal:   ${Math.round((totalMemory * GB) / 1024)} kB\nMemAvailable:   ${Math.round((gb * GB) / 1024)} kB\n`)
}

function setFreeDiskGb(gb: number) {
  fsp.statfs.mockImplementation(async () => ({ bavail: gb, blocks: totalDisk, bsize: GB }))
}

describe('the full-server guard', () => {
  beforeEach(() => {
    db.panelSettings.findMany.mockResolvedValue([])
    totalMemory = 64
    totalDisk = 2000
    setFreeMemoryGb(50)
    setFreeDiskGb(500)
  })
  afterEach(() => {
    vi.clearAllMocks()
    __clearPendingStartsForTests()
  })

  it('measures the parent folder while a new installation has no projects folder yet', async () => {
    fsp.statfs.mockImplementation(async (path: string) => {
      if (path !== '/data') throw Object.assign(new Error('no such folder'), { code: 'ENOENT' })
      return { bavail: 500, blocks: 2000, bsize: GB }
    })
    expect((await previewCapacity('pocketbase')).ok).toBe(true)
  })

  it('falls back to the default floors when no setting is stored', async () => {
    expect(await readCapacityFloors()).toEqual({ memoryFloorGb: DEFAULT_MEMORY_FLOOR_GB, diskFloorGb: DEFAULT_DISK_FLOOR_GB })
  })

  it('asks a tenth of a small server, so that it is not locked out', async () => {
    totalMemory = 8
    totalDisk = 60
    setFreeMemoryGb(5)
    setFreeDiskGb(30)
    expect(await readCapacityFloors()).toEqual({ memoryFloorGb: 0.8, diskFloorGb: 6 })
    expect((await previewCapacity('supabase')).ok).toBe(true)
  })

  it('allows a start with plenty of headroom', async () => {
    const r = await reserveCapacity('supabase')
    expect(r.ok).toBe(true)
    if (r.ok) r.release()
  })

  it('refuses when memory would drop below the floor, with a 503', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + ESTIMATED_START_MEMORY_GB.supabase - 0.1)
    const result = await reserveCapacity('supabase')
    expect(result).toEqual(expect.objectContaining({ ok: false, status: 503 }))
    if (!result.ok) expect(result.error).toMatch(/memory/)
  })

  it('previewCapacity agrees with reserveCapacity, but registers and writes nothing', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + ESTIMATED_START_MEMORY_GB.supabase - 0.1)
    expect(await previewCapacity('supabase')).toEqual(expect.objectContaining({ ok: false, status: 503 }))
    // Nothing was registered by the preview: a real reservation right after sees full headroom back.
    setFreeMemoryGb(50)
    expect((await reserveCapacity('supabase')).ok).toBe(true)
  })

  it('refuses when disk would drop below the floor', async () => {
    setFreeDiskGb(DEFAULT_DISK_FLOOR_GB - 1)
    const result = await reserveCapacity('supabase')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/disk/)
  })

  it('a refusal counts against nothing: it is taken back, not left pending', async () => {
    setFreeDiskGb(DEFAULT_DISK_FLOOR_GB - 1)
    expect((await reserveCapacity('supabase')).ok).toBe(false)
    setFreeDiskGb(500)
    expect((await reserveCapacity('supabase')).ok).toBe(true)
  })

  it('registers its estimate before any await, so two starts racing at once on a nearly full server are not both admitted', async () => {
    // Room for exactly one more start's worth above the floor, not two.
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + ESTIMATED_START_MEMORY_GB.supabase + 0.1)
    const [first, second] = await Promise.all([reserveCapacity('supabase'), reserveCapacity('supabase')])
    const outcomes = [first, second]
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
    expect(outcomes.filter((r) => !r.ok)).toHaveLength(1)
  })

  it('counts a start already in progress, refusing a second one that would push memory under the floor', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + ESTIMATED_START_MEMORY_GB.supabase + 0.1)
    const first = await reserveCapacity('supabase')
    expect(first.ok).toBe(true)
    const second = await reserveCapacity('supabase')
    expect(second.ok).toBe(false)
    if (first.ok) first.release()
  })

  it('gives the counted memory back at once on a failed start', async () => {
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + ESTIMATED_START_MEMORY_GB.supabase + 0.1)
    await expect(withCapacityReservation('supabase', async () => { throw new Error('start failed') })).rejects.toThrow('start failed')
    expect((await reserveCapacity('supabase')).ok).toBe(true)
  })

  it('holds the reservation through a short grace period after a successful start', async () => {
    vi.useFakeTimers()
    setFreeMemoryGb(DEFAULT_MEMORY_FLOOR_GB + ESTIMATED_START_MEMORY_GB.supabase + 0.1)
    await withCapacityReservation('supabase', async () => 'landed')
    // Still held: a second start right after does not yet see the memory as free again.
    expect((await reserveCapacity('supabase')).ok).toBe(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect((await reserveCapacity('supabase')).ok).toBe(true)
    vi.useRealTimers()
  })
})
