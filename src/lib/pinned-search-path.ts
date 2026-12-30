/**
 * `docker exec` flags that pin a privileged database session's `search_path` to the system
 * catalog, for any `psql` run as `supabase_admin` (or another high-privilege role) against a
 * tenant's own database — one where the project's own user can create objects. Without this,
 * a function, operator or cast planted in `public` ahead of `pg_catalog` in the default path can
 * run in that session's place, the way PostgreSQL's own advisory for superuser maintenance
 * commands describes (the class of CVE-2018-1058). `pg_temp` stays so a session's own temp
 * objects, made before this flag ever mattered, are still found.
 *
 * Splice this into a `docker exec` argument list right after `'exec'` (or after its own `-i`),
 * before the container name: `['exec', ...PINNED_SEARCH_PATH, container, 'psql', ...]`.
 */
export const PINNED_SEARCH_PATH = ['-e', 'PGOPTIONS=-c search_path=pg_catalog,pg_temp'] as const
