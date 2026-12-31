/**
 * The one case where the proxy's wake-on-request ever asks the panel anything (specs/018:
 * ACTIVE/RESTING/ASLEEP). A RESTING project wakes entirely on its own, panel up or down, because
 * it already holds its account slot. An ASLEEP one gave that slot back, so only the panel can
 * decide whether to give it one again.
 */
import { prisma } from '@/lib/db'
import { previewActiveSlot } from '@/lib/account-capacity'
import { withProjectLock } from '@/lib/project-lock'
import { recordAudit } from '@/lib/access'
import * as docker from './docker'
import { syncRoutes, pocketbaseEngine } from './index'
import { containerName } from './names'
import type { EngineProject } from '../types'

// One line per project per day, not per request: the owner is told that a wake failed, not
// spammed about every request a visitor made while it kept failing.
const WAKE_REFUSAL_ACTION = 'pocketbase.wake_refused'
const ONE_DAY_MS = 24 * 60 * 60 * 1000

async function recordWakeRefusalOncePerDay(project: EngineProject & { organizationId: string | null }): Promise<void> {
  try {
    const recent = await prisma.auditLog.findFirst({
      where: { action: WAKE_REFUSAL_ACTION, targetId: project.id, createdAt: { gte: new Date(Date.now() - ONE_DAY_MS) } },
    })
    if (recent) return
  } catch {
    // If the audit table cannot be read, still try to write the entry below rather than give up.
  }
  await recordAudit({
    action: WAKE_REFUSAL_ACTION,
    organizationId: project.organizationId,
    targetType: 'project',
    targetId: project.id,
    metadata: { reason: 'no active slot was free and no other project could be put to sleep to make room' },
  })
}

/**
 * The owner's other PocketBase projects that are ACTIVE but currently RESTING — their container
 * stopped by the proxy's own idle reap, so putting the row to ASLEEP claims nothing back that is
 * actually in use. Never a project with `idleMinutes === 0` (by construction never RESTING, so
 * never a candidate here either — no separate cron check needed for this specific remedy). Ranked
 * by the proxy's own idle tracking; falls back to an arbitrary pick among the candidates if that
 * file cannot be read, rather than refuse the wake over it.
 */
async function idlestRestingSibling(ownerId: string, excludeProjectId: string): Promise<{ id: string; slug: string } | null> {
  const candidates = (await prisma.project.findMany({
    where: { ownerId, engine: 'pocketbase', status: 'active', id: { not: excludeProjectId } },
    select: { id: true, slug: true, idleMinutes: true },
  })).filter((row) => row.idleMinutes !== 0)
  if (!candidates.length) return null

  const resting = []
  for (const row of candidates) {
    const state = await docker.containerState(row.slug)
    if (state && !state.running) resting.push(row)
  }
  if (!resting.length) return null

  // report() in proxy.mjs keys this by the route's container name (containerName(slug)), not the
  // slug alone - the mismatch here meant every lookup missed and the pick was arbitrary.
  const status = await docker.readProxyStatus()
  const idleSince = (slug: string) => {
    const entry = status[containerName(slug)]
    return entry ? Date.parse(entry.lastActiveAt) : 0 // unknown: treat as longest idle, not shortest
  }
  return resting.reduce((oldest, row) => (idleSince(row.slug) < idleSince(oldest.slug) ? row : oldest))
}

/**
 * Called only for an ASLEEP project (the proxy refuses `paused` itself, and never asks anything
 * for RESTING). A free slot claims it directly through the engine's own `start` (which does its
 * own brief-locked claim and the real, possibly multi-second, container start unlocked — this
 * function never holds the account lock across that). No free slot: sleep the owner's longest-
 * idle RESTING sibling first, under the lock, for that write alone, then retry once. No RESTING
 * sibling at all: refuse, and tell the owner, throttled to once a day per project.
 */
export async function decideWake(slug: string): Promise<{ ok: boolean }> {
  const project = await prisma.project.findUnique({ where: { slug } })
  if (!project || project.engine !== 'pocketbase') return { ok: false }
  if (project.status === 'active') return { ok: true } // the proxy's own RESTING path handles the rest
  if (project.status !== 'asleep') return { ok: false } // paused/stopped/failed/provisioning: no attempt

  const engineProject: EngineProject = {
    id: project.id, slug: project.slug, status: project.status, engineVersion: project.engineVersion,
    idleMinutes: project.idleMinutes, domain: project.domain, organizationId: project.organizationId, ownerId: project.ownerId,
  }

  const preview = await previewActiveSlot(project.ownerId, project.id)
  if (preview.ok) {
    try {
      await pocketbaseEngine.start(engineProject)
      return { ok: true }
    } catch {
      // Either a genuine start failure, or the rare race of two previews both seeing a free slot
      // right before one claim wins it — neither is a reason to put a sibling to sleep.
      return { ok: false }
    }
  }

  const sibling = await idlestRestingSibling(project.ownerId, project.id)
  if (!sibling) {
    await recordWakeRefusalOncePerDay({ ...engineProject, organizationId: project.organizationId })
    return { ok: false }
  }
  const claimed = await withProjectLock(`account-capacity:${project.ownerId}`, () =>
    prisma.project.updateMany({ where: { id: sibling.id, status: 'active' }, data: { status: 'asleep' } }))
  // Someone else already moved this exact sibling (another decideWake call, racing) - this
  // attempt gets nothing from it; fail this one rather than chase a different sibling.
  if (claimed.count === 0) return { ok: false }
  // The sibling's container was stopped (that is what RESTING means) — only the route file needs
  // to catch up, so its own next request goes through this same panel path.
  await syncRoutes()
  // Between the RESTING check above and this write landing, the proxy's own idle-wake can still
  // start the sibling for a real visitor on its own (it needs nothing from the panel for that,
  // by design) - so what looked free a moment ago may not be. Give it straight back rather than
  // run two slots' worth of database on one slot.
  if ((await docker.containerState(sibling.slug))?.running) {
    await prisma.project.updateMany({ where: { id: sibling.id, status: 'asleep' }, data: { status: 'active' } })
    await syncRoutes()
    return { ok: false }
  }
  try {
    await pocketbaseEngine.start(engineProject)
    return { ok: true }
  } catch {
    // guardedStart (start-guard.ts) can still mark the asked-for project active despite the
    // throw, if its containers actually came up and only a later step failed - the room made for
    // it was not wasted after all, and giving the sibling's slot back too would be one too many.
    // Only if it is genuinely not running: the sibling's own Resume, or another decideWake call,
    // may also have moved it on in the meantime, so this checks `asleep` too, not just active.
    const landed = await prisma.project.findUnique({ where: { id: project.id }, select: { status: true } })
    if (landed?.status !== 'active') {
      await prisma.project.updateMany({ where: { id: sibling.id, status: 'asleep' }, data: { status: 'active' } })
      await syncRoutes()
    }
    return { ok: false }
  }
}
