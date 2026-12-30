# Plan: the master database on Supabase (release 0.2.0)

Decision: `docs/adr/0002-system-db.md`. Nothing here is built yet.

## Shape

| Service | Image | Runs |
|---|---|---|
| `db` | `supabase/postgres`, the version projects use (17.6) | always |
| `system-meta` | `supabase/postgres-meta` | only while Studio is open |
| `system-studio` | `supabase/studio` | only while Studio is open |

No Kong, Auth, REST, Realtime, Storage, functions, pooler or analytics. With no REST service there
is nothing an anon or service key could read the platform's tables through.

- The panel connects as its own role, not a superuser, which owns the schema `multibasy`
  (`?schema=multibasy` in `DATABASE_URL`). The code has no raw SQL that names `public`.
- The three services are in the main compose file. The panel starts and stops the two Studio
  services; it never creates or removes them.
- The master database is not a row in `projects`, so no project route can delete, pause, rename or
  idle it. The system view shows it as its own fixed entry.
- Studio opens through the panel's gateway, for `users.role = owner` only, with the same audit entry
  as a project's Studio.
- To try once for real before building (T000): what Studio shows on its Auth, Storage and API
  pages with no service behind them. Pages that only show errors are hidden.
- To verify in the rehearsal: Studio's table and SQL editors need only `meta`. Its Auth, Storage and

## Backups, recovery, vault

- The vault already takes a dump of the panel's database and its roles (`src/lib/vault.ts`). That
  moves to the new service and dumps as `supabase_admin`.
- Point-in-time recovery is not free: the log archive code works on project directories. It needs a
  second kind of target for the master database.
- Restore while the panel is down: a script on the host (`scripts/restore-master-db.sh`) that stops
  the panel, restores a dump or a point in time into a new volume, checks the row counts and starts
  the panel. It is tested with the panel broken on purpose.

## Sign-in: keep Auth.js

| | Keep Auth.js on the new database | Move to Supabase Auth at once |
|---|---|---|
| Work | connection change only | new sign-in, registration, approval, invitation and admin code; Auth service added |
| Sessions | survive (signed with the same secret) | everybody signs in again |
| Passwords | unchanged | bcrypt hashes can be imported; must be proven per account |
| Google | unchanged | new redirect address; the owner edits the Google client |
| Invitations, API tokens | unchanged | invitations rebuilt around Auth; API tokens stay ours |
| Risk | low | high: the invite-only and approval rules are rewritten |

Recommendation: keep Auth.js in 0.2.0. Decide on Supabase Auth afterwards, when the database move
has been live for a while.

## Cost in memory and disk

Measured with `docker stats` on the running server, 2026-12-30, idle:

| | Memory |
|---|---|
| Today's panel database (`postgres:16-alpine`) | 50 MiB |
| A project's `supabase/postgres` | 74 to 99 MiB |
| Studio, while open | about 220 MiB |
| postgres-meta, while open | about 115 MiB |

So about 25 to 50 MiB more all the time, and about 335 MiB while Studio is open. The "4 GB server,
1.5 GB with one project of each kind" line becomes about 1.55 GB, to be measured again on a clean
install before it is written down. Disk: about 1 GB more for a PocketBase-only installation (1.25 GB
image instead of 0.3 GB); Studio and meta (about 1.65 GB) are pulled when first opened, and are
already there on a server with a Supabase project.

## Moving an existing installation

One script, run on the host, repeatable until the last step:

1. Take a dump and a vault copy.
2. Start the new database in a new volume; create the panel role and schema.
3. Stop the panel (the only writer). Dump the old database again, restore into `multibasy`.
4. Count every table on both sides and compare a checksum per table. Any difference: stop, start the
   panel on the old database.
5. Switch `DATABASE_URL`, start the panel, check sign-in, a project page and a backup.

The panel is closed from step 3 until the comparison of step 4 has passed and the checks of step 5
are done: nothing can be written in between, so the two sides cannot differ and the window is
minutes. Projects keep running and answering during that time; only the panel is away.

Way back, one step: deploy the previous release, which uses the old volume, untouched. What was
changed in the panel after it was opened again is lost on the way back, and the script says so.

Rehearsed in the VM on a copy with invented data, including a failed check and the way back.

## Risks

- The Supabase image sets up its own roles; a role or password set wrongly stops the panel. The
  healthcheck therefore logs in as the panel's role, not only `pg_isready`.
- Postgres 16 to 17 is a dump and restore, never a reuse of the data directory.
- The platform owner sees password hashes and project secrets in Studio. That is what "master"
  means; nobody else may open it.
