# ADR-0002 - The master database is Supabase

- **Status:** Accepted (owner's decision, 2026-12-30). Replaces the proposal of 2026-09-10.
- **Plan:** `specs/005-system-db-and-registry/`

## Decision

The database that manages the platform (organizations, projects, users of all tenants, settings,
audit) is Supabase itself. The owner's words: "the master DB must be supabase itself that manages
the platform (holds orgs, projects, multitenant users, all data)".

It is one system stack, `multibasy-system`, with all the services a Supabase project runs
(database, gateway, Auth, REST, Storage, Realtime, functions, meta, Studio). The owner's word on
2026-12-30: "full". It is started by the compose file or `install.sh` before the panel and is not a
project made by the panel's project pipeline: the panel must never need to start or repair
something it needs in order to start. The panel's Prisma uses its Postgres directly, so there is
one source of truth and no mirror.

Full does not mean open: the panel's tables are in a schema that no API key can reach, and the
stack's gateway has no public address.

Stage 1 (0.2.0): the full stack is the master and sign-in stays Auth.js. Stage 2 (own spec): panel
users move to Supabase Auth.

## Consequences

- The `postgres:16-alpine` database stays in 0.2.0, unchanged: the new panel copies it into the master
  database itself, and runs on it if that fails. It goes away in a later release.
- The row-level security files in `prisma/rls` were applied by hand to the first installation and
  nothing uses them; they are not carried into the master database.
- Every installation carries the full set of images and services, also one that only runs
  PocketBase.
- The master project cannot be deleted, paused, renamed or put to sleep from the panel. Its Studio
  opens only for the platform owner.

The earlier options (keep plain Postgres and mirror a registry) are superseded.
