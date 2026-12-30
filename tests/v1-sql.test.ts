import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ read: [] as string[], write: [] as string[], allowed: true }))

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/api-auth', () => ({}))
vi.mock('@/lib/access-tokens', async (original) => ({
  ...(await original<typeof import('@/lib/access-tokens')>()),
  tokenProject: async () => ({ slug: 'p-1', envVars: [{ key: 'POSTGRES_DB', value: 'app' }] }),
  tokenAllows: async () => calls.allowed,
}))
vi.mock('@/lib/readonly-sql', async (original) => ({
  ...(await original<typeof import('@/lib/readonly-sql')>()),
  readOnlyQuery: async (_c: string, _d: string, sql: string) => (calls.read.push(sql), []),
  writeQuery: async (_c: string, _d: string, sql: string) => (calls.write.push(sql), []),
}))

import type { TokenActor } from '@/lib/access-tokens'
import { applyMigration, migrationVersion, runSql, sqlFailure } from '@/lib/v1-sql'

const actor = (access: 'read' | 'full') => ({ access }) as TokenActor
const signal = new AbortController().signal

beforeEach(() => Object.assign(calls, { read: [], write: [], allowed: true }))

describe("a token's SQL", () => {
  it('of a read token is read-only whatever the request says', async () => {
    await runSql(actor('read'), 'ref', { query: 'delete from t', read_only: false }, signal)
    expect(calls).toMatchObject({ read: ['delete from t'], write: [] })
  })

  it('of a full token writes, unless it asks to only read or its person may no longer', async () => {
    await runSql(actor('full'), 'ref', { query: 'a' }, signal)
    await runSql(actor('full'), 'ref', { query: 'b', read_only: true }, signal)
    calls.allowed = false
    await runSql(actor('full'), 'ref', { query: 'c' }, signal)
    expect(calls).toMatchObject({ write: ['a'], read: ['b', 'c'] })
  })

  it('needs a query, and a read token applies no migration', async () => {
    await expect(runSql(actor('full'), 'ref', {}, signal)).rejects.toMatchObject({ status: 400 })
    await expect(applyMigration(actor('read'), 'ref', { name: 'x', query: 'select 1' }, signal)).rejects.toMatchObject({ status: 403 })
  })

  it("gives the database's words to the caller and nothing of a failure of our own", () => {
    expect(sqlFailure('p', { severity: 'ERROR', code: '42P01', message: 'relation "x" does not exist' }).message).toContain('relation "x" does not exist')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const own = sqlFailure('p', new Error('docker said secret things'))
    expect(own.status).toBe(503)
    expect(own.message + JSON.stringify(logged.mock.calls)).not.toContain('secret things')
    logged.mockRestore()
  })

  it('numbers a migration as the CLI does', () => {
    expect(migrationVersion(new Date('2026-12-30T09:08:07.123Z'))).toBe('20261230090807')
  })
})
