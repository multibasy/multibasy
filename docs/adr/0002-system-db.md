# ADR-0002 - The master database is Supabase

- **Status:** Accepted (owner's decision, 2026-12-30). Replaces the proposal of 2026-09-10.
- **Plan:** `specs/005-system-db-and-registry/`

## Decision

The database that manages the platform (organizations, projects, users of all tenants, settings,
audit) is Supabase itself. The owner's words: "the master DB must be supabase itself that manages
the platform (holds orgs, projects, multitenant users, all data)".

It is one system stack, `multibasy-system`, started by the compose file or `install.sh` before the
panel. It is not a project made by the panel's project pipeline: the panel must never need to start
or repair something it needs in order to start. The panel's Prisma uses that Postgres directly, so
there is one source of truth and no mirror.

## Consequences

- The plain `postgres:16-alpine` next to the panel goes away. Existing installations are migrated by
  dump and restore into a new volume; the old volume is kept as the way back.
- The Supabase Postgres image (about 1.25 GB) is needed on every installation, also one that only
  runs PocketBase.
- The master database can be looked at in Supabase Studio by the platform owner. It cannot be
  deleted, paused, renamed or put to sleep from the panel.
- Sign-in stays on Auth.js for now. Moving to Supabase Auth is a separate decision.

The earlier options (keep plain Postgres and mirror a registry) are superseded.
