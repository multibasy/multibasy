/**
 * The read token's database connection against the real Postgres image.
 * Runs with PG_TEST=1 (needs docker): a container of its own, no published port.
 */
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { READ_ONLY_ROLE, readOnlyQuery } from '@/lib/readonly-sql'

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
    await Promise.all([read('select 1'), read('select 2'), read('select 3')])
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
  ])('refuses %s', async (_what, sql) => {
    await expect(read(sql)).rejects.toThrow()
    expect(admin('select count(*) from public.notes')).toBe('1')
    expect(admin("select count(*) from pg_roles where rolname = 'smuggled'")).toBe('0')
  })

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
