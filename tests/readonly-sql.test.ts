/**
 * The read token's database connection against the real Postgres image.
 * Runs with PG_TEST=1 (needs docker): a container of its own, no published port.
 */
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BRIDGE_LABEL, READ_ONLY_ROLE, ReadOnlyLimit, generateTypes, readOnlyQuery, writeQuery, removeLeftoverBridges } from '@/lib/readonly-sql'

const IMAGE = process.env.PG_IMAGE ?? 'supabase/postgres:17.6.1.136'
const NAME = `mb-readonly-test-${process.pid}`
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
const admin = (sql: string) => docker(['exec', '-i', NAME, 'psql', '-h', '127.0.0.1', '-U', 'supabase_admin', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], sql).trim()
const read = (sql: string) => readOnlyQuery(NAME, 'postgres', sql)

describe.runIf(process.env.PG_TEST === '1')('the read-only SQL connection', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    docker(['run', '-d', '--rm', '--name', NAME, '--cpus', '2', '-e', 'POSTGRES_PASSWORD=test-only-password', IMAGE])
    for (let i = 0; ; i++) {
      try {
        // Ready for good only once the init scripts have run and the server has restarted.
        if (admin(`select 1 from pg_roles where rolname = '${READ_ONLY_ROLE}'`) === '1' && docker(['logs', NAME]).includes('PostgreSQL init process complete')) break
      } catch {}
      if (i > 90) throw new Error('database did not start')
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    admin(`
      create table public.notes(body text);
      insert into public.notes values ('kept');
      alter table public.notes enable row level security;
      create function public.wipe() returns void language sql security definer as 'delete from public.notes';
      create function public.make_admin() returns void language plpgsql security definer as $$ begin execute 'create role smuggled superuser'; end $$;
      create extension if not exists dblink;
      create sequence public.counter;
      create function public.bump() returns bigint language sql security definer as $$ select nextval('public.counter') $$;
      select vault.create_secret('plain-text-probe', 'probe');
    `)
  }, 180_000)
  afterAll(() => {
    try {
      docker(['rm', '-f', NAME])
    } catch {}
  })

  it('never restarts the database, however a call ends', async () => {
    const started = admin('select pg_postmaster_start_time()')
    await expect(read('select nonsense')).rejects.toThrow()
    await Promise.all([read('select 1'), read('select 2')])
    await new Promise((resolve) => setTimeout(resolve, 2000))
    expect(admin('select pg_postmaster_start_time()')).toBe(started)
    expect(docker(['logs', NAME])).not.toContain('terminating any other active server processes')
    expect(docker(['ps', '-q', '--filter', `network=container:${NAME}`]).trim()).toBe('')
  })

  it('signs in as the read-only role itself and reads every row', async () => {
    expect(await read('select current_user, session_user')).toEqual([{ current_user: READ_ONLY_ROLE, session_user: READ_ONLY_ROLE }])
    expect(await read('select body from public.notes')).toEqual([{ body: 'kept' }])
    expect((await read('select count(*)::int as n from auth.users'))[0].n).toBe(0)
  })

  it('carries a large result whole', async () => {
    const rows = await read("select n, repeat('x', 200) as pad from generate_series(1, 5000) n")
    expect(rows).toHaveLength(5000)
  })

  it.each([
    ['a write', "insert into public.notes values ('x')"],
    ['reset role then write', 'reset role; delete from public.notes'],
    ['set role', 'set role supabase_admin'],
    ['set role postgres', 'set role postgres'],
    ['set session authorization', 'set session authorization supabase_admin'],
    ['copy to a program', "copy (select 1) to program 'id'"],
    ['copy from a program', "copy public.notes from program 'id'"],
    ['a security definer function that writes', 'select public.wipe()'],
    ['a security definer function that makes a role', 'select public.make_admin()'],
    ['commit then write', 'commit; delete from public.notes'],
    ['dblink back in as an admin', "select * from dblink('host=127.0.0.1 user=supabase_admin dbname=postgres', 'select current_user') as t(u text)"],
    ['dblink back in as itself', `select dblink_exec('host=127.0.0.1 user=${READ_ONLY_ROLE} dbname=postgres', 'delete from public.notes')`],
    ['a file of the server', "select pg_read_file('/etc/passwd')"],
    ['a psql command', '\\! id'],
    ['a DO block that turns read-only off, then writes', 'do $$ begin set transaction_read_only = off; perform public.wipe(); end $$'],
    ['a DO block that turns read-only off, then advances a sequence', 'do $$ begin set transaction_read_only = off; perform public.bump(); end $$'],
    ['the vault in clear', 'select decrypted_secret from vault.decrypted_secrets'],
  ])('refuses %s', async (_what, sql) => {
    const error = await read(sql).then(() => null, (e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(ReadOnlyLimit) // refused by the database, not by a limit of ours
    expect(admin('select count(*) from public.notes')).toBe('1')
    expect(admin("select count(*) from pg_roles where rolname = 'smuggled'")).toBe('0')
  })

  it('leaves the sequence where it was', () => {
    expect(admin('select is_called from public.counter')).toBe('f')
  })

  it('shows the vault only as ciphertext', async () => {
    const rows = await read('select secret from vault.secrets')
    expect(JSON.stringify(rows)).not.toContain('plain-text-probe')
  })

  const bridges = () => docker(['ps', '-aq', '--filter', `label=${BRIDGE_LABEL}`, '--filter', `network=container:${NAME}`]).trim()
  const busy = () => admin(`select count(*) from pg_stat_activity where usename = '${READ_ONLY_ROLE}' and state = 'active'`)
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it.each([
    ['too many rows', 'select generate_series(1, 100000)', { rows: 100 }],
    ['too many bytes', "select repeat('x', 1000) from generate_series(1, 1000)", { bytes: 10_000 }],
    ['one enormous row', "select repeat('x', 3000000)", { bytes: 10_000 }],
  ])('stops reading at %s, and leaves no bridge', async (_what, sql, limits) => {
    await expect(readOnlyQuery(NAME, 'postgres', sql, { limits })).rejects.toMatchObject({ status: 413 })
    await later(1500)
    expect(bridges()).toBe('')
  })

  it('cancels in the database when the caller goes away', async () => {
    const caller = new AbortController()
    const result = expect(readOnlyQuery(NAME, 'postgres', 'select pg_sleep(25)', { signal: caller.signal })).rejects.toMatchObject({ status: 499 })
    await later(2000)
    expect(busy()).toBe('1')
    caller.abort()
    await result
    await later(2000)
    expect(busy()).toBe('0')
    expect(bridges()).toBe('')
  })

  it('takes only so many at once, per database and in all', async () => {
    const caller = new AbortController()
    const slow = [1, 2].map(() => readOnlyQuery(NAME, 'postgres', 'select pg_sleep(20)', { signal: caller.signal }).catch(() => undefined))
    await expect(read('select 1')).rejects.toMatchObject({ status: 429 })
    await expect(readOnlyQuery('another-database', 'postgres', 'select 1', { limits: { inAll: 2 } })).rejects.toMatchObject({ status: 429 })
    caller.abort()
    await Promise.all(slow)
    expect(await read('select 1 as one')).toEqual([{ one: 1 }])
  })

  it('does not wait for ever on a connection that no longer answers', async () => {
    const started = Date.now()
    const result = expect(readOnlyQuery(NAME, 'postgres', 'select pg_sleep(30)', { limits: { timeoutMs: 60_000, cleanupMs: 2_000 }, signal: AbortSignal.timeout(2_500) })).rejects.toMatchObject({ status: 499 })
    await later(1500)
    docker(['pause', NAME])
    try {
      await result
      expect(Date.now() - started).toBeLessThan(15_000)
    } finally {
      docker(['unpause', NAME])
    }
    await later(2000)
    expect(bridges()).toBe('')
  })

  it('removes a bridge left behind', async () => {
    docker(['run', '-d', '--name', `${NAME}-left`, '--label', BRIDGE_LABEL, '--network', `container:${NAME}`, '--entrypoint', 'sleep', IMAGE, '300'])
    expect(await removeLeftoverBridges()).toBeGreaterThan(0)
    expect(bridges()).toBe('')
  })

  it('writes for a full token as postgres, several statements, the last one answering', async () => {
    const write = (sql: string, values?: unknown[]) => writeQuery(NAME, 'postgres', sql, { values })
    expect(await write('select current_user')).toEqual([{ current_user: 'postgres' }])
    expect(await write('create table public.made(n int8, at timestamptz); insert into public.made values (7, now()); select n from public.made')).toEqual([{ n: 7 }])
    expect((await write('select at, n from public.made where n = $1', [7]))[0]).toMatchObject({ n: 7, at: expect.any(String) })
    expect(await write('select 1 as a; drop table public.made')).toEqual([])
  })

  it.each(['create role smuggled superuser', "copy (select 1) to program 'id'", "select * from dblink('host=127.0.0.1 user=supabase_admin dbname=postgres', 'select 1') as t(n int)", 'set role supabase_admin'])(
    'keeps a full token from the superuser: %s',
    async (sql) => {
      await expect(writeQuery(NAME, 'postgres', sql)).rejects.toThrow()
      expect(admin("select count(*) from pg_roles where rolname = 'smuggled'")).toBe('0')
    }
  )

  // These run, and change nothing that outlives the statement.
  it.each(['reset role', 'set transaction read write', 'set default_transaction_read_only = off', 'commit', 'rollback'])(
    'gives nothing more after %s',
    async (sql) => {
      await read(sql).catch(() => undefined)
      expect(await read('select current_user')).toEqual([{ current_user: READ_ONLY_ROLE }])
      await expect(read('delete from public.notes')).rejects.toThrow()
    }
  )
})

describe.runIf(process.env.PG_TEST === '1')('types from the database', { timeout: 120_000 }, () => {
  const name = `mb-types-test-${process.pid}`
  const META = process.env.META_IMAGE ?? 'supabase/postgres-meta:v0.99.0'
  beforeAll(async () => {
    docker(['run', '-d', '--rm', '--name', name, '--cpus', '2', '-e', 'POSTGRES_PASSWORD=test-only-password', IMAGE])
    for (let i = 0; ; i++) {
      try {
        if (docker(['logs', name]).includes('PostgreSQL init process complete')) {
          docker(['exec', name, 'psql', '-h', '127.0.0.1', '-U', 'supabase_admin', '-d', 'postgres', '-qc', 'create table public.shopping(item text)'])
          break
        }
      } catch {}
      if (i > 90) throw new Error('database did not start')
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }, 180_000)
  afterAll(() => {
    try {
      docker(['rm', '-f', name])
    } catch {}
  })

  it('are generated by one run of postgres-meta as the read-only role, which leaves nothing running', async () => {
    const types = await generateTypes(name, META, 'postgres', ['public'])
    expect(types).toContain('export type Database')
    expect(types).toContain('shopping')
    expect(docker(['ps', '-aq', '--filter', `network=container:${name}`]).trim()).toBe('')
  })
})
