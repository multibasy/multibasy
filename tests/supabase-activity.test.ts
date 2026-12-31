import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  diffGatewayActivity,
  diffSupavisorActivity,
  enabledGatewayServices,
  findTenantMetric,
  foreignContainers,
  GATEWAY_CLUSTERS_FILTER,
  type InspectedContainer,
  isOwnContainer,
  parseEnvoyStats,
  parsePrometheusMetrics,
  readGatewayReading,
  readServerUptimeSeconds,
  readSupavisorUptimeSeconds,
  supavisorMetricsRecognized,
} from '@/lib/supabase-activity'

const ALL_SERVICES = enabledGatewayServices(['core', 'storage', 'realtime', 'functions'])
const now = new Date('2026-01-01T01:00:00Z')
// Matches the old pollIntervalSeconds-only check exactly: a previous reading timestamped so that
// the real gap to `now` equals the pollIntervalSeconds every test below already passes.
const readPollIntervalAgo = (pollIntervalSeconds: number) => new Date(now.getTime() - pollIntervalSeconds * 1000).toISOString()

describe('parseEnvoyStats', () => {
  it('reads key: value lines, ignores anything else', () => {
    const stats = parseEnvoyStats('cluster.acme-auth.upstream_rq_total: 42\nnot a stat line\ncluster.acme-auth.upstream_cx_active: 0\n')
    expect(stats.get('cluster.acme-auth.upstream_rq_total')).toBe(42)
    expect(stats.get('cluster.acme-auth.upstream_cx_active')).toBe(0)
    expect(stats.size).toBe(2)
  })
})

describe('GATEWAY_CLUSTERS_FILTER', () => {
  it('matches any project\'s own counted clusters, anchored to the full stat name', () => {
    const re = new RegExp(GATEWAY_CLUSTERS_FILTER)
    expect(re.test('cluster.acme-auth.upstream_rq_total')).toBe(true)
    expect(re.test('cluster.other-realtime.upstream_cx_active')).toBe(true)
    expect(re.test('cluster.acme-studio.upstream_rq_total')).toBe(false) // studio excluded
  })
})

describe('readGatewayReading', () => {
  it('pulls out only this project\'s own counted services', () => {
    const stats = parseEnvoyStats([
      'cluster.acme-auth.upstream_rq_total: 10',
      'cluster.acme-auth.upstream_rq_active: 0',
      'cluster.acme-auth.upstream_cx_active: 0',
      'cluster.acme-realtime.upstream_rq_total: 2',
      'cluster.acme-realtime.upstream_rq_active: 0',
      'cluster.acme-realtime.upstream_cx_active: 1',
      'cluster.other-auth.upstream_rq_total: 999',
    ].join('\n'))
    const reading = readGatewayReading(stats, 'acme')
    expect(reading.auth).toEqual({ requestTotal: 10, requestsActive: 0, connectionsActive: 0 })
    expect(reading.realtime).toEqual({ requestTotal: 2, requestsActive: 0, connectionsActive: 1 })
    expect(reading.rest).toBeUndefined() // cluster missing entirely for this service
  })

  it('reads server.uptime as a bare global stat', () => {
    expect(readServerUptimeSeconds(parseEnvoyStats('server.uptime: 3600\n'))).toBe(3600)
    expect(readServerUptimeSeconds(parseEnvoyStats(''))).toBeNull()
  })
})

describe('diffGatewayActivity', () => {
  const steadyReading = (total: number) => ({
    auth: { requestTotal: total, requestsActive: 0, connectionsActive: 0 },
    rest: { requestTotal: total, requestsActive: 0, connectionsActive: 0 },
    storage: { requestTotal: total, requestsActive: 0, connectionsActive: 0 },
    realtime: { requestTotal: total, requestsActive: 0, connectionsActive: 0 },
    functions: { requestTotal: total, requestsActive: 0, connectionsActive: 0 },
  })

  it('first reading is unknown, never "unused" - nothing yet to compare against', () => {
    const result = diffGatewayActivity(null, steadyReading(5), ALL_SERVICES, 3600, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(false)
    expect(result.nextCounters.requestTotal.auth).toBe(5)
  })

  it('an unchanged total across a whole pass is read as nothing happened', () => {
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, steadyReading(5), ALL_SERVICES, 3600, 180, now)
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: { ...previous, lastReadAt: now.toISOString() } })
  })

  it('any change, even a drop (a counter reset), is read as activity - the generous direction', () => {
    const previous = { requestTotal: { auth: 50, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, steadyReading(5), ALL_SERVICES, 3600, 180, now) // auth: 50 -> 5
    expect(result.used).toBe(true)
    expect(result.unknown).toBe(false)
  })

  it('an in-flight request, or a held-open WebSocket, counts as used even with an unchanged total', () => {
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const reading = steadyReading(5)
    reading.realtime.requestsActive = 1
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 3600, 180, now)
    expect(result.used).toBe(true)
  })

  it('an idle pooled connection (cx_active alone) does NOT count as used - confirmed in the VM: it outlives the one request that opened it', () => {
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const reading = steadyReading(5)
    reading.realtime.connectionsActive = 1 // requestsActive stays 0 - just idle keep-alive
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 3600, 180, now)
    expect(result.used).toBe(false)
  })

  it('a restart since the last pass (uptime shorter than the real gap since the last read) is unknown regardless of the counters', () => {
    const previous = { requestTotal: { auth: 50, rest: 50, storage: 50, realtime: 50, functions: 50 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, steadyReading(0), ALL_SERVICES, 60, 180, now) // every counter dropped to 0
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(false)
    expect(result.reason).toMatch(/restarted/)
  })

  it('a restart detected against the real gap, not the configured interval - a pass running late still catches it', () => {
    // Last read 40 minutes ago (real gap), even though the configured interval is 15 minutes - the
    // gateway restarted 20 minutes ago, which is shorter than the real gap, so a restart happened
    // sometime in it even though 20 min > the 15-min setting would have said "no restart."
    const previous = { requestTotal: { auth: 50, rest: 50, storage: 50, realtime: 50, functions: 50 }, lastReadAt: readPollIntervalAgo(40 * 60) }
    const result = diffGatewayActivity(previous, steadyReading(0), ALL_SERVICES, 20 * 60, 15 * 60, now)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/restarted/)
  })

  it('uptime only just short of the real gap reads as a restart too - when genuinely ambiguous, prefer calling it one; an extra unknown pass costs nothing, a missed restart loses real evidence', () => {
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    // Uptime is a few seconds short of the exact real gap - ambiguous, not confidently "no restart."
    const result = diffGatewayActivity(previous, steadyReading(5), ALL_SERVICES, 178, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/restarted/)
  })

  it('a restart with real evidence already visible since it happened counts as used, not just unknown - the restart erases what came before it, not what happened since', () => {
    const previous = { requestTotal: { auth: 50, rest: 50, storage: 50, realtime: 50, functions: 50 }, lastReadAt: readPollIntervalAgo(180) }
    const reading = steadyReading(0)
    reading.auth.requestTotal = 3 // three requests already landed since the restart, before this pass
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 60, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(true)
    expect(result.reason).toMatch(/restarted/)
  })

  it('a restart with a request still genuinely open counts as used too, even with every counter still at 0', () => {
    const previous = { requestTotal: { auth: 50, rest: 50, storage: 50, realtime: 50, functions: 50 }, lastReadAt: readPollIntervalAgo(180) }
    const reading = steadyReading(0)
    reading.realtime.requestsActive = 1
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 60, 180, now)
    expect(result.used).toBe(true)
  })

  it('an unreadable admin API (uptime null) is unknown and keeps the old baseline untouched - nothing fresh was actually read, so there is nothing real to store', () => {
    const previous = { requestTotal: { auth: 7, rest: 7, storage: 7, realtime: 7, functions: 7 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, steadyReading(5), ALL_SERVICES, null, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters).toBe(previous)
  })

  it('an unreadable admin API on a project\'s very first pass stores an empty baseline, not the unreadable reading', () => {
    const result = diffGatewayActivity(null, steadyReading(5), ALL_SERVICES, null, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters.requestTotal).toEqual({})
  })

  it('a service missing for one pass keeps its own last known number, while the others that were read still update normally', () => {
    const reading = steadyReading(8) // auth/storage/realtime/functions all moved from 5 to 8
    delete (reading as Record<string, unknown>).rest // rest alone could not be read this pass
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 3600, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/missing/)
    expect(result.nextCounters.requestTotal.rest).toBe(5) // rest's old number carried forward, not dropped
    expect(result.nextCounters.requestTotal.auth).toBe(8) // the services that were read still updated
  })

  it('a service missing for one pass, but another already shows real traffic: used, not just unknown', () => {
    const reading = steadyReading(8) // a real change elsewhere
    delete (reading as Record<string, unknown>).rest
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 3600, 180, now)
    expect(result.used).toBe(true)
  })

  it('a missing counter for an enabled service is unknown for the whole pass, never partial', () => {
    const reading = steadyReading(5)
    delete (reading as Record<string, unknown>).rest
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 3600, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/missing/)
  })

  it('a service the project does not have is "not there," not unknown - most projects lack realtime and functions', () => {
    const reading = steadyReading(5)
    delete (reading as Record<string, unknown>).realtime
    delete (reading as Record<string, unknown>).functions
    const coreAndStorage = enabledGatewayServices(['core', 'storage'])
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, reading, coreAndStorage, 3600, 180, now)
    expect(result.unknown).toBe(false)
    expect(result.used).toBe(false)
    expect(result.nextCounters.requestTotal.realtime).toBeUndefined()
  })

  it('a service switched on later starts with its own first reading = unknown once, even though the project already had other counters', () => {
    const reading = steadyReading(5)
    // realtime is new this pass: no prior entry for it, even though auth/rest/storage do have one.
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5 }, lastReadAt: readPollIntervalAgo(180) }
    const result = diffGatewayActivity(previous, reading, ALL_SERVICES, 3600, 180, now)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/first reading/)
    expect(result.nextCounters.requestTotal.realtime).toBe(5)
  })

  it('a project once stuck unknown recovers on the very next pass, not forever - lastReadAt always refreshes', () => {
    const stale = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 }, lastReadAt: readPollIntervalAgo(40 * 60) }
    const restarted = diffGatewayActivity(stale, steadyReading(0), ALL_SERVICES, 20 * 60, 15 * 60, now) // flagged restarted
    expect(restarted.unknown).toBe(true)
    const later = new Date(now.getTime() + 15 * 60 * 1000)
    const next = diffGatewayActivity(restarted.nextCounters, steadyReading(0), ALL_SERVICES, 35 * 60, 15 * 60, later)
    expect(next.unknown).toBe(false) // unchanged (0 -> 0) since the restart, correctly comparable now
  })
})

describe('enabledGatewayServices', () => {
  it('core always brings auth and rest; dashboard (studio, meta) brings nothing gateway-counted', () => {
    expect(enabledGatewayServices(['core'])).toEqual(new Set(['auth', 'rest']))
    expect(enabledGatewayServices(['core', 'dashboard'])).toEqual(new Set(['auth', 'rest']))
  })

  it('storage, realtime and functions each add exactly their own service', () => {
    expect(enabledGatewayServices(['core', 'storage', 'realtime', 'functions'])).toEqual(
      new Set(['auth', 'rest', 'storage', 'realtime', 'functions'])
    )
  })
})

describe('parsePrometheusMetrics', () => {
  it('reads metric{labels} value and bare metric value, ignores comments', () => {
    const stats = parsePrometheusMetrics([
      '# HELP supavisor_connections_active docs',
      '# TYPE supavisor_connections_active gauge',
      'supavisor_connections_active{tenant="acme",user="postgres"} 2',
      'beam_utilization 0.25',
    ].join('\n'))
    expect(stats.get('supavisor_connections_active{tenant="acme",user="postgres"}')).toBe(2)
    expect(stats.get('beam_utilization')).toBe(0.25)
  })
})

describe('findTenantMetric', () => {
  it('matches by metric name and a tenant tag appearing anywhere in the label set', () => {
    const stats = parsePrometheusMetrics('supavisor_connections_active{user="postgres",tenant="acme"} 3\n')
    expect(findTenantMetric(stats, 'supavisor_connections_active', 'acme')).toBe(3)
    expect(findTenantMetric(stats, 'supavisor_connections_active', 'other')).toBeNull()
    expect(findTenantMetric(stats, 'no_such_metric', 'acme')).toBeNull()
  })

  it('sums every matching line, not just the first - a tenant with two users and both pool modes has more than one line for the same metric', () => {
    const stats = parsePrometheusMetrics([
      'supavisor_client_queries_count{tenant="acme",user="app_user",mode="transaction",db_name="postgres"} 7',
      'supavisor_client_queries_count{tenant="acme",user="app_user",mode="session",db_name="postgres"} 2',
      'supavisor_client_queries_count{tenant="acme",user="other_user",mode="transaction",db_name="postgres"} 3',
      'supavisor_client_queries_count{tenant="other",user="app_user",mode="transaction",db_name="postgres"} 999',
    ].join('\n'))
    expect(findTenantMetric(stats, 'supavisor_client_queries_count', 'acme')).toBe(12)
  })
})

describe('diffSupavisorActivity', () => {
  const HEALTHY_UPTIME = 999999 // well above any poll interval used below - "no restart detected"
  const POLL = 1000
  const NOW = new Date('2027-02-01T00:00:00Z')
  const withLastRead = (counters: { queries: number; networkBytes: number }, minutesAgo: number) =>
    ({ ...counters, lastReadAt: new Date(NOW.getTime() - minutesAgo * 60 * 1000).toISOString() })

  it('the tenant endpoint call itself failed: unknown and keeps the old counters', () => {
    const previous = withLastRead({ queries: 5, networkBytes: 100 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: null, queries: null, networkBytes: null }, false, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters).toBe(previous)
  })

  it('the call worked but the pooler\'s own catalog is not recognized (renamed or replaced): unknown, never read as a quiet tenant', () => {
    const previous = withLastRead({ queries: 5, networkBytes: 100 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: null, queries: null, networkBytes: null }, true, false, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/no longer look like/)
    expect(result.nextCounters).toBe(previous)
  })

  it('the pooler\'s own uptime is shorter than the real gap since the last read: unknown, "restarted" - the real signal, not a missing tenant line, and with no evidence of its own, not used either', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 0, networkBytes: 0 }, true, true, 5, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(false)
    expect(result.reason).toMatch(/restarted/)
    // Not stuck on the old baseline forever: this pass's own reading is good data regardless of the
    // restart verdict, stored with a fresh lastReadAt so the next pass has something real to compare.
    expect(result.nextCounters).toEqual({ queries: 0, networkBytes: 0, lastReadAt: NOW.toISOString() })
  })

  it('a restart with queries already counted since it happened is used, not just unknown - the restart erases what came before it, not what happened since', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 3, networkBytes: 40 }, true, true, 5, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(true)
    expect(result.reason).toMatch(/restarted/)
  })

  it('a restart with a client already connected is used too, even with zero queries counted yet', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 1, queries: 0, networkBytes: 0 }, true, true, 5, POLL, NOW)
    expect(result.used).toBe(true)
  })

  it('restart detection measures the real gap since the last read, not the configured interval - a pass running late still catches it', () => {
    // Last read 40 minutes ago (real gap), configured interval only 15 minutes - the pooler
    // restarted 20 minutes ago, shorter than the real gap, so a restart happened sometime in it even
    // though 20 min > the 15-min setting alone would have said "no restart."
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 40)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 0, networkBytes: 0 }, true, true, 20 * 60, 15 * 60, NOW)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/restarted/)
  })

  it('the pooler\'s own uptime could not be read at all: unknown, not silently treated as "no restart"', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 10, networkBytes: 500 }, true, true, null, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/uptime could not be read/)
    expect(result.nextCounters).toBe(previous)
  })

  it('elapsed 24 minutes since this project\'s own pooler reading was last trustworthy: still safe, read normally - a line removed by a sweep cannot have gone undetected within 25 minutes, since the real minimum survival (metrics_cleaner.ex\'s own mark-and-sweep, one full 30-minute cycle in the worst case) is 5 minutes longer than that', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 24)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 10, networkBytes: 500 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: { queries: 10, networkBytes: 500, lastReadAt: NOW.toISOString() } })
  })

  it('elapsed 26 minutes since this project\'s own pooler reading was last trustworthy: too long to trust a quiet reading, unknown - a used-then-swept tenant could already be indistinguishable from one never used', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 26)
    const result = diffSupavisorActivity(previous, { connectedClients: null, queries: null, networkBytes: null }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/too long since Supavisor was last read/)
    // Refreshed, not stuck comparing against the same 26-minutes-old baseline forever - the next
    // pass gets a real, recent lastReadAt to measure the 25-minute guard from instead.
    expect(result.nextCounters).toEqual({ queries: 0, networkBytes: 0, lastReadAt: NOW.toISOString() })
  })

  it('elapsed 26 minutes, too long to trust a quiet reading, but the tenant\'s own counters actually moved: used, not unknown - a real difference proves use whatever the gap', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 26)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 13, networkBytes: 540 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(false)
    expect(result.used).toBe(true)
  })

  it('elapsed 26 minutes, too long to trust a quiet reading, but a client is connected right now: used, not unknown', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 26)
    const result = diffSupavisorActivity(previous, { connectedClients: 1, queries: 10, networkBytes: 500 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(false)
    expect(result.used).toBe(true)
  })

  it('once flagged "too long to trust," the very next pass is judged fresh, not stuck unknown forever', () => {
    const stale = withLastRead({ queries: 10, networkBytes: 500 }, 26)
    const stuck = diffSupavisorActivity(stale, { connectedClients: null, queries: null, networkBytes: null }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(stuck.unknown).toBe(true)
    const later = new Date(NOW.getTime() + 60_000)
    const next = diffSupavisorActivity(stuck.nextCounters, { connectedClients: null, queries: null, networkBytes: null }, true, true, HEALTHY_UPTIME, POLL, later)
    expect(next.unknown).toBe(false) // only 1 minute since the refreshed lastReadAt - well inside the 25-minute guard
  })

  it('a tenant never seen before, with a healthy and recognized pooler: a genuine confirmed zero, not unknown', () => {
    const result = diffSupavisorActivity(null, { connectedClients: null, queries: null, networkBytes: null }, true, true, HEALTHY_UPTIME, POLL, NOW)
    // Stored as an explicit zero, not null: a later appearance then compares against a real
    // baseline instead of "nothing recorded yet" (see the next test).
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: { queries: 0, networkBytes: 0, lastReadAt: NOW.toISOString() } })
  })

  it('had real counters before, gone now, pooler NOT restarted (uptime healthy) and read recently enough to trust: a genuine confirmed zero, not "restarted" - confirmed in the VM, a tenant\'s own per-tenant line disappears within seconds of an ordinary disconnect, long before any restart', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: null, queries: null, networkBytes: null }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: { queries: 0, networkBytes: 0, lastReadAt: NOW.toISOString() } })
  })

  it('a tenant absent on the previous pass (confirmed zero) and present now: read as used, not as an unexplained first reading', () => {
    const quietBaseline = withLastRead({ queries: 0, networkBytes: 0 }, 1) // what the confirmed-zero case above actually stores
    const result = diffSupavisorActivity(quietBaseline, { connectedClients: 1, queries: 3, networkBytes: 40 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result).toEqual({ used: true, unknown: false, reason: null, nextCounters: { queries: 3, networkBytes: 40, lastReadAt: NOW.toISOString() } })
  })

  it('first real reading is unknown, counters stored for the next pass', () => {
    const result = diffSupavisorActivity(null, { connectedClients: 0, queries: 10, networkBytes: 500 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters).toEqual({ queries: 10, networkBytes: 500, lastReadAt: NOW.toISOString() })
  })

  it('unchanged cumulative counters and no live client: nothing happened', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 10, networkBytes: 500 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: { queries: 10, networkBytes: 500, lastReadAt: NOW.toISOString() } })
  })

  it('a live connected client counts as used even with unchanged cumulative counters', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 1, queries: 10, networkBytes: 500 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.used).toBe(true)
  })

  it('a cumulative counter that moved since the last pass counts as used even with no live client now', () => {
    const previous = withLastRead({ queries: 10, networkBytes: 500 }, 1)
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 11, networkBytes: 500 }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.used).toBe(true)
  })

  it('queries present but no network-byte line yet: treated as 0, not unknown - queries alone decides "ever seen"', () => {
    const result = diffSupavisorActivity(null, { connectedClients: 0, queries: 0, networkBytes: null }, true, true, HEALTHY_UPTIME, POLL, NOW)
    expect(result.unknown).toBe(true) // still the first reading
    expect(result.nextCounters).toEqual({ queries: 0, networkBytes: 0, lastReadAt: NOW.toISOString() })
  })
})

describe('readSupavisorUptimeSeconds', () => {
  it('reads the application uptime gauge, milliseconds converted to seconds', () => {
    const text = '# TYPE supavisor_prom_ex_application_uptime_milliseconds_count gauge\nsupavisor_prom_ex_application_uptime_milliseconds_count{az="nil"} 6018710\n'
    expect(readSupavisorUptimeSeconds(text)).toBeCloseTo(6018.71, 2)
  })

  it('null when the metric is not present at all', () => {
    expect(readSupavisorUptimeSeconds('# EOF\n')).toBeNull()
  })
})

describe('supavisorMetricsRecognized', () => {
  it('true once supavisor_tenants_active is declared, even right after a restart with zero tenants ever connected - confirmed in the VM', () => {
    expect(supavisorMetricsRecognized('# HELP supavisor_tenants_active The number of active tenants.\n# TYPE supavisor_tenants_active gauge\n# EOF\n')).toBe(true)
  })

  it('false when the pooler answers with something that does not declare it at all', () => {
    expect(supavisorMetricsRecognized('# EOF\n')).toBe(false)
    expect(supavisorMetricsRecognized('')).toBe(false)
  })

  it('a freshly restarted pooler\'s real cold dump - no per-tenant metrics declared yet, but still recognized', () => {
    expect(supavisorMetricsRecognized('# TYPE supavisor_prom_ex_beam_stats_process_count gauge\n# TYPE supavisor_tenants_active gauge\nsupavisor_tenants_active 0\n# EOF\n')).toBe(true)
  })
})

describe('isOwnContainer', () => {
  it('the project\'s own compose-labeled containers are never foreign', () => {
    expect(isOwnContainer({ name: 'acme-db', labels: { 'com.docker.compose.project': 'acme' } }, 'acme')).toBe(true)
  })

  it('a sibling project\'s own compose label does not make it ours', () => {
    expect(isOwnContainer({ name: 'other-db', labels: { 'com.docker.compose.project': 'other' } }, 'acme')).toBe(false)
  })

  it('any platform smbt.* label is the platform\'s own, regardless of its value', () => {
    expect(isOwnContainer({ name: 'smbt-relay-acme', labels: { 'smbt.relay': 'acme' } }, 'acme')).toBe(true)
    expect(isOwnContainer({ name: 'smbt-shared-gateway', labels: { 'smbt.gateway': '1' } }, 'acme')).toBe(true)
    expect(isOwnContainer({ name: 'smbt-mail-relay', labels: { 'smbt.mailrelay': '1' } }, 'acme')).toBe(true)
  })

  it('no matching label at all is foreign - another app\'s relay straight to <project>-db', () => {
    expect(isOwnContainer({ name: 'some-customer-relay', labels: {} }, 'acme')).toBe(false)
  })
})

describe('foreignContainers', () => {
  it('own containers, by label, are filtered out; everything else, running or stopped, is foreign', () => {
    const containers: InspectedContainer[] = [
      { name: 'acme-db', labels: { 'com.docker.compose.project': 'acme' } },
      { name: 'smbt-relay-acme', labels: { 'smbt.relay': 'acme' } },
      { name: 'some-customer-relay', labels: {} },
    ]
    expect(foreignContainers(containers, 'acme')).toEqual(['some-customer-relay'])
  })
})

/**
 * Real, unedited captures from the VM (specs/018's step-1 proof), run through the actual parsing
 * functions rather than hand-shaped text - closing the gap the coordinator pointed out: that
 * earlier fixtures were "shaped to match" what was seen by hand, which proves the signal is clean
 * but not that this code's own parser reads the real output correctly. Only file names were
 * changed; contents are untouched. See tests/fixtures/supavisor/.
 */
describe('real raw captures run through the real parsers', () => {
  const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures/supavisor', name), 'utf8')

  it('a real, full Envoy /stats dump (untouched hourproof): every one of its clusters reads quiet, and the real uptime parses', () => {
    const text = fixture('fx_gateway_untouched_hourproof.txt')
    const stats = parseEnvoyStats(text)
    expect(readServerUptimeSeconds(stats)).toBe(6136)
    const reading = readGatewayReading(stats, 'hourproof-1798735436996')
    for (const service of ['auth', 'rest', 'storage', 'realtime', 'functions'] as const) {
      expect(reading[service]).toEqual({ requestTotal: 0, requestsActive: 0, connectionsActive: 0 })
    }
  })

  it('a second real dump, captured moments later: the same project still reads quiet - only the admin connection\'s own counters moved, confirmed by the real file, not assumed', () => {
    const before = fixture('fx_gateway_untouched_hourproof.txt')
    const after = fixture('fx_gateway_usedonce_poolerproof.txt')
    const beforeReading = readGatewayReading(parseEnvoyStats(before), 'poolerproof-1798741435275')
    const afterReading = readGatewayReading(parseEnvoyStats(after), 'poolerproof-1798741435275')
    expect(afterReading).toEqual(beforeReading) // poolerproof's own role is pooler-only - no gateway request ever reached it between these two real captures
  })

  it('the pooler\'s real global /metrics, healthy: recognized, a real uptime parses, and a tenant that has never been queried is simply absent from it', () => {
    const text = fixture('fx_pooler_global_healthy.txt')
    expect(supavisorMetricsRecognized(text)).toBe(true)
    expect(readSupavisorUptimeSeconds(text)).toBeCloseTo(5528.585, 2)
    const stats = parsePrometheusMetrics(text)
    expect(findTenantMetric(stats, 'supavisor_client_queries_count', 'poolerproof-1798741435275')).toBeNull()
    expect(findTenantMetric(stats, 'supavisor_connections_active', 'poolerproof-1798741435275')).toBeNull()
  })

  it('a real per-tenant dump taken while a connection was genuinely open: the parser pulls the real live gauge out of it', () => {
    const text = fixture('fx_pooler_tenant_connectionopen_usageproof.txt')
    const stats = parsePrometheusMetrics(text)
    expect(findTenantMetric(stats, 'supavisor_connections_active', 'usageproof-1798732493535')).toBe(1)
  })

  it('the real per-tenant endpoint\'s bare answer - captured once for a tenant genuinely never seen, and once for one already quiet again after use: byte-for-byte identical, confirming neither is distinguishable from the other by this endpoint alone (why the real code no longer reads it)', () => {
    const neverSeen = fixture('fx_pooler_tenant_never_seen.txt')
    const quietAgain = fixture('fx_pooler_tenant_usedonce_usageproof.txt')
    expect(neverSeen).toBe(quietAgain)
    expect(supavisorMetricsRecognized(neverSeen)).toBe(false) // no catalog declared at all on this endpoint - recognition is only ever checked against the global dump
    expect(findTenantMetric(parsePrometheusMetrics(neverSeen), 'supavisor_client_queries_count', 'anything')).toBeNull()
  })
})
