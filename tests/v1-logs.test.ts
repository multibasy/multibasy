import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/api-auth', () => ({}))

import { SOURCES, UNSUPPORTED, queryFor, recognise, window } from '@/lib/v1-logs'

// As @supabase/mcp-server-supabase 0.23.0 writes it, indentation and all.
const AUTH = `
        select id, timestamp, event_message, log_attributes['level'] as level, log_attributes['status'] as status, log_attributes['path'] as path, log_attributes['msg'] as msg, log_attributes['error'] as error
        from logs
        where source = 'auth_logs'
        order by timestamp desc
        limit 100
      `

describe('log queries', () => {
  it("knows the MCP server's own queries, whatever the spacing and the limit", () => {
    expect(recognise(AUTH)).toEqual({ source: 'auth_logs', limit: 100 })
    expect(recognise(`${queryFor('postgres_logs', 5)};`)).toEqual({ source: 'postgres_logs', limit: 5 })
    expect(recognise(queryFor('realtime_logs', 999999))).toEqual({ source: 'realtime_logs', limit: 1000 })
  })

  it.each([
    'select * from logs',
    'select distinct source from logs',
    AUTH.replace("'auth_logs'", "'auth_logs' and event_message like '%x%'"),
    AUTH.replace('desc', 'asc'),
    AUTH.replace('auth_logs', 'edge_logs'),
    `${AUTH} offset 5`,
    queryFor('auth_logs', 5).replace('limit 5', 'limit 0'),
  ])('refuses anything else: %s', (sql) => {
    expect(recognise(sql)).toBeNull()
  })

  it('says in the refusal what it does answer, in words that are recognised', () => {
    for (const source of Object.keys(SOURCES)) {
      expect(UNSUPPORTED).toContain(queryFor(source, 100))
    }
  })

  it('takes a window of a day at most, the last day when none is named', () => {
    const now = Date.parse('2026-12-30T12:00:00Z')
    expect(window(null, null, now)).toEqual({ since: '2026-12-29T12:00:00.000Z', until: '2026-12-30T12:00:00.000Z' })
    expect(() => window('2026-12-01T00:00:00Z', '2026-12-30T00:00:00Z')).toThrow()
    expect(() => window('yesterday', null)).toThrow()
  })

  it('fills only what a line says', () => {
    const line = { id: 'i', at: 't', severity: 'info' as const, text: 'not json' }
    expect(SOURCES.auth_logs.row(line)).toMatchObject({ level: null, path: null, event_message: 'not json' })
    expect(SOURCES.auth_logs.row({ ...line, text: '{"level":"info","status":200}' })).toMatchObject({ level: 'info', status: 200 })
    expect(SOURCES.postgres_logs.row({ ...line, text: 'x [1] ERROR:  no' })).toMatchObject({ error_severity: 'ERROR' })
  })
})
