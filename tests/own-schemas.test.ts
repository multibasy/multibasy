/**
 * A backup brings back the schemas and roles a project made itself, against the real Postgres image.
 * Runs with PG_TEST=1 (needs docker): two containers of its own, no published port.
 */
import { execFileSync } from 'child_process'
import { promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const rows = new Map<string, Record<string, unknown>>()
vi.mock('@/lib/db', () => ({
  prisma: {
    projectBackup: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `b${rows.size + 1}`, createdAt: new Date(), ...data }
        rows.set(row.id as string, row)
        return row
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(rows.get(where.id)!, data),
      findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null,
    },
  },
}))

import { createDatabaseBackup, importDatabaseBackup, restoreDatabaseBackup } from '@/lib/backup'
import { manifestPath } from '@/lib/own-schemas'

const IMAGE = process.env.PG_IMAGE ?? 'supabase/postgres:17.6.1.136'
const SOURCE = `mb-own-source-${process.pid}`
const TARGET = `mb-own-target-${process.pid}`
const PASSWORD = 'an-application-password'
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
const sql = (slug: string, query: string, user = 'postgres') =>
  docker(['exec', '-i', `${slug}-db`, 'psql', '-h', '127.0.0.1', '-U', user, '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], query).trim()
/** As an application would: over the network, with its password. */
const login = (slug: string, role: string, query: string) =>
  docker(['exec', '-e', `PGPASSWORD=${PASSWORD}`, `${slug}-db`, 'sh', '-c', `psql -h "$(hostname -i | cut -d' ' -f1)" -U ${role} -d postgres -qAtc "${query}"`]).trim()
const target = { id: 't', slug: TARGET, status: 'active' }

describe.runIf(process.env.PG_TEST === '1')('a backup of own schemas and roles', { timeout: 120_000 }, () => {
  let cwd: string
  let work: string
  let backup: { id: string }

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET ??= 'a-test-installation-secret'
    cwd = process.cwd()
    work = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-own-'))
    process.chdir(work)
    for (const slug of [SOURCE, TARGET]) {
      docker(['run', '-d', '--rm', '--name', `${slug}-db`, '--cpus', '2', '-e', 'POSTGRES_PASSWORD=test-only-password', IMAGE])
    }
    for (const slug of [SOURCE, TARGET]) {
      for (let i = 0; ; i++) {
        try {
          if (docker(['logs', `${slug}-db`]).includes('PostgreSQL init process complete') && sql(slug, 'select 1') === '1') break
        } catch {}
        if (i > 120) throw new Error('database did not start')
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
    // The auth service makes this table in a real project; a restore of end users needs it.
    for (const slug of [SOURCE, TARGET]) sql(slug, 'create table auth.identities (id uuid primary key); grant all on auth.identities to postgres;', 'supabase_admin')
    sql(SOURCE, `
      create role box_app login password '${PASSWORD}' connection limit 7;
      create role box_reader nologin;
      grant box_app to postgres with inherit true, set true;
      grant box_reader to box_app;
      create schema box_1 authorization box_app;
      grant usage on schema box_1 to box_reader;
      create type box_1.state as enum ('new', 'done');
      create table box_1.items (id serial primary key, body text, state box_1.state default 'new');
      insert into box_1.items (body) values ('one'), ('two');
      alter table box_1.items owner to box_app;
      grant select (body) on box_1.items to box_reader;
      create function box_1.secret() returns int language sql security definer as 'select 1';
      revoke all on function box_1.secret() from public;
      alter type box_1.state owner to box_app;
      create table public.notes (body text);
      insert into public.notes values ('kept');
      grant select on public.notes to box_app;
      -- What the role's later tables are to carry, in its schema and everywhere.
      alter default privileges for role box_app in schema box_1 grant select on tables to box_reader;
      alter default privileges for role box_app grant execute on functions to box_reader;
      -- A schema nobody granted to postgres, as an administrator may leave one.
      create schema private_of_app authorization box_app;
    `)
    sql(SOURCE, 'create table private_of_app.t (n int); insert into private_of_app.t values (5); alter table private_of_app.t owner to box_app;', 'supabase_admin')
    // What an application does to reach its own role over the API.
    sql(SOURCE, 'grant box_reader to authenticator')
    backup = await createDatabaseBackup({ id: 's', slug: SOURCE })
  }, 400_000)

  afterAll(() => {
    process.chdir(cwd)
    for (const slug of [SOURCE, TARGET]) {
      try {
        docker(['rm', '-f', `${slug}-db`])
      } catch {}
    }
  })

  const file = () => rows.get(backup.id)!.filePath as string

  it('keeps the saved roles from others, and holds no password', async () => {
    const stat = await fs.stat(manifestPath(file()))
    expect(stat.mode & 0o077).toBe(0)
    expect(await fs.readFile(manifestPath(file()), 'utf8')).not.toContain(PASSWORD)
  })

  it('refuses saved roles that were changed, before touching anything', async () => {
    const good = await fs.readFile(manifestPath(file()), 'utf8')
    await fs.writeFile(manifestPath(file()), good.replace('box_reader', 'box_intrud'))
    await expect(restoreDatabaseBackup(backup.id, target)).rejects.toThrow(/do not match/)
    expect(sql(TARGET, "select count(*) from pg_roles where rolname like 'box%'")).toBe('0')
    await fs.writeFile(manifestPath(file()), good)
  })

  it('refuses a changed dump, before touching anything', async () => {
    const good = await fs.readFile(file())
    await fs.appendFile(file(), 'x')
    await expect(restoreDatabaseBackup(backup.id, target)).rejects.toThrow(/do not match/)
    await fs.writeFile(file(), good)
  })

  it('creates no role from an upload of the same dump', async () => {
    const bytes = await fs.readFile(file())
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const upload = await importDatabaseBackup({ id: 't', slug: TARGET }, new Blob([bytes]).stream())
    await restoreDatabaseBackup(upload.id, target)
    expect(sql(TARGET, "select count(*) from pg_roles where rolname like 'box%'")).toBe('0')
    expect(sql(TARGET, 'select count(*) from box_1.items', 'supabase_admin')).toBe('2')
    sql(TARGET, 'drop schema box_1 cascade; drop schema private_of_app cascade; drop table public.notes', 'supabase_admin')
  })

  it('restores into a fresh project: the role logs in, rows are equal, nothing more is allowed', async () => {
    await restoreDatabaseBackup(backup.id, target)
    expect(login(TARGET, 'box_app', 'select string_agg(body, chr(44) order by id) from box_1.items')).toBe('one,two')
    expect(login(TARGET, 'box_app', 'select n from private_of_app.t')).toBe('5')
    expect(login(TARGET, 'box_app', 'select body from public.notes')).toBe('kept')
    // The sequence followed its table, and its value the rows.
    expect(login(TARGET, 'box_app', "insert into box_1.items (body) values ('three') returning id")).toBe('3')
    const what = `select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin, rolconnlimit from pg_roles where rolname = 'box_app'`
    expect(sql(TARGET, what)).toBe('f|f|f|f|f|t|7')
    expect(sql(TARGET, "select pg_has_role('box_app', 'box_reader', 'member'), pg_has_role('authenticator', 'box_reader', 'member')")).toBe('t|t')
    expect(sql(TARGET, "select has_column_privilege('box_reader', 'box_1.items', 'body', 'select'), has_column_privilege('box_reader', 'box_1.items', 'id', 'select')")).toBe('t|f')
    expect(sql(TARGET, "select has_function_privilege('anon', 'box_1.secret()', 'execute')")).toBe('f')
    const owners = `select string_agg(c.relname || ':' || c.relowner::regrole, ' ' order by c.relname) from pg_class c where c.relnamespace = 'box_1'::regnamespace and c.relkind in ('r','S')`
    expect(sql(TARGET, owners)).toBe(sql(SOURCE, owners))
  })

  it('gives what the role makes later the same default privileges', async () => {
    login(TARGET, 'box_app', 'create table box_1.later (n int)')
    expect(sql(TARGET, "select has_table_privilege('box_reader', 'box_1.later', 'select')")).toBe('t')
    const defaults = `select string_agg(coalesce(n.nspname, '*') || ':' || d.defaclobjtype::text || ':' || d.defaclacl::text, ' ' order by d.defaclobjtype::text, coalesce(n.nspname, '*')) from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace where d.defaclrole = 'box_app'::regrole`
    expect(sql(TARGET, defaults)).toBe(sql(SOURCE, defaults))
    login(TARGET, 'box_app', 'drop table box_1.later')
  })

  it('says so when the saved roles of a backup are gone, and restores nothing', async () => {
    const saved = await fs.readFile(manifestPath(file()))
    await fs.rm(manifestPath(file()))
    await expect(restoreDatabaseBackup(backup.id, target, { overwrite: true })).rejects.toThrow(/that file is missing/)
    await fs.writeFile(manifestPath(file()), saved, { mode: 0o600 })
  })

  it('ends as failed when the roles cannot be saved', async () => {
    const write = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('no space left on device'))
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await expect(createDatabaseBackup({ id: 's', slug: SOURCE })).rejects.toThrow(/Could not save the roles/)
    write.mockRestore()
    const last = [...rows.values()].at(-1)!
    expect(last.status).toBe('failed')
    await expect(fs.stat(last.filePath as string)).rejects.toThrow()
  })

  it('asks before replacing tables of an own schema, and restores again with overwrite', async () => {
    sql(TARGET, 'drop table public.notes', 'supabase_admin')
    // Something newer than the backup, as an application would have made it.
    login(TARGET, 'box_app', 'create table box_1.newer (n int)')
    await expect(restoreDatabaseBackup(backup.id, target)).rejects.toThrow(/of its own/)
    await restoreDatabaseBackup(backup.id, target, { overwrite: true })
    expect(login(TARGET, 'box_app', 'select count(*) from box_1.items')).toBe('2')
    // It stays, as a newer table in public does.
    expect(login(TARGET, 'box_app', 'select count(*) from box_1.newer')).toBe('0')
  })
})
