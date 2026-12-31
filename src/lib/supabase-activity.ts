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
  uptimeSeconds: number | null,
  pollIntervalSeconds: number
): ActivityVerdict<StoredGatewayCounters> {
  const nextRequestTotal: Partial<Record<GatewayCountedService, number>> = {}
  let missing = false
  let openNow = false
  let changed = false

  for (const service of GATEWAY_COUNTED_SERVICES) {
    const entry = reading[service]
    if (!entry || entry.requestTotal === null) {
      missing = true
      continue
    }
    nextRequestTotal[service] = entry.requestTotal
    const before = previous?.requestTotal[service]
    if (before !== undefined && before !== entry.requestTotal) changed = true
    if ((entry.requestsActive ?? 0) > 0 || (entry.connectionsActive ?? 0) > 0) openNow = true
  }

  const nextCounters: StoredGatewayCounters = { requestTotal: nextRequestTotal }

  if (uptimeSeconds === null) return { used: false, unknown: true, reason: 'the gateway\'s admin API could not be read', nextCounters }
  if (missing) return { used: false, unknown: true, reason: 'a counter was missing from the gateway\'s own stats', nextCounters }
  if (uptimeSeconds < pollIntervalSeconds) return { used: false, unknown: true, reason: 'the gateway restarted since the last pass', nextCounters }
  if (previous === null) return { used: false, unknown: true, reason: 'first reading: nothing yet to compare against', nextCounters }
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
}

export function diffSupavisorActivity(
  previous: StoredSupavisorCounters | null,
  reading: SupavisorReading,
  metricsReadable: boolean
): ActivityVerdict<StoredSupavisorCounters | null> {
  if (!metricsReadable) {
    return { used: false, unknown: true, reason: 'Supavisor\'s own metrics endpoint could not be read', nextCounters: previous }
  }
  if (reading.queries === null) {
    // Never seen this tenant: not evidence of idleness, only that nothing has reached it through
    // the pooler yet (same "no entry at all" reading auto-sleep-runtime.ts gives a fresh PocketBase
    // project) - left for the gateway side and the next pass's own first reading to settle.
    // `queries` alone decides this: a tenant that has run even one query always has a queries
    // line, so its absence is the reliable "never seen" signal - a network-byte line's own absence
    // is not, since a tenant with a query but nothing yet to answer could plausibly lack one.
    return { used: false, unknown: true, reason: 'no Supavisor metrics yet for this tenant', nextCounters: previous }
  }
  const nextCounters: StoredSupavisorCounters = { queries: reading.queries, networkBytes: reading.networkBytes ?? 0 }
  if (previous === null) {
    return { used: false, unknown: true, reason: 'first reading: nothing yet to compare against', nextCounters }
  }
  const changed = previous.queries !== nextCounters.queries || previous.networkBytes !== nextCounters.networkBytes
  const openNow = (reading.connectedClients ?? 0) > 0
  return { used: changed || openNow, unknown: false, reason: null, nextCounters }
}

// -----------------------------------------------------------------------------------------------
// A foreign container attached to the project's own Docker network
// -----------------------------------------------------------------------------------------------

/**
 * `docker ps -a`, not `docker ps` - a webboxes.ai box that sleeps for ten days (a foreign container
 * stopped, not removed) must not find its database gone when it wakes (specs/018); attaching is a
 * deliberate, persistent action, so a point-in-time check each pass is enough, running or not.
 * `ownNames` must include the pooler's own relay for this project (pooler.ts's `relayName`) - it
 * deliberately joins `<slug>_default` too, and is never foreign.
 */
export function foreignContainersOnNetwork(containerNamesOnNetwork: string[], ownNames: string[]): string[] {
  const own = new Set(ownNames)
  return containerNamesOnNetwork.filter((name) => !own.has(name))
}

/** A direct port on the project's own database container would bypass Supavisor entirely. */
export function hasDirectDatabasePort(portBindings: Record<string, unknown> | null | undefined): boolean {
  return Boolean(portBindings && Object.keys(portBindings).length > 0)
}
