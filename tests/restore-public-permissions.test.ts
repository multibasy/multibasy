/**
 * Permissions changed by hand on objects in `public` must hold after a restore.
 *
 * Runs with PG_TEST=1 (needs docker): two containers of its own, no published port.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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

import { createDatabaseBackup, restoreDatabaseBackup } from '@/lib/backup'
import { manifestPath, readManifest, writeManifest } from '@/lib/own-schemas'

const IMAGE = process.env.PG_IMAGE ?? 'supabase/postgres:17.6.1.136'
let SOURCE = ''
let TARGET = ''
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
const sql = (slug: string, query: string, user = 'postgres') =>
  docker(['exec', '-i', `${slug}-db`, 'psql', '-h', '127.0.0.1', '-U', user, '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], query).trim()

/** What the roles may do, as one comparable line each. */
const PERMISSIONS = `
  select r || ' table closed ' || has_table_privilege(r, 'public.closed', 'select') || ' ' || has_table_privilege(r, 'public.closed', 'insert')
  from unnest(array['anon', 'authenticated']) r
  union all
  select r || ' column open.hidden ' || has_column_privilege(r, 'public.open', 'hidden', 'select') from unnest(array['anon']) r
  union all
  select r || ' sequence ' || has_sequence_privilege(r, 'public.counter', 'usage') from unnest(array['anon']) r
  union all
  select r || ' function ' || has_function_privilege(r, 'public.internal()', 'execute') from unnest(array['anon', 'authenticated']) r
  union all
  select r || ' view ' || has_table_privilege(r, 'public.peek', 'select') from unnest(array['anon', 'authenticated']) r
  union all
  select 'guarded ' || relrowsecurity || ' ' || relforcerowsecurity || ' ' || has_table_privilege('anon', oid, 'select with grant option') from pg_class where oid = 'public.guarded'::regclass
  order by 1`

/** Names and values that would be psql commands if a line of the script could start with them. */
const bad = (n: number) => `x\n\\! touch /tmp/hostile${n}`
const HOSTILE = `
  create table public."${bad(1)}" ("${bad(2)}" text);
  insert into public."${bad(1)}" values (E'\\\\.\\n\\\\! touch /tmp/hostile3');
  comment on table public."${bad(1)}" is '${bad(4)}';
  alter table public."${bad(1)}" enable row level security;
  create policy "${bad(5)}" on public."${bad(1)}" using (true);
  create function public."${bad(6)}"() returns int language sql as 'select 1';
  grant select ("${bad(2)}") on public."${bad(1)}" to anon;
  create role "${bad(7)}" nologin;
  grant "${bad(7)}" to postgres with inherit true, set true;
  create schema "${bad(8)}";
  create table "${bad(8)}"."${bad(9)}" (n int);
  grant usage on schema "${bad(8)}" to "${bad(7)}";
  grant select on "${bad(8)}"."${bad(9)}" to "${bad(7)}";
  grant select on public."${bad(1)}" to "${bad(7)}";
  create table public.words (w text);
  insert into public.words values ('DROP POLICY IF EXISTS x ON public.y;');
  create function public.says() returns text language sql as $$ select 'DROP POLICY IF EXISTS x ON public.y;'::text $$;
  create function public.stamp2() returns trigger language plpgsql as 'begin return new; end';
  create trigger stamp2 before insert on public.words for each row execute function public.stamp2();
  create policy readers on public.words using (true);
`
const USERS = "select count(*) from auth.users"

const ran = (slug: string) => docker(['exec', `${slug}-db`, 'ls', '/tmp']).split('\n').filter((f) => f.startsWith('hostile'))

/** What something made after the restore gets. */
const later = (slug: string) =>
  sql(slug, `
    begin;
    create table public.later (n int);
    create function public.later_fn() returns int language sql as 'select 1';
    select has_table_privilege('anon', 'public.later', 'select') || ' ' || has_table_privilege('authenticated', 'public.later', 'select')
      || ' ' || has_function_privilege('anon', 'public.later_fn()', 'execute');
    rollback;`)

/** The image's own default privileges give anon everything; a project made by the platform gives it no rows. */
const AS_A_PROJECT = `
  alter default privileges in schema public revoke select, insert, update, delete on tables from anon, authenticated, service_role;
  alter default privileges in schema public revoke all on sequences from anon, authenticated, service_role;
  alter default privileges in schema public revoke all on functions from anon, authenticated, service_role;
`

describe.runIf(process.env.PG_TEST === '1').each([
  { kind: 'permissive', name: 'open', defaults: '' },
  { kind: "a project's", name: 'strict', defaults: AS_A_PROJECT },
])('permissions in public after a restore, with $kind default privileges', { timeout: 120_000 }, ({ name, defaults }) => {
  let cwd: string
  let backup: { id: string }
  let before: string
  let laterBefore: string

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET ??= 'a-test-installation-secret'
    cwd = process.cwd()
    SOURCE = `mb-perm-source-${name}-${process.pid}`
    TARGET = `mb-perm-target-${name}-${process.pid}`
    process.chdir(await fs.mkdtemp(path.join(os.tmpdir(), 'mb-perm-')))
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
      sql(slug, 'create table auth.identities (id uuid primary key); grant all on auth.identities to postgres;', 'supabase_admin')
    }
    for (const slug of [SOURCE, TARGET]) if (defaults) sql(slug, defaults)
    sql(SOURCE, `
      create table public.closed (body text);
      insert into public.closed values ('not for visitors');
      revoke all on public.closed from anon, authenticated;
      create table public.open (shown text, hidden text);
      revoke select on public.open from anon;
      grant select on public.open to authenticated;
      grant select (shown) on public.open to anon;
      create sequence public.counter;
      revoke all on sequence public.counter from anon;
      create function public.internal() returns int language sql security definer as 'select 1';
      revoke all on function public.internal() from public, anon, authenticated;
      create view public.peek as select body from public.closed;
      create view public.hole as select body as aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa from public.closed;
      revoke all on public.hole from anon, authenticated;
      create view public.shown as select body from public.closed;
      create view public.asks with (security_invoker = true) as select body from public.closed;
      revoke all on public.asks from anon;
      revoke all on public.shown from anon;
      grant select on public.shown to authenticated;
      revoke all on public.peek from anon, authenticated;
      create table public.guarded (n int);
      create policy own on public.guarded using (true);
      create function public.stamp() returns trigger language plpgsql as 'begin return new; end';
      create trigger stamp before insert on public.guarded for each row execute function public.stamp();
      revoke all on function public.stamp() from public, anon, authenticated;
      alter table public.guarded enable row level security;
      alter table public.guarded force row level security;
      grant select on public.guarded to anon with grant option;
      alter default privileges in schema public revoke all on tables from anon;
      alter default privileges in schema public revoke all on functions from anon;
      alter default privileges revoke execute on functions from public;
    `)
    sql(SOURCE, HOSTILE)
    before = sql(SOURCE, PERMISSIONS)
    laterBefore = later(SOURCE)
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

  it('starts with the objects closed', () => {
    expect(before.split('\n').filter((line) => !line.startsWith('guarded') && line.includes('true'))).toEqual([])
    expect(laterBefore).toBe(`false ${!defaults} false`)
  })

  it('hold when restored into a new project', async () => {
    await restoreDatabaseBackup(backup.id, { id: 't', slug: TARGET, status: 'active' })
    expect(sql(TARGET, PERMISSIONS).split('\n')).toEqual(before.split('\n'))
  })

  it('takes names and values that look like psql commands as what they are', () => {
    const value = `select "${bad(2)}" from public."${bad(1)}"`
    expect(sql(TARGET, value, 'supabase_admin')).toBe(sql(SOURCE, value, 'supabase_admin'))
    expect(sql(TARGET, value, 'supabase_admin')).toContain('touch /tmp/hostile3')
    expect(ran(TARGET)).toEqual([])
  })

  it('changes nothing when the saved file of such a backup is missing', async () => {
    const file = rows.get(backup.id)!.filePath as string
    const genuine = await fs.readFile(manifestPath(file))
    const hasRoles = rows.get(backup.id)!.hasRoles
    rows.get(backup.id)!.hasRoles = false
    await fs.rm(manifestPath(file))
    sql(TARGET, "insert into public.closed values ('written since')")
    await expect(restoreDatabaseBackup(backup.id, { id: 't', slug: TARGET, status: 'active' }, { overwrite: true })).rejects.toThrow(/that file is missing/)
    await fs.writeFile(manifestPath(file), genuine)
    rows.get(backup.id)!.hasRoles = hasRoles
    expect(sql(TARGET, 'select count(*) from public.closed', 'supabase_admin')).toBe('2')
  })

  it('hold for what is made after the restore', () => {
    expect(later(TARGET)).toBe(laterBefore)
  })

  it('leave nothing behind when they cannot be set', async () => {
    const file = rows.get(backup.id)!.filePath as string
    const genuine = await readManifest(file, rows.get(backup.id)!.sha256 as string)
    const broken = structuredClone(genuine!)
    broken.public!.objects.find((o) => o.name === 'public.open')!.acl.push(['anon', 'NO SUCH PRIVILEGE', false])
    const saved = await fs.readFile(manifestPath(file))
    await writeManifest(file, rows.get(backup.id)!.sha256 as string, broken)
    sql(TARGET, "insert into public.closed values ('written since'); grant select on public.closed to authenticated")
    const count = sql(TARGET, 'select count(*) from public.closed', 'supabase_admin')
    await expect(restoreDatabaseBackup(backup.id, { id: 't', slug: TARGET, status: 'active' }, { overwrite: true })).rejects.toThrow(/Nothing of .* was restored/)
    await fs.writeFile(manifestPath(file), saved)
    expect(sql(TARGET, 'select count(*) from public.closed', 'supabase_admin')).toBe(count)
    expect(sql(TARGET, "select has_table_privilege('anon', 'public.closed', 'select')")).toBe('f')
  })

  it('open nothing that only the target had', async () => {
    sql(TARGET, "create table public.extra (n int); revoke all on public.extra from anon, authenticated; alter table public.extra enable row level security")
    const state = "select relacl::text || relrowsecurity from pg_class where oid = 'public.extra'::regclass"
    const own = sql(TARGET, state)
    await restoreDatabaseBackup(backup.id, { id: 't', slug: TARGET, status: 'active' }, { overwrite: true })
    expect(sql(TARGET, state)).toBe(own)
    expect(sql(TARGET, PERMISSIONS).split('\n')).toEqual(before.split('\n'))
  })

  it('names the open tables after a backup that did not save them', async () => {
    const row = rows.get(backup.id)!
    const file = row.filePath as string
    const genuine = await fs.readFile(manifestPath(file))
    const older = (await readManifest(file, row.sha256 as string))!
    delete older.public
    await writeManifest(file, row.sha256 as string, older)
    row.hasPermissions = false
    // The earlier restores set the source's defaults here; a new project has its own.
    sql(TARGET, 'alter default privileges grant execute on functions to public')
    const done = await restoreDatabaseBackup(backup.id, { id: 't', slug: TARGET, status: 'active' }, { overwrite: true })
    await fs.writeFile(manifestPath(file), genuine)
    row.hasPermissions = true
    // A closed security definer function comes back callable, whatever the defaults say of tables.
    expect(done.openFunctions).toContain('public.internal()')
    expect(done.openTables).not.toContain('public.guarded')
    expect(done.openTables).not.toContain('public.asks')
    for (const reached of ['public.open', 'public.peek', 'public.shown']) {
      if (defaults) expect(done.openTables).not.toContain(reached)
      else expect(done.openTables).toContain(reached)
    }
    // And with the project's defaults the app has lost what it had.
    expect(sql(TARGET, "select has_table_privilege('authenticated', 'public.open', 'select')")).toBe(defaults ? 'f' : 't')
  })

  it('come back with a table that has been dropped since', async () => {
    sql(TARGET, 'drop table public.guarded')
    await restoreDatabaseBackup(backup.id, { id: 't', slug: TARGET, status: 'active' }, { overwrite: true })
    expect(sql(TARGET, "select count(*) from pg_policies where tablename = 'guarded'")).toBe('1')
    expect(sql(TARGET, PERMISSIONS).split('\n')).toEqual(before.split('\n'))
  })

  it('leave words that look like drops as they are', () => {
    for (const query of ['select w from public.words', 'select public.says()']) expect(sql(TARGET, query)).toBe('DROP POLICY IF EXISTS x ON public.y;')
  })

  it('keeps the end users when an uploaded file fails, also one that ends the transaction itself', async () => {
    const own = rows.get(backup.id)!
    const file = await fs.readFile(own.filePath as string)
    // A view's definition is stored as text: the same length of other text in its place.
    const hole = 'a'.repeat(40)
    const at = file.indexOf(`AS ${hole}`)
    expect(at).toBeGreaterThan(0)
    const upload = async (name: string, text: string) => {
      const bytes = Buffer.from(file)
      bytes.write(`AS ${text}`.padEnd(3 + hole.length), at, 'latin1')
      await fs.writeFile(name, bytes)
      rows.set(name, { ...own, id: name, filePath: path.resolve(name), sha256: createHash('sha256').update(bytes).digest('hex'), hasRoles: false, hasPermissions: false })
      return name
    }
    sql(TARGET, "insert into auth.users (id, email) values (gen_random_uuid(), 'kept@example.test') on conflict do nothing", 'supabase_admin')
    const users = sql(TARGET, USERS, 'supabase_admin')
    expect(users).not.toBe('0')
    const into = { id: 't', slug: TARGET, status: 'active' }

    await expect(restoreDatabaseBackup(await upload('fails.dump', 'b from public.closed; select 1/0;'), into, { overwrite: true })).rejects.toThrow(/^Nothing of /)
    expect(sql(TARGET, USERS, 'supabase_admin')).toBe(users)

    await expect(restoreDatabaseBackup(await upload('commits.dump', 'b from public.closed;commit;select 1/0;'), into, { overwrite: true })).rejects.toThrow(/part of it may be in/)
  })

  it('takes an upload of the same dump over a project whose table was dropped', async () => {
    const own = rows.get(backup.id)!
    await fs.writeFile('same.dump', await fs.readFile(own.filePath as string))
    rows.set('same', { ...own, id: 'same', filePath: path.resolve('same.dump'), hasRoles: false, hasPermissions: false })
    sql(TARGET, 'drop table if exists public.words', 'supabase_admin')
    await restoreDatabaseBackup('same', { id: 't', slug: TARGET, status: 'active' }, { overwrite: true })
    expect(sql(TARGET, 'select count(*) from public.words', 'supabase_admin')).toBe('1')
  })

  it('hold when restored over the same project', async () => {
    sql(SOURCE, 'grant all on public.closed, public.peek to anon; grant execute on function public.internal() to public; alter table public.guarded disable row level security')
    await restoreDatabaseBackup(backup.id, { id: 's', slug: SOURCE, status: 'active' }, { overwrite: true })
    expect(sql(SOURCE, PERMISSIONS).split('\n')).toEqual(before.split('\n'))
  })
})
