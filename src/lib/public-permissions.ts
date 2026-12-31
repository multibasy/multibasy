/**
 * Who may do what in `public`. `pg_dump --no-acl` leaves it out and a restored object gets the
 * target's default privileges, so a backup saves it in the signed file beside the dump and a
 * restore sets exactly that, in the same transaction as the data.
 */

export interface PublicPermissions {
  /** `acl` holds [grantee or 'public', privilege, with grant option]; the owner is left out. */
  objects: { kind: 'schema' | 'table' | 'sequence' | 'routine'; name: string; rls: boolean | null; force: boolean | null; acl: [string, string, boolean][] }[]
  columns: { table: string; column: string; acl: [string, string, boolean][] }[]
  /** One per row of pg_default_acl; `space` is '' for the entries of all schemas. */
  defaults: { role: string; space: '' | 'public'; type: string; acl: [string, string, boolean][] }[]
}

const entries = (acl: string, owner: string) => `(select coalesce(json_agg(json_build_array(
    case when x.grantee = 0 then 'public' else pg_get_userbyid(x.grantee) end, x.privilege_type, x.is_grantable)), '[]')
  from aclexplode(${acl}) x where x.grantee <> ${owner})`

const ownObject = (catalog: string, oid: string) =>
  `not exists (select 1 from pg_depend d where d.classid = '${catalog}'::regclass and d.objid = ${oid} and d.deptype = 'e')`

/** A JSON expression for the capture query. Names are qualified under the pinned search path. */
export const PUBLIC_PERMISSIONS_JSON = `json_build_object(
  'objects', (select coalesce(json_agg(o), '[]') from (
    select 'schema' as kind, 'public' as name, null::boolean as rls, null::boolean as force,
        ${entries("coalesce(n.nspacl, acldefault('n', n.nspowner))", 'n.nspowner')} as acl
      from pg_namespace n where n.nspname = 'public'
    union all
    select case c.relkind when 'S' then 'sequence' else 'table' end, c.oid::regclass::text,
        case when c.relkind in ('r', 'p') then c.relrowsecurity end, case when c.relkind in ('r', 'p') then c.relforcerowsecurity end,
        ${entries(`coalesce(c.relacl, acldefault((case c.relkind when 'S' then 's' else 'r' end)::"char", c.relowner))`, 'c.relowner')}
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and ${ownObject('pg_class', 'c.oid')}
    union all
    select 'routine', p.oid::regprocedure::text, null, null, ${entries("coalesce(p.proacl, acldefault('f', p.proowner))", 'p.proowner')}
      from pg_proc p where p.pronamespace = 'public'::regnamespace and ${ownObject('pg_proc', 'p.oid')}
  ) o),
  'columns', (select coalesce(json_agg(json_build_object('table', c.oid::regclass::text, 'column', a.attname, 'acl', ${entries('a.attacl', 'c.relowner')})), '[]')
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    where c.relnamespace = 'public'::regnamespace and a.attacl is not null and not a.attisdropped and ${ownObject('pg_class', 'c.oid')}),
  'defaults', (select coalesce(json_agg(json_build_object('role', pg_get_userbyid(a.defaclrole),
      'space', case when a.defaclnamespace = 0 then '' else 'public' end, 'type', a.defaclobjtype,
      'acl', ${entries('a.defaclacl', 'a.defaclrole')})), '[]')
    from pg_default_acl a where a.defaclnamespace in (0, 'public'::regnamespace))
)`

// Only what the restore brought or the backup names is touched: whatever else the target holds keeps its permissions.
const APPLY = `do $smbt$
declare
  saved jsonb := (select j from smbt_saved);
  o jsonb; e jsonb; target oid; holder oid; acl aclitem[]; word text; name text; g record; d record; kind "char"; space oid;
begin
  for o in select * from jsonb_array_elements(saved->'objects') loop
    word := o->>'kind'; name := o->>'name';
    if word = 'schema' then
      select n.oid, n.nspowner, coalesce(n.nspacl, acldefault('n', n.nspowner)) into target, holder, acl from pg_namespace n where n.nspname = name;
    elsif word = 'routine' then
      select p.oid, p.proowner, coalesce(p.proacl, acldefault('f', p.proowner)) into target, holder, acl from pg_proc p where p.oid = to_regprocedure(name);
    else
      select c.oid, c.relowner, coalesce(c.relacl, acldefault((case c.relkind when 'S' then 's' else 'r' end)::"char", c.relowner))
        into target, holder, acl from pg_class c where c.oid = to_regclass(name);
    end if;
    continue when target is null;
    for g in select distinct x.grantee from aclexplode(acl) x where x.grantee <> holder loop
      execute format('revoke all on %s %s from %s cascade', word, name, case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end);
    end loop;
    for e in select * from jsonb_array_elements(o->'acl') loop
      continue when e->>0 <> 'public' and not exists (select 1 from pg_roles r where r.rolname = e->>0 and r.oid <> holder);
      execute format('grant %s on %s %s to %s%s', e->>1, word, name, case when e->>0 = 'public' then 'public' else quote_ident(e->>0) end,
        case when (e->>2)::boolean then ' with grant option' else '' end);
    end loop;
    if o->>'rls' is not null then
      execute format('alter table %s %s row level security', name, case when (o->>'rls')::boolean then 'enable' else 'disable' end);
      execute format('alter table %s %s row level security', name, case when (o->>'force')::boolean then 'force' else 'no force' end);
    end if;
  end loop;

  for o in select * from jsonb_array_elements(saved->'columns') loop
    continue when to_regclass(o->>'table') is null;
    for e in select * from jsonb_array_elements(o->'acl') loop
      continue when e->>0 <> 'public' and not exists (select 1 from pg_roles r where r.rolname = e->>0);
      execute format('grant %s (%I) on table %s to %s%s', e->>1, o->>'column', o->>'table', case when e->>0 = 'public' then 'public' else quote_ident(e->>0) end,
        case when (e->>2)::boolean then ' with grant option' else '' end);
    end loop;
  end loop;

  -- Default privileges, for the roles postgres speaks for; those of the platform's administrator are its own.
  for d in
    select distinct r.oid as role_oid, r.rolname, k.space, k.type from (
      select x->>'role' as role, x->>'space' as space, x->>'type' as type from jsonb_array_elements(saved->'defaults') x
      union select pg_get_userbyid(a.defaclrole), case when a.defaclnamespace = 0 then '' else 'public' end, a.defaclobjtype::text
        from pg_default_acl a where a.defaclnamespace in (0, 'public'::regnamespace)
    ) k join pg_roles r on r.rolname = k.role
    where r.rolname !~ '^supabase_' and pg_has_role('postgres', r.oid, 'member')
  loop
    kind := (case d.type when 'S' then 's' else d.type end)::"char";
    space := case d.space when '' then 0 else 'public'::regnamespace::oid end;
    word := case d.type when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' else 'schemas' end;
    name := format('alter default privileges for role %I%s', d.rolname, case d.space when '' then '' else ' in schema public' end);
    select a.defaclacl into acl from pg_default_acl a where a.defaclrole = d.role_oid and a.defaclnamespace = space and a.defaclobjtype = d.type::"char";
    -- Without an entry, all schemas have the built-in privileges and one schema adds none.
    if acl is null and d.space = '' then acl := acldefault(kind, d.role_oid); end if;
    for g in select distinct x.grantee from aclexplode(coalesce(acl, '{}')) x where x.grantee <> d.role_oid loop
      execute format('%s revoke all on %s from %s', name, word, case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end);
    end loop;
    select x->'acl' into e from jsonb_array_elements(saved->'defaults') x where x->>'role' = d.rolname and x->>'space' = d.space and x->>'type' = d.type;
    if e is null and d.space = '' then
      select coalesce(jsonb_agg(jsonb_build_array(case when x.grantee = 0 then 'public' else pg_get_userbyid(x.grantee) end, x.privilege_type, false)), '[]')
        into e from aclexplode(acldefault(kind, d.role_oid)) x where x.grantee <> d.role_oid;
    end if;
    for o in select * from jsonb_array_elements(coalesce(e, '[]')) loop
      continue when o->>0 <> 'public' and not exists (select 1 from pg_roles r where r.rolname = o->>0);
      execute format('%s grant %s on %s to %s%s', name, o->>1, word, case when o->>0 = 'public' then 'public' else quote_ident(o->>0) end,
        case when (o->>2)::boolean then ' with grant option' else '' end);
    end loop;
  end loop;
end
$smbt$;`

/** To run after the dump's own statements, in their transaction. */
export function publicPermissionsSql(saved: PublicPermissions): string {
  return [
    // The dump's script leaves the search path empty.
    'set search_path = pg_catalog, pg_temp;',
    'create temporary table smbt_saved (j jsonb) on commit drop;',
    `insert into smbt_saved values ('${JSON.stringify(saved).replace(/'/g, "''")}');`,
    APPLY,
  ].join('\n')
}
