import { readFile, statfs } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

import { prisma } from './db'
import { getProjectsBasePath } from './paths'
import type { EngineId } from './engines/types'

/**
 * The full-server guard (specs/018): before a create or a wake, is there still enough memory and
 * disk? A start already in progress is counted as if it had landed, because the container is
 * already claiming memory before `/proc/meminfo` would show it settled.
 */

// With nothing stored: a tenth of the server, and never more than these.
export const DEFAULT_MEMORY_FLOOR_GB = 6
export const DEFAULT_DISK_FLOOR_GB = 100
const DEFAULT_SHARE = 0.1
export const MAX_FLOOR_GB = 100_000

const MEMORY_FLOOR_KEY = 'serverMemoryFloorGb'
const DISK_FLOOR_KEY = 'serverDiskFloorGb'

// The container's own hard cap (docker.ts's LIMITS, built from this): a PocketBase project
// measured mid-request in the VM walk used about 8 MiB of it, so the cap itself - not that small a
// number - is the honest, generous upper bound for a guard meant to protect the whole host.
export const POCKETBASE_CONTAINER_MEMORY_MB = 256

// A conservative per-start estimate, used only until the container's own memory use is visible in
// /proc/meminfo. Generous on purpose: undercounting a guard meant to protect the whole host is the
// wrong direction to be wrong in. Supabase's figure (1.2 GiB) is measured on a live idle project;
// PocketBase's is its own container's hard memory cap, never exceeded regardless of what is
// actually measured running inside it.
export const ESTIMATED_START_MEMORY_GB: Record<EngineId, number> = {
  supabase: 1.2,
  pocketbase: POCKETBASE_CONTAINER_MEMORY_MB / 1024,
}

// How long after a start lands to keep counting its memory, before /proc/meminfo is trusted to
// reflect it on its own.
export const STARTUP_GRACE_MS = 20_000

export interface CapacityFloors {
  memoryFloorGb: number
  diskFloorGb: number
}

export async function defaultCapacityFloors(): Promise<CapacityFloors> {
  const [memory, disk] = await Promise.all([totalMemoryGb(), totalDiskGb()])
  const share = (total: number, most: number) => Math.min(most, Math.floor(total * DEFAULT_SHARE * 10) / 10)
  return { memoryFloorGb: share(memory, DEFAULT_MEMORY_FLOOR_GB), diskFloorGb: share(disk, DEFAULT_DISK_FLOOR_GB) }
}

export async function readCapacityFloors(): Promise<CapacityFloors> {
  const rows = await prisma.panelSettings.findMany({ where: { key: { in: [MEMORY_FLOOR_KEY, DISK_FLOOR_KEY] } } })
  const value = (key: string) => rows.find((row) => row.key === key)?.value
  const int = (raw: string | undefined, fallback: number) => {
    const n = Number(raw)
    return raw !== undefined && Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const fallback = await defaultCapacityFloors()
  return {
    memoryFloorGb: int(value(MEMORY_FLOOR_KEY), fallback.memoryFloorGb),
    diskFloorGb: int(value(DISK_FLOOR_KEY), fallback.diskFloorGb),
  }
}

export async function writeCapacityFloors(next: CapacityFloors): Promise<void> {
  for (const [key, value] of [
    [MEMORY_FLOOR_KEY, String(next.memoryFloorGb)],
    [DISK_FLOOR_KEY, String(next.diskFloorGb)],
  ]) {
    await prisma.panelSettings.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
}

// In-process: starts that have been admitted but have not finished landing (plus their grace
// period) or failing yet. One panel process, as with the existing project lock.
const shared = globalThis as unknown as { smbtPendingStarts?: Map<string, number> }
const pendingStarts = (shared.smbtPendingStarts ??= new Map())

/** Test-only: clears every in-flight reservation between tests. Not used by product code. */
export function __clearPendingStartsForTests(): void {
  pendingStarts.clear()
}

function pendingMemoryGb(): number {
  let total = 0
  for (const gb of pendingStarts.values()) total += gb
  return total
}

/** Test-only: reads the same total, to tell apart a leftover reservation from a genuinely full server. Not used by product code. */
export const __pendingMemoryGbForTests = pendingMemoryGb

async function memoryGb(field: 'MemAvailable' | 'MemTotal'): Promise<number> {
  const meminfo = await readFile('/proc/meminfo', 'utf8')
  const match = meminfo.match(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm'))
  if (!match) throw new Error(`Could not read ${field} from /proc/meminfo`)
  return (Number(match[1]) * 1024) / 2 ** 30
}

export const freeMemoryGb = (): Promise<number> => memoryGb('MemAvailable')
export const totalMemoryGb = (): Promise<number> => memoryGb('MemTotal')

async function diskGb(field: 'bavail' | 'blocks', path: string): Promise<number> {
  // A new installation has no projects folder yet; the disk it will be on is its parent's.
  const stats = await statfs(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error
    return null
  })
  if (!stats) return diskGb(field, dirname(path))
  return (stats[field] * stats.bsize) / 2 ** 30
}

export const freeDiskGb = (path: string = getProjectsBasePath()): Promise<number> => diskGb('bavail', path)
export const totalDiskGb = (path: string = getProjectsBasePath()): Promise<number> => diskGb('blocks', path)

export type CapacityReservation = { ok: true; release: () => void } | { ok: false; error: string; status: 503 }
export type CapacityPreview = { ok: true } | { ok: false; error: string; status: 503 }

/**
 * Read-only: would the guard refuse this engine a start right now? No registration, so it is
 * advisory only (a real `reserveCapacity` right after can still race against another start) — for
 * checking before a row is even created, so a full server does not leave a dead project behind;
 * the real, authoritative check at the actual start is `reserveCapacity`/`withCapacityReservation`.
 */
export async function previewCapacity(engineId: EngineId): Promise<CapacityPreview> {
  const { memoryFloorGb, diskFloorGb } = await readCapacityFloors()
  const estimate = ESTIMATED_START_MEMORY_GB[engineId] ?? Math.max(...Object.values(ESTIMATED_START_MEMORY_GB))
  const [freeMem, freeDisk] = await Promise.all([freeMemoryGb(), freeDiskGb()])
  if (freeMem - pendingMemoryGb() - estimate < memoryFloorGb) {
    return { ok: false, status: 503, error: 'Not enough memory is free on this server right now. Try again shortly, or ask the panel owner to free some up.' }
  }
  if (freeDisk < diskFloorGb) {
    return { ok: false, status: 503, error: 'Not enough disk space is free on this server right now. Try again shortly, or ask the panel owner to free some up.' }
  }
  return { ok: true }
}

/**
 * Registers the estimate for this start *before* any `await`, so a second call racing right
 * behind it sees ours already counted (and we see its, once we both reach the read below) —
 * nothing is read-then-written across an await with nothing in between. Reads the floors and the
 * live free memory/disk after that, and un-registers on a refusal, so a refused start counts
 * against nothing.
 */
export async function reserveCapacity(engineId: EngineId): Promise<CapacityReservation> {
  const estimate = ESTIMATED_START_MEMORY_GB[engineId] ?? Math.max(...Object.values(ESTIMATED_START_MEMORY_GB))
  const token = randomUUID()
  pendingStarts.set(token, estimate) // synchronous: no await before this line runs
  const release = () => pendingStarts.delete(token)

  try {
    const { memoryFloorGb, diskFloorGb } = await readCapacityFloors()
    const [freeMem, freeDisk] = await Promise.all([freeMemoryGb(), freeDiskGb()])

    if (freeMem - pendingMemoryGb() < memoryFloorGb) {
      release()
      return { ok: false, status: 503, error: 'Not enough memory is free on this server right now. Try again shortly, or ask the panel owner to free some up.' }
    }
    if (freeDisk < diskFloorGb) {
      release()
      return { ok: false, status: 503, error: 'Not enough disk space is free on this server right now. Try again shortly, or ask the panel owner to free some up.' }
    }
    return { ok: true, release }
  } catch (error) {
    release()
    throw error
  }
}

/**
 * Runs `work` with its estimated memory counted as pending for every other start that lands
 * while this one is in flight. On success the reservation outlives `work` by `STARTUP_GRACE_MS`,
 * since a just-landed container keeps using memory /proc/meminfo has not caught up to yet; on
 * failure it is released at once, since nothing is left running to count.
 */
export async function withCapacityReservation<T>(engineId: EngineId, work: () => Promise<T>): Promise<T> {
  const reservation = await reserveCapacity(engineId)
  if (!reservation.ok) throw new Error(reservation.error)
  try {
    const result = await work()
    setTimeout(reservation.release, STARTUP_GRACE_MS).unref?.()
    return result
  } catch (error) {
    reservation.release()
    throw error
  }
}
