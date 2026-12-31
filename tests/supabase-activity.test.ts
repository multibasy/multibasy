import { describe, expect, it } from 'vitest'
import {
  diffGatewayActivity,
  diffSupavisorActivity,
  findTenantMetric,
  foreignContainers,
  gatewayStatsFilter,
  type InspectedContainer,
  isOwnContainer,
  parseEnvoyStats,
  parsePrometheusMetrics,
  readGatewayReading,
  readServerUptimeSeconds,
} from '@/lib/supabase-activity'

describe('parseEnvoyStats', () => {
  it('reads key: value lines, ignores anything else', () => {
    const stats = parseEnvoyStats('cluster.acme-auth.upstream_rq_total: 42\nnot a stat line\ncluster.acme-auth.upstream_cx_active: 0\n')
    expect(stats.get('cluster.acme-auth.upstream_rq_total')).toBe(42)
    expect(stats.get('cluster.acme-auth.upstream_cx_active')).toBe(0)
    expect(stats.size).toBe(2)
  })
})

describe('gatewayStatsFilter', () => {
  it('is anchored to the full stat name, not a bare slug fragment', () => {
    const filter = gatewayStatsFilter('acme')
    expect(new RegExp(filter).test('cluster.acme-auth.upstream_rq_total')).toBe(true)
    // "acme2" must never match a filter built for "acme" - a substring slug is not this tenant.
    expect(new RegExp(filter).test('cluster.acme2-auth.upstream_rq_total')).toBe(false)
    expect(new RegExp(filter).test('cluster.acme-studio.upstream_rq_total')).toBe(false) // studio excluded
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
    const result = diffGatewayActivity(null, steadyReading(5), 3600, 180)
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(false)
    expect(result.nextCounters.requestTotal.auth).toBe(5)
  })

  it('an unchanged total across a whole pass is read as nothing happened', () => {
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 } }
    const result = diffGatewayActivity(previous, steadyReading(5), 3600, 180)
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: previous })
  })

  it('any change, even a drop (a counter reset), is read as activity - the generous direction', () => {
    const previous = { requestTotal: { auth: 50, rest: 5, storage: 5, realtime: 5, functions: 5 } }
    const result = diffGatewayActivity(previous, steadyReading(5), 3600, 180) // auth: 50 -> 5
    expect(result.used).toBe(true)
    expect(result.unknown).toBe(false)
  })

  it('an open connection or in-flight request counts as used even with an unchanged total', () => {
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 } }
    const reading = steadyReading(5)
    reading.realtime.connectionsActive = 1
    const result = diffGatewayActivity(previous, reading, 3600, 180)
    expect(result.used).toBe(true)
  })

  it('a restart since the last pass (uptime shorter than the interval) is unknown regardless of the counters', () => {
    const previous = { requestTotal: { auth: 50, rest: 50, storage: 50, realtime: 50, functions: 50 } }
    const result = diffGatewayActivity(previous, steadyReading(0), 60, 180) // every counter dropped to 0
    expect(result.unknown).toBe(true)
    expect(result.used).toBe(false)
    expect(result.reason).toMatch(/restarted/)
  })

  it('an unreadable admin API (uptime null) is unknown, and still stores whatever it saw', () => {
    const result = diffGatewayActivity(null, steadyReading(5), null, 180)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters.requestTotal.auth).toBe(5)
  })

  it('a missing counter for any one service is unknown for the whole pass, never partial', () => {
    const reading = steadyReading(5)
    delete (reading as Record<string, unknown>).rest
    const previous = { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 } }
    const result = diffGatewayActivity(previous, reading, 3600, 180)
    expect(result.unknown).toBe(true)
    expect(result.reason).toMatch(/missing/)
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
})

describe('diffSupavisorActivity', () => {
  it('an unreadable metrics endpoint is unknown and keeps the old counters', () => {
    const previous = { queries: 5, networkBytes: 100 }
    const result = diffSupavisorActivity(previous, { connectedClients: null, queries: null, networkBytes: null }, false)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters).toBe(previous)
  })

  it('a tenant never seen in the metrics (no entry) is unknown, not unused', () => {
    const result = diffSupavisorActivity(null, { connectedClients: null, queries: null, networkBytes: null }, true)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters).toBeNull()
  })

  it('first real reading is unknown, counters stored for the next pass', () => {
    const result = diffSupavisorActivity(null, { connectedClients: 0, queries: 10, networkBytes: 500 }, true)
    expect(result.unknown).toBe(true)
    expect(result.nextCounters).toEqual({ queries: 10, networkBytes: 500 })
  })

  it('unchanged cumulative counters and no live client: nothing happened', () => {
    const previous = { queries: 10, networkBytes: 500 }
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 10, networkBytes: 500 }, true)
    expect(result).toEqual({ used: false, unknown: false, reason: null, nextCounters: previous })
  })

  it('a live connected client counts as used even with unchanged cumulative counters', () => {
    const previous = { queries: 10, networkBytes: 500 }
    const result = diffSupavisorActivity(previous, { connectedClients: 1, queries: 10, networkBytes: 500 }, true)
    expect(result.used).toBe(true)
  })

  it('a cumulative counter that moved since the last pass counts as used even with no live client now', () => {
    const previous = { queries: 10, networkBytes: 500 }
    const result = diffSupavisorActivity(previous, { connectedClients: 0, queries: 11, networkBytes: 500 }, true)
    expect(result.used).toBe(true)
  })

  it('queries present but no network-byte line yet: treated as 0, not unknown - queries alone decides "ever seen"', () => {
    const result = diffSupavisorActivity(null, { connectedClients: 0, queries: 0, networkBytes: null }, true)
    expect(result.unknown).toBe(true) // still the first reading
    expect(result.nextCounters).toEqual({ queries: 0, networkBytes: 0 })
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

  it('no matching label at all is foreign - a webboxes.ai relay straight to <project>-db', () => {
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
