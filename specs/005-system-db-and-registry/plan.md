# Plan: the master database is a full Supabase (release 0.2.0)

Decision: `docs/adr/0002-system-db.md`. Built on `master-db-build`; where this text and `docs/master-database.md` differ, the latter is what was built.

## Stage 1 (0.2.0): shape

| Service | Why it is there |
|---|---|
| `system-init` | runs once: makes the stack's secrets and keys, then exits |
| `master-db` (`supabase/postgres`, the version projects use) | holds the panel's data |
| `system-gateway` | the one way in to the services below; no public address |
| `system-auth`, `system-rest`, `system-realtime`, `system-storage`, `system-imgproxy`, `system-functions`, `system-meta`, `system-studio` | the full project, empty in stage 1 |

- All of it is in the main compose file (and `install.sh`). The panel does not create or remove it.
- **The panel waits only for the database it had before (`db`).** Nothing of the master stack can keep it
  from starting.
- The master project is not a row in `projects`: no project route can delete, pause, rename or idle
  it. The system view shows it as a fixed entry, with its health.
- No analytics or log service, as projects have none either. The shared pooler is not needed for the
  panel, which connects directly.

### Secrets

`system-init` makes its own, with the same generator functions: database passwords, JWT secret, anon
and service_role keys, encryption keys, S3 keys, Studio password. Stored once in
`/data/system/secrets.json`, mode 600, never printed, never a published example value. Each service
reads its own from a volume of its own when it starts (a compose `env_file` is read before any
container runs, so it cannot be made by one).

### Full, not open

- The panel's tables are in schema `multibasy`, owned by the panel's own role, which is not a
  superuser. `USAGE` and every table, sequence and function right are revoked from `PUBLIC`, `anon`,
  `authenticated` and `service_role`, also as default privileges for later tables.
- `multibasy` is not in the REST service's exposed schemas or search path, not in the
  `supabase_realtime` publication, and so not in GraphQL.
- Sign-up in the stack's Auth service is off. No storage bucket is public.
- The gateway publishes no host name and no port outside the compose network. The platform owner
  reaches Studio through the panel, with the same audit entry as a project's Studio.
- **Test, run in CI against the real stack and again after every upgrade:** with the anon key, an
  authenticated user's token and the service_role key, ask for panel tables through REST (also with
  `Accept-Profile: multibasy`), through GraphQL (introspection and a query) and through Realtime
  (subscribe, then insert a row). All nine get nothing. Also `has_schema_privilege` is false for the
  three roles.

Who can still read everything: whoever holds the master database password, Studio, `meta`, or can
deploy a function to the master project (a function gets the database address). All of these are the
platform owner or the host's administrator. Function deployment to the master project is off in
stage 1.

## Backups, recovery, vault

- The vault already dumps the panel's database and roles. It moves to the new service, dumps the
  whole database (also `auth` and `storage`) as `supabase_admin`, and includes `/data/system`
  (secrets and stored files).
- Point-in-time recovery works on project directories today; the master needs a second target kind.
- Restore while the panel is down: `scripts/restore-master-db.sh` on the host, tested with the panel
  broken on purpose.

## Memory and disk

Idle, measured on 2026-12-30 with `docker stats` on full projects (rehearsal VM and server):

| Service | Memory, MiB |
|---|---|
| database | 75 to 99 |
| Auth | 9 |
| REST | 11 to 93 |
| Storage and image proxy | 96 to 134 |
| Realtime | 200 |
| functions | 25 to 39 |
| meta | 115 |
| Studio | 210 to 223 |
| **Together** | **about 740 to 910** |

Today's panel database takes 43 to 50 MiB, so the master costs about **0.7 to 0.9 GB more**, all the
time. "1.5 GB with one project of each kind on a 4 GB server" becomes about **2.3 GB**. By these
idle figures 4 GB stays the smallest server, with much less room for building the panel, upgrades
and restores; a 2 GB server is out. This is a sum of parts, not a measurement: T012 measures a clean
4 GB installation, and the README changes only after that.

Disk: the Supabase images are about 7 GB unpacked. An installation that already runs a Supabase
project has them; one with only PocketBase grows by about that. Plan 30 GB rather than 20 GB free.

Keeping Studio, meta and functions stopped until opened would save about 0.4 GB. The plan does not
do that, because the owner asked for the full stack.

## Moving an existing installation

One script on the host, repeatable until the last step:

1. Take a dump and a vault copy.
2. Start the new stack with a new volume; create the panel role and schema.
3. Stop the panel (the only writer). Dump the old database again and restore it into `multibasy`.
4. Count every table on both sides and compare a checksum per table. Any difference: stop and start
   the panel on the old database.
5. Point the panel at the new database, start it, check sign-in, a project page and a backup.

The panel is closed from step 3 until the checks of step 5 are done, so the two sides cannot differ
and the window is minutes. Projects keep running meanwhile. Way back, one step: the previous release
on the old, untouched volume. What was changed in the panel after it reopened is lost on the way
back, and the script says so. Rehearsed in the VM on invented data, with a failing check and the way
back.

## Stage 2 (later, own spec): sign-in moves to Supabase Auth

To be settled there:

- **Passwords:** bcrypt hashes are imported into `auth.users` with the same ids. Every account is
  checked in the rehearsal; nobody is asked for a new password unless an import fails.
- **Google:** the redirect address changes to the Auth service, which then needs a public address
  (only its sign-in paths). The owner changes the Google client before the switch.
- **Invitations and approval:** "invited only", "after approval", the waiting page, project limits
  and disabling are rules in our code today. They must hold in Supabase Auth too, or strangers get
  in. This is the largest part.
- **Signed out:** everybody, once. API tokens are our own table and keep working.
- **Way back:** Auth.js stays in the release for one version behind a switch; passwords set during
  that time in Supabase Auth are copied back before switching off.

## Risk (an estimate, not a promise)

- **Stage 1: medium.** The data move is small and checkable. The likely trouble is in the start-up:
  Supabase's own roles and passwords, ten services where there was one, and Coolify handling the
  generated secrets. I expect to need more than one rehearsal. The way back is cheap.
- **Stage 2: high.** It rewrites who may get in. A mistake is not a crash but an open door or a
  locked-out owner, and tests do not show what nobody thought of. I would not start it until stage 1
  has been live for some weeks, and it needs its own review of the registration rules.
