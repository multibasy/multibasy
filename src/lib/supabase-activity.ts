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
 * Anchored to the full stat name, not a bare slug fragment - a tenant whose slug is a substring of
 * a sibling's cluster name must never have its traffic attributed there (specs/018). Passed as
 * Envoy admin's own `filter` query parameter (a regex Envoy itself evaluates); `slug` is never
 * interpolated raw elsewhere, and project slugs are restricted to `[a-z0-9-]+` (no regex
 * metacharacters) by the same validation `addToPooler` already relies on.
 */
export function gatewayStatsFilter(slug: string): string {
  return `^cluster\\.${slug}-(${GATEWAY_COUNTED_SERVICES.join('|')})\\.(upstream_rq_total|upstream_rq_active|upstream_cx_active)$`
}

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

/** Pull one project's own numbers out of a stats dump already fetched with `gatewayStatsFilter`. */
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

/**
 * `pollIntervalSeconds` is this pass's own interval, not a fixed constant - whatever gap actually
 * elapsed since the last read, so a slow or delayed pass is judged against reality, not a guess.
 */
export function diffGatewayActivity(
  previous: StoredGatewayCounters | null,
  reading: GatewayReading,
  enabledServices: ReadonlySet<GatewayCountedService>,
  uptimeSeconds: number | null,
  pollIntervalSeconds: number
): ActivityVerdict<StoredGatewayCounters> {
  const nextRequestTotal: Partial<Record<GatewayCountedService, number>> = {}
  let missing = false
  let firstReading = false
  let openNow = false
  let changed = false

  for (const service of GATEWAY_COUNTED_SERVICES) {
    // A service the project does not have is "not there," not "unknown" - see enabledGatewayServices.
    if (!enabledServices.has(service)) continue
    const entry = reading[service]
    if (!entry || entry.requestTotal === null) {
      missing = true
      continue
    }
    nextRequestTotal[service] = entry.requestTotal
    const before = previous?.requestTotal[service]
    // Undefined (not 0) either on this project's very first reading, or the first one after this
    // particular service was switched on later - both are "nothing yet to compare against" for
    // this service specifically, not a project-wide `previous === null` check.
    if (before === undefined) firstReading = true
    else if (before !== entry.requestTotal) changed = true
    if ((entry.requestsActive ?? 0) > 0) openNow = true
  }

  const nextCounters: StoredGatewayCounters = { requestTotal: nextRequestTotal }

  if (uptimeSeconds === null) return { used: false, unknown: true, reason: 'the gateway\'s admin API could not be read', nextCounters }
  if (missing) return { used: false, unknown: true, reason: 'a counter was missing from the gateway\'s own stats', nextCounters }
  if (uptimeSeconds < pollIntervalSeconds) return { used: false, unknown: true, reason: 'the gateway restarted since the last pass', nextCounters }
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
 * Supavisor adds does not break it.
 */
export function findTenantMetric(stats: Map<string, number>, metricName: string, externalId: string): number | null {
  for (const [key, value] of stats) {
    if (key.startsWith(`${metricName}{`) && key.includes(`tenant="${externalId}"`)) return value
  }
  return null
}

/**
 * The per-tenant metrics endpoint gives no way to tell "this tenant has no data" apart from "the
 * pooler was replaced by something unrecognisable" - confirmed in the VM, it answers `# EOF` with
 * 200 for a made-up slug exactly as it does for a real, never-used one. The global `/metrics`
 * endpoint does carry a usable signal, but not the one this first assumed: `supavisor_client_
 * queries_count` itself is declared lazily, missing from a cold dump until some tenant anywhere
 * has run one query since the pooler's last restart (confirmed in the VM - a fresh restart gave a
 * 408-line dump with none of the three per-tenant metrics this reads, yet nothing was actually
 * wrong). `supavisor_tenants_active` is declared from the start, with zero tenants ever having
 * connected - that is the one this checks for, the pooler's own enduring presence rather than any
 * one metric this code happens to read.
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
 * Supavisor's own source (v2.9.12): `lib/supavisor/metrics_cleaner.ex` runs a mark-and-sweep every
 * `@interval :timer.minutes(30)`, sweeping on tick N what was marked on tick N-1. `mark/3` marks a
 * tenant the moment `tenant_down?/1` (a plain ETS/Registry lookup, no debounce of its own) is true -
 * so a tenant whose pool happens to terminate *just before* a mark tick is marked immediately and
 * swept one tick later: the real minimum time its line can survive in the Peep store (what the
 * *global* `/metrics` reads) is one full interval, about 30 minutes, not two as first assumed - 60
 * minutes is the *best* case (pool terminates just after a tick), not a safe number to plan around.
 * (The *per-tenant* `/metrics/<slug>` endpoint is a different, much shorter-lived path -
 * `lib/supavisor/tenants_metrics.ex` polls every 10 seconds and deletes a tenant's Cachex cache entry
 * as soon as its pool disappears - which is why this code does not read that endpoint at all; see
 * diffSupavisorActivity below.) Since the real minimum (30 min) equals this feature's old default
 * interval, a pass landing even a few seconds late could already miss a used-then-swept tenant purely
 * by the phase of the sweep - not a safe margin. 25 minutes is used below as the safe threshold: 5
 * minutes under the real minimum, so nothing that was genuinely swept could have gone undetected
 * within it (see the comment on SUPAVISOR_SAFE_ELAPSED_SECONDS's own test for why).
 */
const SUPAVISOR_SAFE_ELAPSED_SECONDS = 25 * 60

/**
 * `reachable`: the pooler's *global* `/metrics` call itself succeeded this pass (even a healthy
 * pooler answers with nothing for a quiet tenant - this is purely "did the request itself work").
 * `recognized`: supavisorMetricsRecognized() on that same global read - a renamed or replaced
 * metrics format must not be silently misread as "tenant quiet," so it is its own unknown reason,
 * checked before `reading.queries` is trusted. `uptimeSeconds`/`pollIntervalSeconds`:
 * readSupavisorUptimeSeconds() on that same global read, and the padded restart-detection window
 * (see runOnce's own windowMinutes) - the real restart signal (see that function's own doc for why
 * a tenant's line disappearing is not one). `now`: used only against `previous.lastReadAt`, never
 * against a configured interval - see SUPAVISOR_SAFE_ELAPSED_SECONDS's own doc for why the setting
 * is the wrong thing to check against (a missed pass, a panel that was down, or a slow pass all make
 * the *real* gap longer than the setting says, and that real gap is what can let a tenant's line be
 * swept without this code ever seeing it).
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
  if (uptimeSeconds !== null && uptimeSeconds < pollIntervalSeconds) {
    return { used: false, unknown: true, reason: 'the pooler restarted since the last pass', nextCounters: previous }
  }
  if (previous !== null) {
    const elapsedSeconds = (now.getTime() - new Date(previous.lastReadAt).getTime()) / 1000
    if (elapsedSeconds > SUPAVISOR_SAFE_ELAPSED_SECONDS) {
      // Too long since this project's own pooler reading was last trustworthy: a quiet reading now
      // could mean "never used since" just as easily as "used, then swept before we checked again" -
      // this stays unknown either way, never read as a confirmed zero on the strength of a gap this
      // stale, and never slept on it.
      return { used: false, unknown: true, reason: 'too long since Supavisor was last read successfully to trust a quiet reading', nextCounters: previous }
    }
  }
  if (reading.queries === null) {
    // No restart detected above, the pooler's own catalog is healthy, and our own last reading of
    // it was recent enough to trust: a tenant with no line right now reads as a genuine, confirmed
    // zero - whether it has never been seen at all, or was seen earlier and has simply gone quiet
    // since. The stored baseline becomes an explicit zero, not null: a later reconnection then
    // compares against a real "0 queries" rather than against "nothing recorded yet", so a tenant
    // whose line appears for the first time after a confirmed quiet pass reads as used, not as an
    // unexplained first reading (previous === null is reserved for the one pass before this project
    // has ever been checked at all).
    return { used: false, unknown: false, reason: null, nextCounters: { queries: 0, networkBytes: 0, lastReadAt: now.toISOString() } }
  }
  const nextCounters: StoredSupavisorCounters = { queries: reading.queries, networkBytes: reading.networkBytes ?? 0, lastReadAt: now.toISOString() }
  if (previous === null) {
    return { used: false, unknown: true, reason: 'first reading: nothing yet to compare against', nextCounters }
  }
  const changed = previous.queries !== nextCounters.queries || previous.networkBytes !== nextCounters.networkBytes
  const openNow = (reading.connectedClients ?? 0) > 0
  return { used: changed || openNow, unknown: false, reason: null, nextCounters }
}

// -----------------------------------------------------------------------------------------------
// A foreign container attached to one of the project's own Docker networks
// -----------------------------------------------------------------------------------------------

/**
 * A real case, not a hypothetical one (specs/018): webboxes.ai attaches a small relay container to
 * a project's network and connects it straight to `<project>-db`, past the gateway and past the
 * pooler, so neither of the two sources above ever sees it. Such a project is in use, also while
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
