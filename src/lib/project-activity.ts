/**
 * Records a project's own `Project.lastActiveAt` (specs/018's auto-sleep): the one persisted
 * "was this used" signal that survives a panel restart, unlike idle-reaper's in-memory tracker,
 * because N days is long enough that losing it on every redeploy would make auto-sleep useless.
 *
 * Called from wherever a human visibly works on a project (the panel's own project page, and the
 * Studio gateway) - a request's own gateway traffic is recorded separately, per engine, by
 * auto-sleep-runtime.ts, since that already has its own per-engine source of truth and does not
 * need a write on every single request.
 */
import { prisma } from '@/lib/db'

// Studio alone can proxy many requests a minute while someone has it open; auto-sleep only ever
// cares about day-granularity, so a write this often is pure churn. Losing this map on a restart
// just means one extra write right after - the same tolerance idle-reaper's own tracker takes.
const WRITE_THROTTLE_MS = 5 * 60 * 1000
const lastWritten = new Map<string, number>()

export async function recordProjectActivity(projectId: string, now = Date.now()): Promise<void> {
  const last = lastWritten.get(projectId)
  if (last !== undefined && now - last < WRITE_THROTTLE_MS) return
  lastWritten.set(projectId, now)
  try {
    await prisma.project.update({ where: { id: projectId }, data: { lastActiveAt: new Date(now) } })
  } catch {
    // Best effort: a missed timestamp only delays when auto-sleep next considers this project,
    // it never wakes or stops anything by itself.
  }
}
