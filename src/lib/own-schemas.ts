/**
 * The schemas and roles a user or an application made in a project's database, and what a backup
 * needs to bring them back: the roles with their password hashes, memberships, owners and grants.
 *
 * None of that is in a `pg_dump`, so the panel writes it beside the dump, in a file only it can make:
 * it is signed with a key derived from the installation's secret and tied to the dump's checksum.
 * A dump that somebody uploads has no such file, and so can never create a login or a grant.
 */

import { createHash, createHmac, timingSafeEqual } from 'crypto'
import { promises as fs } from 'fs'
import { spawn } from 'child_process'
import { PINNED_SEARCH_PATH } from './pinned-search-path'
import { PUBLIC_PERMISSIONS_JSON, type PublicPermissions } from './public-permissions'

/** Schemas the platform image, its services and their extensions own. Everything else is the project's. */
export const NOT_OWN_SCHEMAS = [
  'public', 'information_schema', 'auth', 'storage', 'extensions', 'graphql', 'graphql_public', 'realtime', '_realtime',
  'vault', 'pgbouncer', 'pgsodium', 'pgsodium_masks', 'net', 'cron', 'supabase_functions', '_analytics', '_supavisor',
]

/** Roles the platform has. `pg_*` and `supabase_*` are left out by pattern. */
export const PLATFORM_ROLES = ['postgres', 'anon', 'authenticated', 'authenticator', 'service_role', 'dashboard_user', 'pgbouncer', 'pgsodium_keyholder', 'pgsodium_keyiduser', 'pgsodium_keymaker']

export function isPlatformRole(name: string): boolean {
  return PLATFORM_ROLES.includes(name) || /^(pg_|supabase_)/.test(name)
}

export interface OwnRole {
  name: string
  login: boolean
  connectionLimit: number
  /** The stored hash (SCRAM or md5), never a password. */
  password: string | null
}

export interface OwnObjects {
  schemas: string[]
  roles: OwnRole[]
  /** [role, the member it is granted to]. */
  members: [string, string][]
  /** [extension, its schema]. */
  extensions: [string, string][]
  /** Grants, then owners, written by the database itself with its own quoting. */
  statements: string[]
  /** Missing in a backup made before these were saved. */
  public?: PublicPermissions
}

const list = (names: string[]) => names.map((n) => `'${n}'`).join(', ')

export const CAPTURE_QUERY = `with
own as (select oid, nspname, nspowner, nspacl from pg_namespace n
  where nspname !~ '^pg_' and nspname not in (${list(NOT_OWN_SCHEMAS)})
    and not exists (select 1 from pg_depend d where d.classid = 'pg_namespace'::regclass and d.objid = n.oid and d.deptype = 'e')),
made as (select oid, rolname, rolcanlogin, rolconnlimit, rolpassword from pg_authid
  where rolname !~ '^(pg_|supabase_)' and rolname not in (${list(PLATFORM_ROLES)})),
-- What can carry an owner or a grant; below, only in the project's own schemas and in public.
objects as (
  select 1 as stage, 'schema' as kind, quote_ident(nspname) as name, oid as space, nspowner as owner, nspacl as acl, false as linked, null::text as col
    from pg_namespace where nspname in ('public', 'extensions') or oid in (select oid from own)
  union all
  select 2, case c.relkind when 'S' then 'sequence' when 'v' then 'view' when 'm' then 'materialized view' when 'f' then 'foreign table' else 'table' end,
      c.oid::regclass::text, c.relnamespace, c.relowner, c.relacl,
      exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a', 'i')), null
    from pg_class c where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
  union all
  select 3, 'routine', p.oid::regprocedure::text, p.pronamespace, p.proowner, p.proacl, false, null from pg_proc p
    where not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  union all
  select 4, 'type', t.oid::regtype::text, t.typnamespace, t.typowner, t.typacl, false, null from pg_type t
    where (t.typtype in ('e', 'd', 'r') or (t.typtype = 'c' and exists (select 1 from pg_class c where c.oid = t.typrelid and c.relkind = 'c')))
      and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e')
  union all
  select 5, 'column', c.oid::regclass::text, c.relnamespace, c.relowner, a.attacl, false, quote_ident(a.attname)
    from pg_attribute a join pg_class c on c.oid = a.attrelid where a.attacl is not null and not a.attisdropped
),
-- A table's own word in GRANT and REVOKE.
worded as (select o.*, case when kind in ('view', 'materialized view', 'foreign table', 'column') then 'table' else kind end as word,
    space in (select oid from own) as ours from objects o
  -- The platform's schemas keep their own grants; postgres could not give them anyway.
  where o.kind = 'schema' or o.space in (select oid from own) or o.space = 'public'::regnamespace),
-- What PUBLIC has by default on a new routine or type has to be taken away first where it was taken away here.
closed as (
  select stage, 0 as turn, format('revoke all on %s %s from public', word, name) as statement from worded
    where ours and acl is not null and kind in ('routine', 'type')
),
granted as (
  select o.stage, 1 as turn, format('grant %s %s on %s %s to %s%s', x.privilege_type,
      case when o.col is null then '' else '(' || o.col || ')' end, o.word, o.name,
      case when x.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(x.grantee)) end,
      case when x.is_grantable then ' with grant option' else '' end) as statement
    from worded o, lateral aclexplode(o.acl) x
    where x.grantee <> o.owner and (o.ours or x.grantee in (select oid from made))
),
defaults as (
  select 6 as stage, 1 as turn, format('alter default privileges for role %I%s grant %s on %s to %s', pg_get_userbyid(a.defaclrole),
      case when a.defaclnamespace = 0 then '' else ' in schema ' || quote_ident((select nspname from pg_namespace where oid = a.defaclnamespace)) end,
      x.privilege_type, case a.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' else 'schemas' end,
      case when x.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(x.grantee)) end) as statement
    from pg_default_acl a, lateral aclexplode(a.defaclacl) x
    where x.grantee <> a.defaclrole
      and (a.defaclrole in (select oid from made) or (a.defaclrole = 'postgres'::regrole and a.defaclnamespace in (select oid from own)))
),
-- Owners last. The new owner of an object needs CREATE on its schema while it is handed over.
owned as (
  select o.stage + 10 as stage, t.turn, t.statement from worded o
    join made m on m.oid = o.owner
    join pg_namespace n on n.oid = o.space,
    lateral (values
      (0, case when o.kind <> 'schema' and not has_schema_privilege(m.oid, n.oid, 'CREATE') then format('grant create on schema %I to %I', n.nspname, m.rolname) end),
      (1, format('alter %s %s owner to %I', o.kind, o.name, m.rolname)),
      (2, case when o.kind <> 'schema' and not has_schema_privilege(m.oid, n.oid, 'CREATE') then format('revoke create on schema %I from %I', n.nspname, m.rolname) end)
    ) t(turn, statement)
    where o.kind <> 'column' and not o.linked and t.statement is not null
)
select json_build_object(
  'schemas', (select coalesce(json_agg(nspname order by nspname), '[]') from own),
  'roles', (select coalesce(json_agg(json_build_object('name', rolname, 'login', rolcanlogin, 'connectionLimit', rolconnlimit, 'password', rolpassword) order by rolname), '[]') from made),
  'members', (select coalesce(json_agg(json_build_array(r.rolname, u.rolname) order by r.rolname, u.rolname), '[]')
    from pg_auth_members a join made r on r.oid = a.roleid join pg_authid u on u.oid = a.member
    where u.oid in (select oid from made) or u.rolname = 'authenticator'),
  'extensions', (select coalesce(json_agg(json_build_array(e.extname, n.nspname) order by e.extname), '[]')
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname <> 'plpgsql'),
  'statements', (select coalesce(json_agg(statement order by stage, turn, statement), '[]') from (
    select * from closed union all select * from granted union all select * from defaults union all select * from owned) s),
  'public', ${PUBLIC_PERMISSIONS_JSON}
)`

export function manifestPath(dumpPath: string): string {
  return `${dumpPath}.roles.json`
}

function key(): Buffer {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || process.env.SERVICE_PASSWORD_NEXTAUTHSECRET
  if (!secret) throw new Error('No installation secret: set NEXTAUTH_SECRET')
  return createHash('sha256').update(`backup-manifest\0${secret}`).digest()
}

const sign = (body: string) => createHmac('sha256', key()).update(body).digest('hex')

export async function writeManifest(dumpPath: string, dumpSha256: string, objects: OwnObjects): Promise<void> {
  const body = JSON.stringify({ version: 1, dumpSha256, ...objects })
  await fs.writeFile(manifestPath(dumpPath), JSON.stringify({ body, signature: sign(body) }), { mode: 0o600 })
}

/**
 * What the panel wrote beside this dump, or null when there is nothing (an upload, or a backup from
 * before). Throws when the file or the dump is not what the panel signed.
 */
export async function readManifest(dumpPath: string, dumpSha256: string): Promise<OwnObjects | null> {
  let text: string
  try {
    text = await fs.readFile(manifestPath(dumpPath), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const refuse = () => {
    throw new Error(
      'The roles and grants saved with this backup do not match what this panel wrote, so nothing was restored. ' +
        'To restore the data without them, download the backup and upload it as an import.'
    )
  }
  let body = ''
  let signature = Buffer.alloc(0)
  try {
    const file = JSON.parse(text) as { body: string; signature: string }
    body = file.body
    signature = Buffer.from(file.signature, 'hex')
  } catch {
    refuse()
  }
  const expected = Buffer.from(sign(body), 'hex')
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) refuse()
  const manifest = JSON.parse(body) as OwnObjects & { dumpSha256: string }
  if (manifest.dumpSha256 !== dumpSha256) refuse()
  return manifest
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`

/** Create the roles that are missing. A role the target already has is left as it is. */
export function rolesSql(objects: OwnObjects): string {
  const out: string[] = []
  for (const role of objects.roles) {
    if (isPlatformRole(role.name)) continue
    // Created without a word about attributes: none beyond the two set below.
    const set = [role.login ? 'login' : 'nologin', `connection limit ${Math.trunc(role.connectionLimit)}`]
    if (role.password) set.push(`password ${literal(role.password)}`)
    out.push(
      `select not exists (select 1 from pg_roles where rolname = ${literal(role.name)}) as missing \\gset`,
      '\\if :missing',
      `create role ${ident(role.name)};`,
      `alter role ${ident(role.name)} ${set.join(' ')};`,
      // Without this `postgres` cannot hand anything over to the role.
      `grant ${ident(role.name)} to postgres with inherit true, set true;`,
      '\\endif'
    )
  }
  const made = new Set(objects.roles.map((r) => r.name).filter((n) => !isPlatformRole(n)))
  for (const [role, member] of objects.members) {
    if (made.has(role) && (made.has(member) || member === 'authenticator')) out.push(`grant ${ident(role)} to ${ident(member)};`)
  }
  for (const [extension, schema] of objects.extensions) {
    out.push(
      `select exists (select 1 from pg_namespace where nspname = ${literal(schema)}) as there \\gset`,
      '\\if :there',
      `create extension if not exists ${ident(extension)} with schema ${ident(schema)};`,
      '\\endif'
    )
  }
  return out.join('\n')
}

/**
 * Run SQL in a project's database, given on stdin so that no hash shows in a process list.
 * `postgres` is not a superuser; only reading the password hashes needs `supabase_admin`.
 */
export function tenantSql(container: string, database: string, user: 'postgres' | 'supabase_admin', sql: string): Promise<string> {
  const args = ['exec', '-i', ...PINNED_SEARCH_PATH, container, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-U', user, '-d', database, '-f', '-']
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args)
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.replace(/(SCRAM-SHA-256\$|md5[0-9a-f]{8})[^'\s]*/g, '[hash]').slice(-600) || `psql exit ${code}`))))
    child.stdin.on('error', () => undefined)
    child.stdin.end(sql)
  })
}
