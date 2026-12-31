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
 *   - PocketBase: the proxy's own idle tracking (docker.readProxyStatus/status.json), already the
 *     source of truth for wake-on-request's own ranking - reused here rather than duplicated.
 *   - Supabase: the service logs Auth and Storage already write, already read by
 *     readProjectRequestActivity for the project page's own chart.
 *   - Either engine: a person working in the panel or Studio writes `Project.lastActiveAt`
 *     directly (project-activity.ts), immediately, not just on the next sync pass.
 * A project with its own cron jobs or a schedule (readScheduler) is never a candidate, however
 * long since it was looked at - see auto-sleep.ts's own doc comment for why.
 *
 * Started once from src/instrumentation.ts, same as the idle reaper and backup scheduler: the
 * thing being managed is this panel's own database rows and this host's own containers, so a
 * panel that is not running has nothing to check and nothing to put to sleep.
 *
 * Configuration (all optional):
 *   AUTO_SLEEP_DISABLED=1              turn it off entirely
 *   AUTO_SLEEP_INTERVAL_MINUTES=30      how often to look
 */
import { prisma } from '@/lib/db'
import { decideAutoSleep, type ProjectActivity } from '@/lib/auto-sleep'
import { readAutoSleepDays } from '@/lib/account-capacity'
import { putProjectToSleep } from '@/lib/auto-sleep-action'
import { recordAudit } from '@/lib/access'
import { sendAutoSleepMail } from '@/lib/panel-mail'
import { hasCronDatabase } from '@/lib/cron-database'
import { getProjectsBasePath } from '@/lib/paths'
import { containerState, readProxyStatus, stopContainer } from '@/lib/engines/pocketbase/docker'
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
    select: { slug: true },
  })
  for (const project of stranded) {
    try {
      const state = await containerState(project.slug)
      if (state?.running) await stopContainer(project.slug)
    } catch (error) {
      console.warn(`[auto-sleep] could not reconcile asleep-but-running ${project.slug}:`, error)
    }
  }
}

// A project with its own schedule has no per-project equivalent on PocketBase yet (no scheduled-
// jobs feature wired into this panel for it), so only Supabase's compose file is ever checked.
async function hasScheduleOrCron(project: { slug: string; engine: string }): Promise<boolean> {
  if (project.engine !== 'supabase') return false
  try {
    const compose = await fs.readFile(path.join(getProjectsBasePath(), project.slug, 'docker', 'docker-compose.yml'), 'utf8')
    return hasCronDatabase(compose)
  } catch {
    // Compose file missing or unreadable: never the reason a project is wrongly treated as exempt.
    return false
  }
}

type Candidate = {
  id: string
  slug: string
  name: string
  engine: string
  organizationId: string | null
  lastActiveAt: Date | null
  createdAt: Date
  owner: { id: string; email: string }
}

async function listCandidates(): Promise<Candidate[]> {
  return prisma.project.findMany({
    where: { status: 'active', owner: { projectLimit: { not: null } } },
    select: {
      id: true, slug: true, name: true, engine: true, organizationId: true, lastActiveAt: true, createdAt: true,
      owner: { select: { id: true, email: true } },
    },
  })
}

/** Fold the proxy's own tracking into the DB column for every PocketBase candidate, one read. */
async function syncPocketbaseActivity(candidates: Candidate[]): Promise<void> {
  const pbCandidates = candidates.filter((c) => c.engine === 'pocketbase')
  if (pbCandidates.length === 0) return
  const status = await readProxyStatus()
  for (const candidate of pbCandidates) {
    const entry = status[containerName(candidate.slug)]
    if (!entry) continue
    const seenAt = new Date(entry.lastActiveAt)
    if (Number.isNaN(seenAt.getTime())) continue
    if (candidate.lastActiveAt && candidate.lastActiveAt >= seenAt) continue
    await prisma.project.update({ where: { id: candidate.id }, data: { lastActiveAt: seenAt } })
    candidate.lastActiveAt = seenAt
  }
}

/** Fold Auth/Storage's own request logs into the DB column for every Supabase candidate. */
async function syncSupabaseActivity(candidates: Candidate[], now: Date, windowMinutes: number): Promise<void> {
  for (const candidate of candidates.filter((c) => c.engine === 'supabase')) {
    try {
      const activity = await readProjectRequestActivity(candidate.slug, now, windowMinutes)
      if (activity.totalRequests === 0) continue
      const seenAt = activity.coveredTo ? new Date(activity.coveredTo) : now
      if (candidate.lastActiveAt && candidate.lastActiveAt >= seenAt) continue
      await prisma.project.update({ where: { id: candidate.id }, data: { lastActiveAt: seenAt } })
      candidate.lastActiveAt = seenAt
    } catch (error) {
      // A project whose logs could not be read this pass is not thereby "idle" - it is simply
      // unmeasured this time, and the next pass tries again.
      console.warn(`[auto-sleep] could not read request activity for ${candidate.slug}:`, error)
    }
  }
}

const AUTO_SLEEP_ACTION = 'project.auto_sleep'

export async function runOnce(options: { now?: Date; windowMinutes?: number; baseUrl?: string } = {}): Promise<void> {
  const now = options.now ?? new Date()
  const windowMinutes = options.windowMinutes ?? 180
  const idleDays = await readAutoSleepDays()

  await stopStrandedAsleepContainers()

  const candidates = await listCandidates()
  if (candidates.length === 0) return

  await syncPocketbaseActivity(candidates)
  await syncSupabaseActivity(candidates, now, windowMinutes)

  const activities: ProjectActivity[] = await Promise.all(
    candidates.map(async (c) => ({
      id: c.id,
      slug: c.slug,
      lastActiveAt: c.lastActiveAt,
      createdAt: c.createdAt,
      hasScheduleOrCron: await hasScheduleOrCron(c),
    }))
  )

  const toSleep = decideAutoSleep(activities, { now: now.getTime(), idleDays })
  const bySlug = new Map(candidates.map((c) => [c.slug, c]))

  for (const activity of toSleep) {
    const candidate = bySlug.get(activity.slug)
    if (!candidate) continue
    try {
      const didSleep = await putProjectToSleep(candidate.id)
      if (!didSleep) continue

      await recordAudit({
        action: AUTO_SLEEP_ACTION,
        organizationId: candidate.organizationId,
        targetType: 'project',
        targetId: candidate.id,
        metadata: { idleDays },
      })

      const base = options.baseUrl ?? process.env.PANEL_BASE_URL ?? ''
      await sendAutoSleepMail({
        to: candidate.owner.email,
        projectName: candidate.name,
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
