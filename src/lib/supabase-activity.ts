/**
 * specs/018, "Auto-sleep: counting Supabase activity" (step 1: counting only, nothing sleeps yet).
 *
 * "Used" for a Supabase project is traffic that reached it from outside: the shared gateway
 * (Envoy, one per host, every tenant's auth/rest/storage/realtime/functions clusters) or a direct
 * database client through Supavisor, the shared pooler. `studio` is left out of the gateway sum -
 * a person actually in Studio already writes `lastActiveAt` directly (project-activity.ts), so
 * counting its own traffic too would be redundant, not wrong. `meta` is left out too, pending the
 * platform agent's own change removing it from the gateway entirely.
 *
 * Everything in this file is pure: text in, a verdict out, no gateway, pooler or docker call of
 * its own. The impure reads and the per-project orchestration live in auto-sleep-runtime.ts, same
 * split as project-requests.ts/project-logs.ts.
 *
 * The central rule, twice over (Envoy's own counters, Supavisor's own counters): persist the
 * last-seen value per project; treat *any* change since the last pass, up or down, as activity -
 * only an exact match across a whole pass is "nothing happened." A counter can reset to 0 on a
 * config change that is itself unrelated to traffic (a CDS update re-adding a tenant's cluster),
 * and real traffic between two polls can already push a reset counter back above the last-seen
 * value before the next read - "current < stored means a reset" is not reliable on its own, but
 * reading every change as activity, the generous direction, covers both without needing to tell
 * them apart. A full process restart is different: every counter resets to 0 *at once*, which is
 * not itself evidence of traffic, so each reader takes its own process's uptime and marks the
 * whole pass unknown whenever that uptime is shorter than the poll interval - never "used" from a
 * restart alone, counters stored regardless so the next pass's diff is against something real.
 */

// -----------------------------------------------------------------------------------------------
// Envoy (the shared gateway)
// -----------------------------------------------------------------------------------------------

/** Summed for "was this project used"; meta and studio are not (see module doc). */
export const GATEWAY_COUNTED_SERVICES = ['auth', 'rest', 'storage', 'realtime', 'functions'] as const
export type GatewayCountedService = (typeof GATEWAY_COUNTED_SERVICES)[number]

/** Envoy's own `/stats` text format: one `<key>: <value>` pair per line, nothing else used here. */
export function parseEnvoyStats(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = /^(\S+):\s*(-?\d+)\s*$/.exec(line)
    if (match) out.set(match[1], Number(match[2]))
  }
  return out
}

/**
 * One fixed pattern for every project at once, not one project's slug baked in at a time - a
 * filter built by joining a per-slug alternation for every candidate grows with the number of
 * projects and would eventually be refused by the admin API (specs/018); matching the slug
 * generically and picking a project's own entries out of the shared dump afterward
 * (readGatewayReading) has no such limit. Anchored to the full stat name either way, not a bare
 * slug fragment, so a tenant whose slug is a substring of a sibling's cluster name never has its
 * traffic attributed there.
 */
export const GATEWAY_CLUSTERS_FILTER = `^cluster\\.[a-z0-9-]+-(${GATEWAY_COUNTED_SERVICES.join('|')})\\.(upstream_rq_total|upstream_rq_active|upstream_cx_active)$`

export const SERVER_UPTIME_FILTER = '^server\\.uptime$'

export interface GatewayServiceReading {
  requestTotal: number | null
  requestsActive: number | null
  /**
   * Kept for the spec table, not read as a signal: confirmed in the VM that an idle, fully
   * finished HTTP/1 connection stays pooled (this at 1) long after its one request completed, so
   * it cannot tell "in use" from "was used once, now idle." `requestsActive` is the one that only
   * reads 1 while a request, or an upgraded WebSocket such as Realtime, is genuinely still open.
   */
  connectionsActive: number | null
}

export type GatewayReading = Partial<Record<GatewayCountedService, GatewayServiceReading>>

/** Pull one project's own numbers out of a stats dump already fetched with GATEWAY_CLUSTERS_FILTER. */
export function readGatewayReading(stats: Map<string, number>, slug: string): GatewayReading {
  const reading: GatewayReading = {}
  for (const service of GATEWAY_COUNTED_SERVICES) {
    const prefix = `cluster.${slug}-${service}`
    const requestTotal = stats.get(`${prefix}.upstream_rq_total`) ?? null
    const requestsActive = stats.get(`${prefix}.upstream_rq_active`) ?? null
    const connectionsActive = stats.get(`${prefix}.upstream_cx_active`) ?? null
    if (requestTotal === null && requestsActive === null && connectionsActive === null) continue
    reading[service] = { requestTotal, requestsActive, connectionsActive }
  }
  return reading
}

export function readServerUptimeSeconds(stats: Map<string, number>): number | null {
  return stats.get('server.uptime') ?? null
}

export interface StoredGatewayCounters {
  requestTotal: Partial<Record<GatewayCountedService, number>>
  /** ISO timestamp of the last pass that got a trustworthy reading - the real clock the restart
   * check below runs on, not the configured interval (see diffGatewayActivity's own doc). */
  lastReadAt: string
}

/**
 * Which of GATEWAY_COUNTED_SERVICES an enabled service group (service-groups.ts) turns on. A
 * project without a group (realtime, functions, or - before ADR-0003 phase 4 - storage) has no
 * cluster worth reading for it: that is "not there," never "unknown," or a project missing
 * realtime and functions (most of them, since both are opt-in) could never be judged at all.
 * `dashboard` (studio, meta) has no entry: neither is in GATEWAY_COUNTED_SERVICES (module doc).
 */
const GROUP_GATEWAY_SERVICES: Partial<Record<string, readonly GatewayCountedService[]>> = {
  core: ['auth', 'rest'],
  storage: ['storage'],
  realtime: ['realtime'],
  functions: ['functions'],
}

export function enabledGatewayServices(enabledGroups: readonly string[]): Set<GatewayCountedService> {
  const out = new Set<GatewayCountedService>()
  for (const group of enabledGroups) {
    for (const service of GROUP_GATEWAY_SERVICES[group] ?? []) out.add(service)
  }
  return out
}

export interface ActivityVerdict<Counters> {
  used: boolean
  /** Never "unused" on this reading - see module doc. */
  unknown: boolean
  reason: string | null
  /** Always something to store, even on an unknown pass, so the next pass has a real baseline. */
  nextCounters: Counters
}

/** When genuinely ambiguous, the restart check below prefers to call it a restart: one extra
 * unknown pass costs nothing, a missed restart risks reading real use as if it never happened. */
const GATEWAY_RESTART_MARGIN_SECONDS = 60

/**
 * `pollIntervalSeconds` is only this pass's fallback for a project's very first reading, when
 * there is no `previous.lastReadAt` yet to measure a real gap from - every later pass is judged
 * against the real time since this project was last read, not the configured interval, so a slow,
 * delayed or missed pass is judged against reality (a restart that happened sometime in a longer
 * real gap must not read as "no restart" just because the gap happened to be longer than the
 * setting). A difference that proves use counts as used whatever else about the pass is unknown -
 * unknown only ever replaces a *quiet* reading, never a used one.
 */
export function diffGatewayActivity(
  previous: StoredGatewayCounters | null,
  reading: GatewayReading,
  enabledServices: ReadonlySet<GatewayCountedService>,
  uptimeSeconds: number | null,
  pollIntervalSeconds: number,
  now: Date
): ActivityVerdict<StoredGatewayCounters> {
  const nextRequestTotal: Partial<Record<GatewayCountedService, number>> = {}
  let missing = false
  let firstReading = false
  let openNow = false
  let changed = false
  let anyNonZero = false

  for (const service of GATEWAY_COUNTED_SERVICES) {
    // A service the project does not have is "not there," not "unknown" - see enabledGatewayServices.
    if (!enabledServices.has(service)) continue
    const entry = reading[service]
    const before = previous?.requestTotal[service]
    if (!entry || entry.requestTotal === null) {
      missing = true
      // Unreadable for one pass keeps its last known number rather than dropping it - a real
      // difference seen once this service's own reading recovers must still be compared against
      // real history, not treated as a brand new first reading.
      if (before !== undefined) nextRequestTotal[service] = before
      continue
    }
    nextRequestTotal[service] = entry.requestTotal
    if (entry.requestTotal > 0) anyNonZero = true
    // Undefined (not 0) either on this project's very first reading, or the first one after this
    // particular service was switched on later - both are "nothing yet to compare against" for
    // this service specifically, not a project-wide `previous === null` check.
    if (before === undefined) firstReading = true
    else if (before !== entry.requestTotal) changed = true
    if ((entry.requestsActive ?? 0) > 0) openNow = true
  }

  if (uptimeSeconds === null) {
    // The whole admin read failed - nothing fresh at all this pass, so keep whatever baseline
    // already existed rather than overwrite it with an empty one: real traffic during the outage
    // must still be seen once the read recovers, not treated as a brand new first reading.
    return {
      used: false,
      unknown: true,
      reason: 'the gateway\'s admin API could not be read',
      nextCounters: previous ?? { requestTotal: {}, lastReadAt: now.toISOString() },
    }
  }

  // Whatever this pass actually read is good data regardless of the verdict below - stored with a
  // fresh lastReadAt either way, so a project is never stuck comparing against one old baseline
  // forever just because one pass in between came back unknown.
  const nextCounters: StoredGatewayCounters = { requestTotal: nextRequestTotal, lastReadAt: now.toISOString() }

  const realElapsedSeconds = previous !== null ? (now.getTime() - new Date(previous.lastReadAt).getTime()) / 1000 : pollIntervalSeconds
  if (uptimeSeconds < realElapsedSeconds + GATEWAY_RESTART_MARGIN_SECONDS) {
    // A restart erases what happened before it, not what happened since: any counter already above
    // zero, or a request genuinely still open, this soon after one is real evidence of use in that
    // short window - discarding it just because the time *before* the restart is unknown would
    // throw away proof the pass actually has.
    return { used: anyNonZero || openNow, unknown: true, reason: 'the gateway restarted since the last pass', nextCounters }
  }
  if (missing) return { used: changed || openNow, unknown: true, reason: 'a counter was missing from the gateway\'s own stats', nextCounters }
  if (firstReading) return { used: false, unknown: true, reason: 'first reading: nothing yet to compare against', nextCounters }
  return { used: changed || openNow, unknown: false, reason: null, nextCounters }
}

// -----------------------------------------------------------------------------------------------
// Supavisor (the shared pooler) - direct database access through the connection string
// -----------------------------------------------------------------------------------------------

/**
 * A generic-enough Prometheus text-format reader for what PromEx actually exposes (confirmed
 * against Supavisor's own source, lib/supavisor/monitoring/tenant.ex): `metric{labels} value`
 * lines, `#` comments ignored. Label order inside `{...}` is not normalized - callers match on the
 * exact tag text Supavisor itself writes, confirmed once in the VM walk, not guessed here.
 */
export function parsePrometheusMetrics(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(-?[0-9.eE+-]+)\s*$/.exec(line.trim())
    if (match) out.set(`${match[1]}${match[2] ?? ''}`, Number(match[3]))
  }
  return out
}

/**
 * Metric names straight from lib/supavisor/monitoring/tenant.ex (PromEx's own metric path joined
 * with `_`, confirmed empirically in the VM before this is relied on - PromEx's exact Prometheus
 * rendering, suffixes included, is not something to assume from the Elixir source alone):
 *   - `supavisor_connections_active{tenant="<external_id>"}`: live client count, a point-in-time
 *     gauge - misses a client that connects, queries and disconnects between two polls.
 *   - `supavisor_client_queries_count{tenant="<external_id>"}` and
 *     `supavisor_client_network_recv` / `_send`: cumulative, the same "any change" rule as Envoy's
 *     counters - these catch what the gauge alone would miss.
 *   - `supavisor_pool_connections_idle` / `_checked_out`: the tenant's own server-side pool, not
 *     client connections - what an idle pool looks like is a VM question, not assumed here.
 * Tag matching is substring, not exact-parse of the label set, so label order or an extra tag
 * Supavisor adds does not break it. Summed over every matching line, not just the first one found:
 * a real dump carries one line per label combination (mode, user, database), so one tenant with
 * two users, or both transaction and session mode, already has more than one line for the same
 * metric - reading only the first would silently miss the rest, and which line comes first is not
 * something to rely on.
 */
export function findTenantMetric(stats: Map<string, number>, metricName: string, externalId: string): number | null {
  let found = false
  let sum = 0
  for (const [key, value] of stats) {
    if (key.startsWith(`${metricName}{`) && key.includes(`tenant="${externalId}"`)) {
      found = true
      sum += value
    }
  }
  return found ? sum : null
}

/**
 * The pooler's own enduring presence, not any one metric this code happens to read:
 * `supavisor_tenants_active` is declared from the pooler's own start even with zero tenants ever
 * connected, unlike the per-tenant counters this reads elsewhere (see the spec for how that was
 * confirmed in the VM - a cold dump carries none of them yet nothing is wrong).
 */
export function supavisorMetricsRecognized(globalMetricsText: string): boolean {
  return globalMetricsText.includes('# TYPE supavisor_tenants_active')
}

/**
 * Supavisor's own process uptime, confirmed against the running container's real `StartedAt` (a
 * fresh reading matched its Docker-reported uptime to within a second). Needed because a tenant's
 * own per-tenant line disappearing is *not* a safe restart signal on its own - confirmed in the VM:
 * a tenant's line vanishes within a couple of seconds of an ordinary client disconnecting, long
 * before any restart, so treating "had counters, now gone" as "the pooler restarted" would misread
 * perfectly normal quiet-between-connections behaviour as unknown forever, once a tenant had ever
 * been seen even once. Read this instead, the same way the gateway's own `server.uptime` is read.
 */
export function readSupavisorUptimeSeconds(globalMetricsText: string): number | null {
  const stats = parsePrometheusMetrics(globalMetricsText)
  for (const [key, value] of stats) {
    if (key.startsWith('supavisor_prom_ex_application_uptime_milliseconds_count{')) return value / 1000
  }
  return null
}

export interface SupavisorReading {
  /** Live, point-in-time: null only if the metric itself could not be found for this tenant. */
  connectedClients: number | null
  /** Cumulative; both null together means the tenant has no metrics yet (never seen a connection). */
  queries: number | null
  networkBytes: number | null
}

export interface StoredSupavisorCounters {
  queries: number
  networkBytes: number
  /** ISO timestamp of the last pass that got a trustworthy (reachable + recognized) global read for
   * this project - the real clock the 25-minute guard below runs on, not the configured interval. */
  lastReadAt: string
}

/**
 * Supavisor's own mark-and-sweep can drop a quiet tenant's line from the global dump in as little
 * as ~30 minutes in the worst case (metrics_cleaner.ex, confirmed against the running source and
 * the real timing in the VM - see the spec for the full derivation). 25 minutes below is 5 minutes
 * under that real minimum, measured from `previous.lastReadAt` (the real clock), never the
 * configured interval - a missed or slow pass makes the real gap longer than the setting says.
 */
const SUPAVISOR_SAFE_ELAPSED_SECONDS = 25 * 60

/** Same reasoning as the gateway's own restart margin: when genuinely ambiguous, call it a
 * restart - one extra unknown pass costs nothing, a missed one risks losing real evidence. */
const SUPAVISOR_RESTART_MARGIN_SECONDS = 60

/**
 * `reachable`/`recognized`: whether the pooler's own global `/metrics` call worked this pass, and
 * whether supavisorMetricsRecognized() still recognizes its shape - either failing is its own
 * unknown reason, checked before `reading.queries` is trusted. `now` is compared only against
 * `previous.lastReadAt`, never a configured interval (see SUPAVISOR_SAFE_ELAPSED_SECONDS). A
 * difference that proves use counts as used whatever else about the pass is unknown - unknown only
 * ever replaces a *quiet* reading, never a used one.
 */
export function diffSupavisorActivity(
  previous: StoredSupavisorCounters | null,
  reading: SupavisorReading,
  reachable: boolean,
  recognized: boolean,
  uptimeSeconds: number | null,
  pollIntervalSeconds: number,
  now: Date
): ActivityVerdict<StoredSupavisorCounters | null> {
  if (!reachable) {
    return { used: false, unknown: true, reason: 'Supavisor\'s own metrics endpoint could not be read', nextCounters: previous }
  }
  if (!recognized) {
    return { used: false, unknown: true, reason: 'Supavisor\'s own metrics no longer look like what this reads', nextCounters: previous }
  }
  if (uptimeSeconds === null) {
    // Not "no restart" - a reading this pass cannot vouch for one way or the other must not be
    // treated as if it had: the gateway's own equivalent check already treats a missing uptime as
    // unknown, and so should this one.
    return { used: false, unknown: true, reason: 'the pooler\'s own uptime could not be read', nextCounters: previous }
  }

  // Whatever this pass actually read is good data regardless of the verdict below (restart, or too
  // stale to trust a comparison) - stored with a fresh lastReadAt either way, so a project is never
  // stuck comparing against one old baseline forever just because one pass came back unknown: the
  // next pass then has a real, recent baseline to judge against instead of repeating the same
  // "too long ago" verdict every time it measures from that same old timestamp.
  const nextCounters: StoredSupavisorCounters = {
    queries: reading.queries ?? 0,
    networkBytes: reading.queries === null ? 0 : (reading.networkBytes ?? 0),
    lastReadAt: now.toISOString(),
  }
  const openNow = (reading.connectedClients ?? 0) > 0

  // Judged against the real gap since this project was last read, not the configured interval -
  // same reasoning, and the same corrected margin direction, as the gateway's own check above.
  const realElapsedSeconds = previous !== null ? (now.getTime() - new Date(previous.lastReadAt).getTime()) / 1000 : pollIntervalSeconds
  if (uptimeSeconds < realElapsedSeconds + SUPAVISOR_RESTART_MARGIN_SECONDS) {
    // A restart erases what happened before it, not since - any query already counted, or a client
    // already connected, this soon after one is real evidence of use in that short window.
    const usedSinceRestart = (reading.queries ?? 0) > 0 || openNow
    return { used: usedSinceRestart, unknown: true, reason: 'the pooler restarted since the last pass', nextCounters }
  }
  if (previous !== null) {
    const elapsedSeconds = (now.getTime() - new Date(previous.lastReadAt).getTime()) / 1000
    if (elapsedSeconds > SUPAVISOR_SAFE_ELAPSED_SECONDS) {
      // Too long to trust a *quiet* reading specifically - a real difference, or a client connected
      // right now, is still unambiguous evidence of use regardless of how long the gap was.
      const changedDespiteStale = reading.queries !== null && (previous.queries !== nextCounters.queries || previous.networkBytes !== nextCounters.networkBytes)
      if (changedDespiteStale || openNow) return { used: true, unknown: false, reason: null, nextCounters }
      return { used: false, unknown: true, reason: 'too long since Supavisor was last read successfully to trust a quiet reading', nextCounters }
    }
  }
  if (reading.queries === null) {
    // No restart detected above, the pooler's own catalog is healthy, and our own last reading of
    // it was recent enough to trust: a tenant with no line right now reads as a genuine, confirmed
    // zero - whether it has never been seen at all, or was seen earlier and has simply gone quiet
    // since. The stored baseline is an explicit zero, not null, for the same reason: a later
    // reconnection then compares against a real "0 queries", not "nothing recorded yet".
    return { used: false, unknown: false, reason: null, nextCounters }
  }
  if (previous === null) {
    return { used: false, unknown: true, reason: 'first reading: nothing yet to compare against', nextCounters }
  }
  const changed = previous.queries !== nextCounters.queries || previous.networkBytes !== nextCounters.networkBytes
  return { used: changed || openNow, unknown: false, reason: null, nextCounters }
}

// -----------------------------------------------------------------------------------------------
// A foreign container attached to one of the project's own Docker networks
// -----------------------------------------------------------------------------------------------

/**
 * A real case, not a hypothetical one (specs/018): another app on the same server attaches a small
 * relay container to a project's network and connects it straight to `<project>-db`, past the
 * gateway and past the pooler, so neither of the two sources above ever sees it. Such a project is
 * in use, also while
 * that relay is itself stopped - `docker ps -a`, never `docker network inspect`, which lists only
 * the running ones. Decided by label, never by name: `com.docker.compose.project=<slug>` is the
 * project's own stack, any `smbt.*` label is the platform's own (the pooler's relay, the shared
 * gateway, the mail relay) - everything else attached is foreign. Checked on every network the
 * project has, not one fixed name - 0.5.0 adds a second (`<slug>_private`), and a project can gain
 * others later still.
 */
export interface InspectedContainer {
  name: string
  labels: Record<string, string>
}

export function isOwnContainer(container: InspectedContainer, slug: string): boolean {
  if (container.labels['com.docker.compose.project'] === slug) return true
  return Object.keys(container.labels).some((key) => key.startsWith('smbt.'))
}

export function foreignContainers(containers: InspectedContainer[], slug: string): string[] {
  return containers.filter((container) => !isOwnContainer(container, slug)).map((container) => container.name)
}
