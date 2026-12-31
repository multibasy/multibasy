# 016 MultiBasy: plan and decisions (2026-12-29)

One self-hosted platform. Organization -> projects -> each project picks an **engine**:
**Supabase** for larger needs, **PocketBase** for light ones, made in seconds. Same members, roles,
domains, backups, logs, tokens and API for both.

Owner's words: "really valuable system where we host small pocketbases or supabases upon need", "in the same org".
It is work in progress, but the result must be a full, usable product.

## Decisions
| # | Decision | Why |
|---|---|---|
| D1 | The base is the supabase-multitenant code with its history, moved to github.com/multibasy/multibasy | organizations, roles, domains, backups and the panel exist there |
| D2 | PocketHost is not run beside it. Its proven parts are ported: PocketBase versions, start on request, sleep when idle, instance limits | it brings its own users, dashboard and database; two of each is not one product |
| D3 | Ported code keeps its MIT notice in THIRD_PARTY_NOTICES.md. PocketHost's name and logo are not used in the product | licence, and it is somebody else's brand |
| D4 | Engines sit behind one interface. The panel asks an engine what it can do and never tests its name in pages | a third engine must not need new pages |
| D5 | One PocketBase project = one container, its own volume, memory and CPU cap, no access to other projects | same isolation rule as Supabase projects |
| D6 | "Supabase" and "PocketBase" appear only as engine names. README and site say: independent project, not affiliated with either | their trademarks |
| D7 | Visible name and logo change everywhere now. Internal names that live data depends on (database name inside projects, container labels, token prefix, env names) stay until a change is cheap and proven | a rename must not break running projects |
| D8 | The panel lives at https://panel.example.com. https://multibasy.example.com redirects there | sign-in cookies belong to one host |
| D9 | supabase-multitenant stays online with a pointer to MultiBasy. New work goes only to MultiBasy. Archiving is the owner's decision | links keep working |

## Engine interface (first version, refine in code)
id, label, description, versions; capabilities (sql, studio, keys, oauth, functions, realtime, storage, pitr, cron, sleep);
create, start, stop, delete, status, upgrade, backup, restore, logs, usage, admin address, connection details, settings sections.

## PocketBase engine: done means, in a browser
1. New project -> PocketBase -> running at https://<project>.panel.example.com in seconds, admin page opens signed in from the panel
   or with first-admin details shown once.
2. Collections, records, file upload, realtime and a password sign-up work with the official JS client.
3. Backup now, scheduled, download, restore. Pause and resume. Delete leaves nothing behind.
4. Idle projects sleep and wake on the first request; time and memory measured. Open realtime connections keep a project awake.
5. Version chosen at creation; upgrade with a copy first and a way back.
6. Logs, usage, limits, own domain, mail settings, OAuth providers: through the panel or a clear link into PocketBase's admin.
7. Hooks and migrations (pb_hooks, pb_migrations): upload and edit, since real apps need them.
8. The panel's API and access tokens do the same, so an agent can create and drive a project.

Later, not first: moving a PocketBase project to Supabase.

## Work split
- Platform and Supabase engine (supabase-multitenant agent): move the repository, interface, name and logo, deployment; then the open Supabase Cloud gaps.
- PocketBase engine (MultiBasy agent): study, port, build and prove engine two behind the interface.
- Each has its own clone and pushes small commits to main after its tests pass. Only the platform agent deploys and changes the database schema; the other proposes schema changes to it.
- One coordinator checks results.

## Order
M1 repository, name, interface with Supabase as engine one, nothing broken.
M2 PocketBase projects from the panel, points 1 to 3.
M3 points 4 to 8.
M4 README, docs, site, install on an empty machine with one command, both engines.
Supabase Cloud gaps continue beside M2 to M4.

## Changes, 2026-12-30

- PocketBase projects sleep after 60 minutes without use by default (settable per project, 0 = never). Owner's choice, reported by the PocketBase agent.
- Only the latest PocketBase release is offered, now 0.44.0. PocketBase publishes on ganigeorgiev.com; its GitHub repository is archived. Each version is pinned with its sha256.
- The wake proxy never holds the Docker socket; a small controller on an internal network does, for labelled containers only.
- Commands in PocketBase hooks: improvement ticket in specs/015-pocketbase-engine.

## Where the interface is

`src/lib/engines/`: `types.ts` is the contract, `supabase.ts` engine one, `pocketbase/` engine two.
Project fields: `engine` (default `supabase`), `engineVersion`, `idleMinutes` (null = 60, 0 = never
sleep), `lastActiveAt`. `ProjectBackup.kind` may be `pocketbase`.

Routed by engine (2026-12-30): create, delete, pause, resume, status, connection, admin page,
domain, backups, restore, logs and usage (`src/lib/engines/{lifecycle,requests,live}.ts`). Endpoints
only a database stack can serve are refused inside the two access guards (`engines/guard.ts`), and
background jobs filter with `DATABASE_STACKS` (`engines/stacks.ts`).

PocketBase projects are copied daily (`engines/archives.ts`) and the newest archive of each goes
into the vault with the panel dump that holds its row. To bring one back on a rebuilt machine:
restore the panel dump, `restic restore` the archive to the same path, then use Restore.

Not yet for PocketBase projects: engine upgrade from the panel, and an off-site copy (none is
configured for any project).

## Internal names kept (D7)

`supabase_multitenant` (database name inside projects and the panel), `smbt-*` and `smt*` container,
network and label names, the access token prefix, `SERVICE_*` and `PLATFORM_*` variable names, the
image name `webboxes/supabase-multitenant`, the npm package name, data paths under `/data`.

## Later: the panel's route out of the compose file

`docker-compose.yml` still names one deployment's hosts in its Traefik labels. Coolify escapes `$` in
labels, so a variable there is not filled in. When the panel's route changes for another reason,
delete the `smt-panel-*` labels and set the hosts in Coolify's own Domains field, which writes them.

## Ticket: access for one outside application (no code yet)

webboxes.ai will offer "one click, a database for this app" on top of this panel.

- A token narrower than `admin` that can create, read and delete **only the databases it made
  itself**. It stays on the calling application's server. Today creating a project needs a
  system-admin token, which is far too wide to hand to an application. Needed before clients use the
  one click.
- The address of a PocketBase project readable again by token. Today it is given once, in the answer
  to the create call.

## Ticket: a direct database connection for an application on the same server (2026-12-31)

An application's container reaches one project's Postgres through a small relay container that joins
the application's network and the project's network. No published port, not the pooler. Its role owns
one schema.

1. **Backups hold own schemas and roles.** Built (`src/lib/own-schemas.ts`). First, because without it
   such a schema is lost with a restore.
2. **Keep awake.** To be built with automatic sleep. There is already a per-project "Sleep when idle"
   setting; keep awake should be that setting switched off, not a second one. Traffic through a relay
   passes no gateway, so idle detection cannot see it: a project with a direct connection must be kept
   awake. A kept-awake project counts as active. When an account's active allowance is full, turning
   it on for a sleeping project is refused with the usual sentence; nothing else is put to sleep for
   it. The panel owner and invited accounts have no allowance, only the full-server guard.
3. **Pause, redeploy and delete with a foreign container attached.** Detach it first, as is done today
   for the pooler's, mail and log relays, and attach it again after a redeploy. The panel has to know
   which container it is: record it on the project, never detach by guesswork. "Network protection"
   names nothing in the panel today; to be defined before building.
4. **Read-only descriptor** for a project admin: database container, network, port inside (5432).
5. **Vault in an outside repository.** Exists: `BACKUP_VAULT_REPOSITORY` with `BACKUP_VAULT_KEY` and
   `AWS_*` or `B2_*`, passed through by compose and the installer. Tried on 2026-12-28 against a
   throwaway S3-compatible server only, never against AWS or Backblaze. A drill there and the place
   itself are open.

To decide before building 3 and 4:

- The relay sits on the project's network, so it can reach every service there, some of which do not
  authenticate. It must forward one port and do nothing else, and only the relay, never the
  application's container, may join that network.
- A custom role has what `PUBLIC` has: it can run functions in `public`, including
  `security definer` ones, unless the project revokes that.
