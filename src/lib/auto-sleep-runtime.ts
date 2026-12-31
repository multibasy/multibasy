/**
 * The live half of auto-sleep (specs/018): reads real activity per engine, decides, and acts.
 *
 * The decision logic is in auto-sleep.ts and knows nothing about Prisma, Docker or mail; this file
 * is the only part that touches them, same split as idle-reaper/idle-reaper-runtime. Only a
 * self-registered account's project is ever a candidate (`User.projectLimit` not null) - the
 * owner's own projects and an invited account's are never touched, same scope as the account
 * limit itself (account-capacity.ts).
 *
 * "Used" per specs/018 is checked from two sources, never from the database's own activity:
 *   - PocketBase: the proxy's own idle tracking (docker.readProxyStatusChecked/status.json), already the
 *     source of truth for wake-on-request's own ranking - reused here rather than duplicated. A
 *     project with "sleep when idle" turned off (idleMinutes === 0, the owner's own "keep this
 *     awake") is exempt, the same way a project with cron is - including a PocketBase hook with
 *     its own cron that never shows up here at all.
 *   - Supabase: the service logs Auth and Storage already write, read the same way the project
 *     page's own chart does (readProjectRequestActivity) - REST, Realtime and Functions are not
 *     counted by that reader at all, so this is never treated as a complete reading (see
 *     syncSupabaseActivity's own doc comment): no Supabase project is eligible for auto-sleep
 *     until the shared gateway's own per-project counters are wired in here instead.
 *   - Either engine: a person working in the panel or Studio, or the project becoming active
 *     through guardedStart (a Resume or a wake-on-request start, same one place for both engines
 *     - start-guard.ts), writes `Project.lastActiveAt` directly, immediately, not just on the
 *     next sync pass - so a project woken for a real visitor is never slept again minutes later.
 * A project with its own cron jobs or a schedule is never a candidate however long since it was
 * used - see auto-sleep.ts's own doc comment for why. Anything this pass could not fully read -
 * a log, the compose file, the proxy status, or the very first reading for a project - leaves it
 * `activityUnknown`, and auto-sleep.ts never sleeps one of those: when in doubt, don't.
 *
 * Started once from src/instrumentation.ts, same as the idle reaper and backup scheduler: the
 * thing being managed is this panel's own database rows and this host's own containers, so a
 * panel that is not running has nothing to check and nothing to put to sleep.
 *
 * Configuration (all optional):
 *   AUTO_SLEEP_DISABLED=1              turn it off entirely
 *   AUTO_SLEEP_INTERVAL_MINUTES=30      how often to look
 */
import type { Project } from '@prisma/client'
import { prisma } from '@/lib/db'
import { decideAutoSleep, type ProjectActivity } from '@/lib/auto-sleep'
import { readAutoSleepDays } from '@/lib/account-capacity'
import { putProjectToSleep } from '@/lib/auto-sleep-action'
import { recordAudit } from '@/lib/access'
import { sendAutoSleepMail } from '@/lib/panel-mail'
import { hasCronDatabase } from '@/lib/cron-database'
import { getProjectsBasePath } from '@/lib/paths'
import { containerState, readProxyStatusChecked, stopContainer } from '@/lib/engines/pocketbase/docker'
import { containerName } from '@/lib/engines/pocketbase/names'
import { readProjectRequestActivity } from '@/lib/project-requests'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * A project can land `asleep` with its container still running: the ownership-transfer route
 * tries its own stop once, best-effort, and moves on if it fails (a container briefly unreachable
 * must not be the reason the transfer itself fails). Caught here on every pass, not only the one
 * the transfer happened on, so it is corrected as soon as the container is reachable again - any
 * owner, not only a self-registered one, since "asleep means stopped" has to hold regardless of
 * how a project got there.
 */
async function stopStrandedAsleepContainers(): Promise<void> {
  const stranded = await prisma.project.findMany({
    where: { status: 'asleep', engine: 'pocketbase' },
    select: { id: true, slug: true },
  })
  for (const project of stranded) {
    try {
      const state = await containerState(project.slug)
      if (!state?.running) continue
      // A legitimate wake (decideWake) can land between the query above and here - re-read right
      // before acting, so this never stops a project a real visitor just woke for.
      const fresh = await prisma.project.findUnique({ where: { id: project.id }, select: { status: true } })
      if (fresh?.status === 'asleep') await stopContainer(project.slug)
    } catch (error) {
      console.warn(`[auto-sleep] could not reconcile asleep-but-running ${project.slug}:`, error)
    }
  }
}

// A project with its own schedule is never put to sleep: PocketBase has no scheduled-jobs feature
// of its own, so "sleep when idle" turned off (idleMinutes === 0, the owner's own "keep awake") is
// the only signal there is for it - including a PocketBase hook with its own cron, invisible to
// this panel, which is exactly why that switch exists. Supabase's compose file is checked instead.
async function hasScheduleOrCron(project: { slug: string; engine: string; idleMinutes: number | null }): Promise<boolean> {
  if (project.engine === 'pocketbase') return project.idleMinutes === 0
  // Lets a read failure throw rather than swallow it to `false`: an unreadable compose file is
  // not "has no schedule," it is unknown - every caller below treats a throw here as "do not
  // sleep this one," never as "no schedule found."
  const compose = await fs.readFile(path.join(getProjectsBasePath(), project.slug, 'docker', 'docker-compose.yml'), 'utf8')
  return hasCronDatabase(compose)
}

type Candidate = {
  id: string
  slug: string
  name: string
  engine: string
  organizationId: string | null
  lastActiveAt: Date | null
  idleMinutes: number | null
  owner: { id: string; email: string; projectLimit: number | null }
  /** Set true the moment any source for this pass could not be fully trusted - see auto-sleep.ts. */
  activityUnknown: boolean
}

async function listCandidates(): Promise<Candidate[]> {
  const rows = await prisma.project.findMany({
    where: { status: 'active', owner: { projectLimit: { not: null } } },
    select: {
      id: true, slug: true, name: true, engine: true, organizationId: true, lastActiveAt: true, idleMinutes: true,
      owner: { select: { id: true, email: true, projectLimit: true } },
    },
  })
  return rows.map((row) => ({ ...row, activityUnknown: false }))
}

/**
 * The first time this feature ever reads a project with nothing recorded yet: the moment it is
 * first seen, never `createdAt` (specs/018, point 2) - a project made long before auto-sleep
 * shipped, or before anything watched it, must not look idle since creation. Marked unknown for
 * this one pass only; the next pass has a real baseline to measure from.
 */
async function seedFirstReading(candidate: Candidate, now: Date): Promise<void> {
  if (candidate.lastActiveAt !== null) return
  await prisma.project.update({ where: { id: candidate.id }, data: { lastActiveAt: now } })
  candidate.lastActiveAt = now
  candidate.activityUnknown = true
}

/**
 * Fold the proxy's own tracking into the DB column for every PocketBase candidate, one read.
 *
 * Uses readProxyStatusChecked, not readProxyStatus - the real reader never throws, it returns
 * `{}` on a missing or unreadable file (and report() only rewrites status.json when something
 * changes, so an untouched file can look identical whether the proxy is fine or has stopped
 * writing). readProxyStatus's own `{}` would make every candidate look like "no entry," which
 * seedFirstReading below only protects the first time a project is ever seen - every later pass
 * would read it as "still nothing to report" and eventually sleep a project that is actually in
 * use. readProxyStatusChecked's `null` catches all three cases (missing, unreadable, stale) apart
 * from a genuinely fresh, empty reading.
 */
async function syncPocketbaseActivity(candidates: Candidate[], now: Date): Promise<void> {
  const pbCandidates = candidates.filter((c) => c.engine === 'pocketbase')
  if (pbCandidates.length === 0) return
  const checked = await readProxyStatusChecked()
  if (!checked) {
    console.warn('[auto-sleep] the PocketBase proxy status is missing, unreadable or stale - nothing counted as used this pass')
    for (const candidate of pbCandidates) {
      candidate.activityUnknown = true
      await seedFirstReading(candidate, now)
    }
    return
  }
  const status = checked.entries
  for (const candidate of pbCandidates) {
    const entry = status[containerName(candidate.slug)]
    if (!entry) {
      // No entry at all: not evidence of idleness, only that this pass saw nothing to refresh -
      // seed a first reading if there has never been one, otherwise keep relying on the old one.
      await seedFirstReading(candidate, now)
      continue
    }
    const seenAt = new Date(entry.lastActiveAt)
    if (Number.isNaN(seenAt.getTime())) {
      candidate.activityUnknown = true
      await seedFirstReading(candidate, now)
      continue
    }
    if (candidate.lastActiveAt && candidate.lastActiveAt >= seenAt) continue
    await prisma.project.update({ where: { id: candidate.id }, data: { lastActiveAt: seenAt } })
    candidate.lastActiveAt = seenAt
  }
}

/**
 * Fold Auth/Storage's own request logs into the DB column for every Supabase candidate.
 *
 * readProjectRequestActivity's own header says REST, Realtime and Functions are not counted at
 * all - "any request that reached the gateway" (specs/018) needs the shared gateway's own
 * per-project counters instead, not yet wired in here. Until then this still refreshes
 * `lastActiveAt` on whatever Auth/Storage activity it does see (so that column is never further
 * behind than it has to be once the gateway-wide count lands), but every Supabase candidate is
 * marked `activityUnknown` regardless - this reading can never be a complete "nothing reached it,"
 * only ever "this much reached Auth or Storage" - so point 2's rule leaves no Supabase project
 * eligible for auto-sleep yet.
 */
async function syncSupabaseActivity(candidates: Candidate[], now: Date, windowMinutes: number): Promise<void> {
  for (const candidate of candidates.filter((c) => c.engine === 'supabase')) {
    candidate.activityUnknown = true
    try {
      const activity = await readProjectRequestActivity(candidate.slug, now, windowMinutes)
      if (activity.totalRequests === 0) {
        await seedFirstReading(candidate, now)
        continue
      }
      const seenAt = activity.coveredTo ? new Date(activity.coveredTo) : now
      if (candidate.lastActiveAt && candidate.lastActiveAt >= seenAt) continue
      await prisma.project.update({ where: { id: candidate.id }, data: { lastActiveAt: seenAt } })
      candidate.lastActiveAt = seenAt
    } catch (error) {
      // A project whose logs could not be read this pass is not thereby "idle" - it is simply
      // unmeasured this time, and the next pass tries again.
      console.warn(`[auto-sleep] could not read request activity for ${candidate.slug}:`, error)
      await seedFirstReading(candidate, now)
    }
  }
}

const AUTO_SLEEP_ACTION = 'project.auto_sleep'

/**
 * specs/018, point 6: re-checked inside putProjectToSleep's own lock, right before the real stop
 * - last use, schedule/cron, and the owner's own limit can all have changed since the snapshot
 * this pass decided from, because deciding and acting on many projects can take minutes.
 */
async function stillSafeToSleep(project: Project, idleDays: number): Promise<boolean> {
  const owner = await prisma.user.findUnique({ where: { id: project.ownerId }, select: { projectLimit: true } })
  if (owner?.projectLimit === null || owner?.projectLimit === undefined) return false
  try {
    if (await hasScheduleOrCron(project)) return false
  } catch {
    return false // unreadable: unknown, not "no schedule" - never safe to sleep on this reading
  }
  if (project.lastActiveAt === null) return false
  if (Date.now() - project.lastActiveAt.getTime() < idleDays * 24 * 60 * 60 * 1000) return false
  if (project.engine === 'pocketbase') {
    // Never a reason to stop a running container: lastActiveAt can lag the proxy's own, real
    // tracking by up to one tick (status.json's write, not synchronous with a request closing),
    // so a project can still look idle here while a request is genuinely in flight right now, or
    // simply has not been quiet long enough yet for the proxy's own, much shorter idle reap to
    // have stopped it. RESTING - confirmed running: false by a direct Docker query, immune to the
    // proxy's or the panel's own restart - already means the proxy saw zero in-flight requests
    // and stopped it on its own; putProjectToSleep only ever reclassifies a container already
    // down, never stops one itself. Unknown (containerState returns null: container gone, or a
    // Docker error) is never treated as resting either - a project with "sleep when idle" off
    // never reaches this check at all, since such a container is never reaped and so never rests.
    const state = await containerState(project.slug)
    if (!state || state.running) return false
  }
  return true
}

export async function runOnce(options: { now?: Date; windowMinutes?: number; baseUrl?: string } = {}): Promise<void> {
  const now = options.now ?? new Date()
  const windowMinutes = options.windowMinutes ?? 180
  const idleDays = await readAutoSleepDays()

  await stopStrandedAsleepContainers()

  const candidates = await listCandidates()
  if (candidates.length === 0) return

  await syncPocketbaseActivity(candidates, now)
  await syncSupabaseActivity(candidates, now, windowMinutes)

  const activities: ProjectActivity[] = await Promise.all(
    candidates.map(async (c) => {
      let schedule = false
      let unknown = c.activityUnknown
      try {
        schedule = await hasScheduleOrCron(c)
      } catch (error) {
        console.warn(`[auto-sleep] could not tell whether ${c.slug} has its own schedule or cron - treated as unknown this pass:`, error)
        unknown = true
      }
      return { id: c.id, slug: c.slug, lastActiveAt: c.lastActiveAt, hasScheduleOrCron: schedule, activityUnknown: unknown }
    })
  )

  const toSleep = decideAutoSleep(activities, { now: now.getTime(), idleDays })
  const bySlug = new Map(candidates.map((c) => [c.slug, c]))

  for (const activity of toSleep) {
    const candidate = bySlug.get(activity.slug)
    if (!candidate) continue
    try {
      const didSleep = await putProjectToSleep(candidate.id, (project) => stillSafeToSleep(project, idleDays))
      if (!didSleep) continue

      await recordAudit({
        action: AUTO_SLEEP_ACTION,
        organizationId: candidate.organizationId,
        targetType: 'project',
        targetId: candidate.id,
        metadata: { idleDays },
      })

      // Same address every other panel mail links back to (registration.ts's tellOwnerAboutWaiting):
      // AUTH_URL/NEXTAUTH_URL, not a PANEL_BASE_URL that nothing else in this panel ever sets.
      const base = options.baseUrl ?? (process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? '').replace(/\/+$/, '')
      await sendAutoSleepMail({
        to: candidate.owner.email,
        projectName: candidate.name,
        engine: candidate.engine === 'pocketbase' ? 'pocketbase' : 'supabase',
        idleDays,
        projectUrl: `${base}/project/${candidate.id}`,
      }).catch((error) => console.warn(`[auto-sleep] could not mail ${candidate.owner.email}:`, error))

      console.log(`[auto-sleep] ${candidate.slug}: asleep after ${idleDays} unused day(s)`)
    } catch (error) {
      // One project failing must not stop the pass, same reasoning as idle-reaper's reapOnce.
      console.error(`[auto-sleep] ${candidate.slug}: failed -`, error)
    }
  }
}

let started = false

export function startOnce(): (() => void) | null {
  if (process.env.AUTO_SLEEP_DISABLED === '1') {
    console.log('[auto-sleep] disabled by AUTO_SLEEP_DISABLED')
    return null
  }
  if (started) return null
  started = true

  const intervalMs = Math.max(1, Number(process.env.AUTO_SLEEP_INTERVAL_MINUTES) || 30) * 60 * 1000
  const timer = setInterval(() => {
    void runOnce().catch((error) => console.error('[auto-sleep] pass failed:', error))
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()

  return () => clearInterval(timer)
}
