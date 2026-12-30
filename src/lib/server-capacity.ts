import { readFile, statfs } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

import { prisma } from './db'
import { getProjectsBasePath } from './paths'

/**
 * The full-server guard (specs/018): before a create or a wake, is there still enough memory and
 * disk? A start already in progress is counted as if it had landed, because the container is
 * already claiming memory before `docker ps` or `/proc/meminfo` would show it settled.
 */

export const DEFAULT_MEMORY_FLOOR_GB = 6
export const DEFAULT_DISK_FLOOR_GB = 100

const MEMORY_FLOOR_KEY = 'serverMemoryFloorGb'
const DISK_FLOOR_KEY = 'serverDiskFloorGb'

// A conservative per-start estimate, used only until the container's own memory use is visible
// in /proc/meminfo. Generous on purpose: undercounting a guard meant to protect the whole host is
// the wrong direction to be wrong in.
export const ESTIMATED_START_MEMORY_GB = 0.5

export interface CapacityFloors {
  memoryFloorGb: number
  diskFloorGb: number
}

export async function readCapacityFloors(): Promise<CapacityFloors> {
  const rows = await prisma.panelSettings.findMany({ where: { key: { in: [MEMORY_FLOOR_KEY, DISK_FLOOR_KEY] } } })
  const value = (key: string) => rows.find((row) => row.key === key)?.value
  const int = (raw: string | undefined, fallback: number) => {
    const n = Number(raw)
    return raw !== undefined && Number.isFinite(n) && n >= 0 ? n : fallback
  }
  return {
    memoryFloorGb: int(value(MEMORY_FLOOR_KEY), DEFAULT_MEMORY_FLOOR_GB),
    diskFloorGb: int(value(DISK_FLOOR_KEY), DEFAULT_DISK_FLOOR_GB),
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

// In-process: starts that have been admitted by the guard but have not finished landing (or
// failing) yet. One panel process, as with the existing project lock.
const shared = globalThis as unknown as { smbtPendingStarts?: Map<string, number> }
const pendingStarts = (shared.smbtPendingStarts ??= new Map())

function pendingMemoryGb(): number {
  let total = 0
  for (const gb of pendingStarts.values()) total += gb
  return total
}

export async function freeMemoryGb(): Promise<number> {
  const meminfo = await readFile('/proc/meminfo', 'utf8')
  const match = meminfo.match(/^MemAvailable:\s+(\d+) kB/m)
  if (!match) throw new Error('Could not read MemAvailable from /proc/meminfo')
  return (Number(match[1]) * 1024) / 2 ** 30
}

export async function freeDiskGb(path: string = getProjectsBasePath()): Promise<number> {
  const stats = await statfs(path)
  return (stats.bavail * stats.bsize) / 2 ** 30
}

export type CapacityResult = { ok: true } | { ok: false; error: string }

export async function checkServerCapacity(estimatedMemoryGb = ESTIMATED_START_MEMORY_GB): Promise<CapacityResult> {
  const { memoryFloorGb, diskFloorGb } = await readCapacityFloors()
  const [freeMem, freeDisk] = await Promise.all([freeMemoryGb(), freeDiskGb()])

  if (freeMem - pendingMemoryGb() - estimatedMemoryGb < memoryFloorGb) {
    return { ok: false, error: 'Not enough memory is free on this server right now. Try again shortly, or ask the panel owner to free some up.' }
  }
  if (freeDisk < diskFloorGb) {
    return { ok: false, error: 'Not enough disk space is free on this server right now. Try again shortly, or ask the panel owner to free some up.' }
  }
  return { ok: true }
}

/**
 * Runs `work` with its estimated memory counted as "pending" for the full-server guard, for
 * every other create or wake that lands while this one is still starting. Always cleared,
 * success or failure, so a failed start gives its counted memory straight back.
 */
export function withCapacityReservation<T>(work: () => Promise<T>, estimatedMemoryGb = ESTIMATED_START_MEMORY_GB): Promise<T> {
  const token = randomUUID()
  pendingStarts.set(token, estimatedMemoryGb)
  return work().finally(() => pendingStarts.delete(token))
}
