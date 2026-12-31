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
 *   AUTO_SLEEP_INTERVAL_MINUTES=15      how often to look - 15, not 30: Supavisor's own global
 *                                       metrics can lose a quiet tenant's line in as little as ~30
 *                                       minutes in the worst case (metrics_cleaner.ex's own
 *                                       mark-and-sweep cycle, see diffSupavisorActivity's doc in
 *                                       supabase-activity.ts), so 30 left no safe margin at all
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
import { withProjectLock } from '@/lib/project-lock'
import { syncRoutes } from '@/lib/engines/pocketbase'
import { containerState, readProxyStatusChecked } from '@/lib/engines/pocketbase/docker'
import { containerName } from '@/lib/engines/pocketbase/names'
import { gatewayAdminRequest } from '@/lib/tenant-gateway-apply'
import { poolerEnabled, readSupavisorGlobalMetrics } from '@/lib/pooler'
import {
  diffGatewayActivity,
  diffSupavisorActivity,
  enabledGatewayServices,
  findTenantMetric,
  foreignContainers,
  GATEWAY_CLUSTERS_FILTER,
  type InspectedContainer,
  parseEnvoyStats,
  parsePrometheusMetrics,
  readGatewayReading,
  readServerUptimeSeconds,
  readSupavisorUptimeSeconds,
  SERVER_UPTIME_FILTER,
  type StoredGatewayCounters,
  type StoredSupavisorCounters,
  supavisorMetricsRecognized,
} from '@/lib/supabase-activity'
import { ENABLED_SERVICES_KEY, parseEnabledGroups } from '@/lib/service-groups'
import { run } from '@/lib/shell'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * One rule, for every owner: a PocketBase project found `asleep` with its container genuinely
 * running is in use, so it goes back to `active` - never the container stopped, since whatever
 * started it (a real visitor, through either wake path, or a stop that simply failed) had every
 * right to. The ownership-transfer route is the one case known to produce this on its own - its
 * own best-effort stop can fail and it just moves on (a container briefly unreachable must not be
 * the reason the transfer itself fails) - but the rule holds regardless of how it happened, which
 * is also why this is one function, not two with opposite readings of the same observation.
 * `putProjectToSleep`'s own wait and recheck (auto-sleep-action.ts) are a best effort too, not a
 * guarantee, for a self-registered account's own candidates specifically: a loaded host, or a
 * request still mid-start when that recheck runs, can slip past them. This pass repairs whatever
 * either source missed. Going over the owner's own active-slot limit, where one applies, is not a
 * reason to leave it asleep; the container is already up and already serving something, so this
 * only ever counts it, same as a request that wakes a resting sibling with no free slot does. One
 * audit note, no mail: this did not just happen, the pass is only now noticing that it already
 * did.
 */
async function repairAsleepButRunning(): Promise<void> {
  const stuck = await prisma.project.findMany({
    where: { status: 'asleep', engine: 'pocketbase' },
    select: { id: true, slug: true, organizationId: true },
  })
  for (const project of stuck) {
    try {
      const state = await containerState(project.slug)
      if (!state || !state.running) continue // not running, or unknown: leave it - never guess
      await withProjectLock(project.id, async () => {
        const fresh = await prisma.project.findUnique({ where: { id: project.id }, select: { status: true } })
        if (fresh?.status !== 'asleep') return // already repaired, resumed, or re-slept since
        const recheck = await containerState(project.slug)
        if (!recheck?.running) return // stopped again since the outer read - nothing to repair
        await prisma.project.update({ where: { id: project.id }, data: { status: 'active' } })
        await syncRoutes()
        await recordAudit({
          action: AUTO_SLEEP_REPAIR_ACTION, organizationId: project.organizationId,
          targetType: 'project', targetId: project.id, metadata: {},
        })
      })
    } catch (error) {
      console.warn(`[auto-sleep] could not repair asleep-but-running ${project.slug}:`, error)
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
  /** specs/018's last-seen counters (Supabase only) - never read as activity itself, only diffed. */
  activityCounters: unknown
  /** Set true the moment any source for this pass could not be fully trusted - see auto-sleep.ts. */
  activityUnknown: boolean
}

async function listCandidates(): Promise<Candidate[]> {
  const rows = await prisma.project.findMany({
    where: { status: 'active', owner: { projectLimit: { not: null } } },
    select: {
      id: true, slug: true, name: true, engine: true, organizationId: true, lastActiveAt: true, idleMinutes: true,
      activityCounters: true,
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

interface StoredActivityCounters {
  gateway?: StoredGatewayCounters
  supavisor?: StoredSupavisorCounters | null
}

/** One combined read, every Supabase project's own cluster stats (one fixed pattern, not one per
 * project - see GATEWAY_CLUSTERS_FILTER) plus the gateway's own uptime. */
async function fetchGatewayStats(): Promise<Map<string, number> | null> {
  try {
    const body = await gatewayAdminRequest(`/stats?filter=${encodeURIComponent(`(${GATEWAY_CLUSTERS_FILTER})|(${SERVER_UPTIME_FILTER})`)}`)
    return parseEnvoyStats(body)
  } catch {
    return null
  }
}

/**
 * Every Docker network on the host carrying `com.docker.compose.project=<slug>`, parsed from one
 * `docker network ls` call for the whole pass - not one `--filter`'d call per Supabase candidate.
 * `docker network ls --format '{{.Name}}|{{.Labels}}'` lists every network with its labels already
 * attached, so there is nothing to filter on the Docker side at all.
 */
/** Splits only on the first "|" - a label's own value can contain one too (a Traefik rule such as
 * `Host(\`a\`) || Host(\`b\`)`), and `.split('|')` would cut it apart as if it were the delimiter. */
function splitOnce(line: string): [string, string] {
  const at = line.indexOf('|')
  return at === -1 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)]
}

async function listAllComposeNetworks(): Promise<Map<string, string[]> | null> {
  const result = await run('docker', ['network', 'ls', '--format', '{{.Name}}|{{.Labels}}'], { full: true })
  if (result.code !== 0) return null
  const bySlug = new Map<string, string[]>()
  for (const line of result.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [name, labelsRaw] = splitOnce(line)
    const slug = labelsRaw.split(',').find((kv) => kv.startsWith('com.docker.compose.project='))?.slice('com.docker.compose.project='.length)
    if (!slug) continue
    const list = bySlug.get(slug) ?? []
    list.push(name)
    bySlug.set(slug, list)
  }
  return bySlug
}

/**
 * Every container on any of `relevantNetworks`, with its own labels - one `docker ps -a` and one
 * shared `docker inspect` for the whole pass, not one pair of calls per candidate's own network.
 * `docker ps -a`, never `docker ps` - a foreign container stopped, not removed, is still attached.
 * `docker network inspect` was deliberately not used for this batching either, even though it would
 * have meant one call instead of two: confirmed in the VM, its own `.Containers` field lists only a
 * network's currently-*running* containers, silently dropping a stopped-but-still-attached foreign
 * one - exactly the case this check exists to catch, so it stays on `docker ps -a` plus `inspect`.
 */
async function listAllContainersByNetwork(relevantNetworks: Set<string>): Promise<Map<string, InspectedContainer[]> | null> {
  const psResult = await run('docker', ['ps', '-a', '--format', '{{.Names}}|{{.Networks}}'], { full: true })
  if (psResult.code !== 0) return null
  const networksByContainer = new Map<string, string[]>()
  for (const line of psResult.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [name, networksRaw] = splitOnce(line)
    const networks = networksRaw.split(',').filter((n) => relevantNetworks.has(n))
    if (networks.length > 0) networksByContainer.set(name, networks)
  }
  const byNetwork = new Map<string, InspectedContainer[]>()
  const names = [...networksByContainer.keys()]
  if (names.length === 0) return byNetwork
  const inspected = await run('docker', ['inspect', ...names, '--format', '{{.Name}}|{{json .Config.Labels}}'], { full: true })
  if (inspected.code !== 0) return null
  for (const line of inspected.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [rawName, json] = splitOnce(line)
    const name = rawName.replace(/^\//, '')
    let labels: Record<string, string>
    try {
      labels = (JSON.parse(json || '{}') ?? {}) as Record<string, string>
    } catch (error) {
      // One line this unreadable means the whole batch cannot be trusted - never half-applied, and
      // never let this throw past here: a caller elsewhere in the same pass (PocketBase candidates
      // included) must keep running regardless. checkForeignContainers already reads `null` as
      // unknown for every candidate, the same as a failed docker call.
      console.warn('[auto-sleep] could not parse a docker inspect line\'s labels:', error)
      return null
    }
    const container: InspectedContainer = { name, labels }
    for (const network of networksByContainer.get(name) ?? []) {
      const list = byNetwork.get(network) ?? []
      list.push(container)
      byNetwork.set(network, list)
    }
  }
  return byNetwork
}

/**
 * specs/018: a real case, not a hypothetical one - a foreign container attached straight to a
 * project's own database past both the gateway and the pooler. Every network the project has, not
 * one fixed name; an unreadable network or container list is unknown, never read as "none found."
 * Takes the whole pass's own pre-fetched maps (listAllComposeNetworks/listAllContainersByNetwork) -
 * this used to be a pair of docker calls per Supabase candidate, about 500 of them a pass at 100
 * projects for a check that almost never finds anything; now it is one pair for the whole pass,
 * purely in-memory per candidate.
 */
function checkForeignContainers(
  slug: string,
  networksBySlug: Map<string, string[]> | null,
  containersByNetwork: Map<string, InspectedContainer[]> | null
): { used: boolean; unknown: boolean } {
  if (networksBySlug === null || containersByNetwork === null) return { used: false, unknown: true }
  const networks = networksBySlug.get(slug)
  // An active Supabase project with no network entry at all is not "nothing foreign to find" - a
  // real project always has at least its own default network, so a slug missing from this map
  // entirely means the network list itself did not actually cover this project, not that it has
  // nothing attached.
  if (networks === undefined) return { used: false, unknown: true }
  const containers: InspectedContainer[] = []
  for (const network of networks) containers.push(...(containersByNetwork.get(network) ?? []))
  return { used: foreignContainers(containers, slug).length > 0, unknown: false }
}

/**
 * specs/018, "counting Supabase activity" - step 1, counting only: `candidate.activityUnknown` is
 * still forced true for every Supabase candidate below, same as before this landed, so nothing
 * here yet makes a Supabase project eligible for auto-sleep (that is step 2). What changes is what
 * gets stored and shown: a real `lastActiveAt` (or `lastActivityUnknownReason` when neither source
 * could settle it) from two independent signals, either one's "used" enough regardless of the
 * other - the shared gateway's own per-cluster stats for anything that reached the project through
 * a request, and Supavisor's own per-tenant metrics for a direct database client that never passes
 * the gateway at all. The diffing itself (supabase-activity.ts) is pure and unit-tested; this is
 * only the impure wiring, same split as syncPocketbaseActivity above.
 */
async function syncSupabaseActivity(candidates: Candidate[], now: Date, windowMinutes: number): Promise<void> {
  const sbCandidates = candidates.filter((c) => c.engine === 'supabase')
  if (sbCandidates.length === 0) return
  const pollIntervalSeconds = windowMinutes * 60
  const gatewayStats = await fetchGatewayStats()
  const uptimeSeconds = gatewayStats ? readServerUptimeSeconds(gatewayStats) : null

  // Off for the whole installation is "not there", the same as a service a single project lacks -
  // never read as unknown, and never worth reading metrics nobody could answer meaningfully.
  const poolerOn = await poolerEnabled()
  // Read once per pass, not once per tenant - and every tenant's own metrics come from this same
  // read, not a separate per-tenant call: confirmed in the VM, the per-tenant endpoint
  // (`/metrics/:slug`) loses a tenant's whole entry within seconds of its last client
  // disconnecting, while this global one keeps a tenant's cumulative counters for several minutes
  // at least - the per-tenant endpoint cannot be trusted to still show a connection that opened,
  // queried and closed earlier in the same poll interval, which is exactly the case this signal
  // exists to catch.
  let poolerRecognized = false
  let poolerUptimeSeconds: number | null = null
  let poolerStats: Map<string, number> | null = null
  if (poolerOn) {
    try {
      const globalMetrics = await readSupavisorGlobalMetrics()
      poolerRecognized = supavisorMetricsRecognized(globalMetrics)
      poolerUptimeSeconds = readSupavisorUptimeSeconds(globalMetrics)
      poolerStats = parsePrometheusMetrics(globalMetrics)
    } catch (error) {
      console.warn('[auto-sleep] could not read Supavisor\'s own global metrics:', error)
    }
  }

  // Once per pass, not once per candidate - see checkForeignContainers's own doc for why.
  const networksBySlug = await listAllComposeNetworks()
  const relevantNetworks = new Set(sbCandidates.flatMap((c) => networksBySlug?.get(c.slug) ?? []))
  const containersByNetwork = networksBySlug === null ? null : await listAllContainersByNetwork(relevantNetworks)

  for (const candidate of sbCandidates) {
    candidate.activityUnknown = true
    try {
      const stored = (candidate.activityCounters as StoredActivityCounters | null) ?? {}

      const enabledRow = await prisma.projectEnvVar.findFirst({ where: { key: ENABLED_SERVICES_KEY, project: { slug: candidate.slug } } })
      const enabledServices = enabledGatewayServices(parseEnabledGroups(enabledRow?.value))
      const gatewayReading = gatewayStats ? readGatewayReading(gatewayStats, candidate.slug) : {}
      const gatewayVerdict = diffGatewayActivity(stored.gateway ?? null, gatewayReading, enabledServices, uptimeSeconds, pollIntervalSeconds, now)

      const supavisorVerdict: ReturnType<typeof diffSupavisorActivity> = !poolerOn
        ? { used: false, unknown: false, reason: null, nextCounters: stored.supavisor ?? null }
        : diffSupavisorActivity(
            stored.supavisor ?? null,
            poolerStats
              ? {
                  connectedClients: findTenantMetric(poolerStats, 'supavisor_connections_active', candidate.slug),
                  queries: findTenantMetric(poolerStats, 'supavisor_client_queries_count', candidate.slug),
                  networkBytes: findTenantMetric(poolerStats, 'supavisor_client_network_recv', candidate.slug),
                }
              : { connectedClients: null, queries: null, networkBytes: null },
            poolerStats !== null,
            poolerRecognized,
            poolerUptimeSeconds,
            pollIntervalSeconds,
            now
          )

      const foreign = checkForeignContainers(candidate.slug, networksBySlug, containersByNetwork)

      const nextCounters: StoredActivityCounters = { gateway: gatewayVerdict.nextCounters, supavisor: supavisorVerdict.nextCounters }
      const used = gatewayVerdict.used || supavisorVerdict.used || foreign.used
      const reasons = [gatewayVerdict, supavisorVerdict].filter((v) => v.unknown).map((v) => v.reason).filter((r): r is string => r !== null)
      if (foreign.unknown) reasons.push('a foreign container on this project\'s network could not be checked')

      await prisma.project.update({
        where: { id: candidate.id },
        data: {
          activityCounters: nextCounters as never,
          lastActivityUnknownReason: used ? null : reasons.join('; ') || null,
          ...(used ? { lastActiveAt: now } : {}),
        },
      })
      if (used) candidate.lastActiveAt = now
    } catch (error) {
      // One project's own read failing (a database write, an unexpected throw) must not break the
      // pass for the rest - the next pass tries again, same tolerance every other source here has.
      console.warn(`[auto-sleep] could not sync activity for ${candidate.slug}:`, error)
    }
  }
}

const AUTO_SLEEP_ACTION = 'project.auto_sleep'
const AUTO_SLEEP_REPAIR_ACTION = 'project.auto_sleep_repair'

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

export async function runOnce(options: {
  now?: Date
  windowMinutes?: number
  baseUrl?: string
  // Test-only seam, never set in production: called for each candidate this pass has already
  // decided to sleep, right before its own stillSafeToSleep re-check runs - the real window a
  // request lands in between the two, with no mock of any kind needed to put it there.
  beforeSleepAttempt?: (candidate: { id: string; slug: string }) => Promise<void>
} = {}): Promise<void> {
  const now = options.now ?? new Date()
  const windowMinutes = options.windowMinutes ?? 180
  const idleDays = await readAutoSleepDays()

  await repairAsleepButRunning()

  const candidates = await listCandidates()
  if (candidates.length === 0) {
    console.log('[auto-sleep] pass: 0 candidates (no self-registered account owns an active project)')
    return
  }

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

  // One line every pass, candidates or not (above) - the silent zero-candidate return above is
  // exactly what cost a VM run most of an evening: a misconfigured owner made every candidate
  // vanish with nothing printed anywhere to say so. Mutually exclusive by design, counted in this
  // order: a project this pass just marked used (whatever its own unknown flag says, e.g. a
  // Supabase project in step 1 - see syncSupabaseActivity's own doc) counts as used, not unknown.
  let usedCount = 0, unknownCount = 0, unchangedCount = 0
  for (const a of activities) {
    if (a.lastActiveAt?.getTime() === now.getTime()) usedCount++
    else if (a.activityUnknown) unknownCount++
    else unchangedCount++
  }
  console.log(`[auto-sleep] pass: ${candidates.length} candidate(s) - ${usedCount} used, ${unchangedCount} unchanged, ${unknownCount} unknown`)

  const toSleep = decideAutoSleep(activities, { now: now.getTime(), idleDays })
  const bySlug = new Map(candidates.map((c) => [c.slug, c]))

  for (const activity of toSleep) {
    const candidate = bySlug.get(activity.slug)
    if (!candidate) continue
    try {
      if (options.beforeSleepAttempt) await options.beforeSleepAttempt(candidate)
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

  // Found by a real bug, not a guess: without this, every scheduled pass fell back to runOnce's own
  // 180-minute default regardless of how often it actually runs, so a gateway or pooler restart -
  // ordinary, not rare - read as "unknown, restarted" for up to three hours after, not the ~20-30
  // minutes the real interval should give it. windowMinutes must track the real schedule, not a
  // default meant for an ad-hoc call with no schedule of its own (a test, a manual run).
  const intervalMinutes = Math.max(1, Number(process.env.AUTO_SLEEP_INTERVAL_MINUTES) || 15)
  const intervalMs = intervalMinutes * 60 * 1000
  const timer = setInterval(() => {
    void runOnce({ windowMinutes: intervalMinutes }).catch((error) => console.error('[auto-sleep] pass failed:', error))
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()

  return () => clearInterval(timer)
}
