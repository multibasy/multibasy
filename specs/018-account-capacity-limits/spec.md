# 018 Account limits and server capacity guards

**Input**: owner's decision, 2026-12-30, relayed by the coordinator: anybody may register and use
`db.webboxes.ai`; each account gets 2 active and 10 sleeping databases (both engines, across every
organization it owns), with reasonable rate limits by default.
**Milestone**: 0.5.0.
**Status**: planned; building now.

## Decision

- **Account limit** replaces the single `projectLimit` (self-registered accounts only; invited
  accounts and the owner stay unlimited): 2 active databases and 10 sleeping ones, 12 in all,
  counted across every organization the account owns, both engines together. Both numbers are
  owner settings. For a limited account, **every database that is not active counts toward the
  10**, whatever it is called — paused, stopped, failed and still on disk, or genuinely asleep —
  and **every way a database becomes active takes a slot**: create, Resume, Restart, a restore, or
  a PocketBase project waking on request. Without this a limited account could create, pause,
  create again without end, and Resume could start a third active one for free. Enforced wherever
  a database becomes active or is created: panel, `/v1`, and MCP, and safe under two requests
  racing each other (a DB-level check, not a read-then-write in application code).
- **Sleeping**: containers stopped, data kept, one click to sleep or wake. A third active database
  is refused with a sentence that offers to sleep another one first.
- **Automatic sleep**: an unused self-registered database sleeps after N days (owner setting,
  default 2). A mail is sent before or at the moment it happens. "Used" is measured without a
  helper process inside the Postgres container (see below).
- **PocketBase and wake-on-request**: PocketBase already wakes a stopped project on the first
  request to it. With two of a limited account's databases active and a third request arriving: if
  one of the two active ones has had no request for some minutes, it sleeps and the third wakes in
  its place; otherwise the visitor gets a short "this app's database is asleep" answer (503) and the
  account's owner sees why in the panel. No third database ever wakes silently past the limit. The
  full-server guard below applies to this wake too.
- **Full-server guard**: before a create or a wake, refuse with a clear sentence if fewer than G GiB
  of memory or D GiB of disk would be left afterward (owner settings, default 6 and 100). Counts a
  start already in progress as if it had already landed. This is the most important item: it
  protects everything else on the same host, not only MultiBasy.
- **Registration limits**: per address and per network, and a ceiling of new accounts per day (owner
  settings, sensible defaults). Still needs a proven address first, as today. Reads the caller's real
  address from behind Traefik, not a header a client could forge.
- **Size limits**: for self-registered accounts, at minimum measured and shown; a refusal on upload
  where that is simple to add; otherwise this spec says exactly what plumbing it still needs.
- **Privacy link**: already a setting, not code (`PRIVACY_URL`, see `src/lib/privacy.ts`). Nothing to
  build; the value itself is for whoever configures the live install, which is outside what this
  session touches (live deploys are the platform agent's).

## Settled while writing this (coordinator's answers, 2026-12-30)

- **"Used"**: a request that reached the project from outside (the gateway's own log or a counter
  fed by it), or a person working on it in the panel or Studio. Never the database's own activity:
  Supabase's services keep connections and poll it, so by that measure nothing is ever unused. A
  project with its own cron jobs or a schedule must not be put to sleep silently — the owner-facing
  text says so, and the setting is visible next to the project's cron/schedule controls, not hidden.
- **Order to build in**: the full-server guard and the slot reservation first (opening registration
  needs both). Sleep/wake next, then registration limits. The mail step and size limits are last and
  must never hold up the rest landing.
- **Giving a slot back**: a create or wake that fails, and a panel that restarts mid-reservation,
  must return the slot and the memory it counted. This is tested directly, not only as a side effect
  of the happy path.
- **The existing fleet, unchanged**: migrating in this limit puts nobody already on the server to
  sleep and restricts nobody already there — it only ever applies going forward, to what a
  self-registered account's `projectLimit` already gated, now split into active/sleeping.
- **No new `sleeping` status**: a status that only duplicates `paused` plus "who put it there" is
  not worth adding. The limit counts by what it already has — `active` or not — not by a new label;
  see Design choices.
- **Superseded, 2026-12-30, after building wake-on-request**: the line above held while every
  non-`active` status meant the same thing. It does not, once a PocketBase project's container can
  be stopped by the proxy's own 60-minute idle reap without the row ever leaving `active` — that
  reap gives nothing back (see below), so a new status *is* needed to tell apart a project that has
  given its slot back from one that has not. Three words, exact meanings, used from here on:
  - **ACTIVE**: `Project.status = 'active'`. Holds one of the account's 2 active slots. Its
    container may or may not be running right now — see RESTING.
  - **RESTING**: not a status column value, a *display* state: an ACTIVE PocketBase project whose
    container the proxy's own idle reap (older than this spec, unrelated to the account limit) has
    stopped for now. Still holds its slot — the panel's "active" is not wrong about it, there is
    nothing to reconcile. The proxy wakes it again on the next request entirely on its own, panel
    up or down: this can never pass the limit, since no slot changes hands. `engine.status()`
    already reports this correctly as `'sleeping'`; the panel shows it as "Active, resting", not
    plain "Active", so nobody mistakes a quiet database for one that is off. (Supabase has no
    proxy of this kind and so no RESTING state of its own.)
  - **ASLEEP**: `Project.status = 'asleep'`, a real status value, dormant for both the 10-count and
    `DORMANT_STATUSES`. Has given its slot back: auto-sleep after N days, or slept on purpose to
    make room for a third wake (below). Carried in the routes file as its own flag, distinct from
    `paused` (which still means a hard, no-attempt refusal — maintenance, an upgrade, a restore in
    progress). A request for an ASLEEP project is the only case that asks the panel anything at
    wake time; every other case (serving, RESTING's own wake, the proxy's idle reap itself) needs
    nothing from it.
- **PocketBase wake-on-request, built**: the proxy still wakes a RESTING project entirely on its
  own, as it always has — unchanged, and still correct with the panel down, since no slot is in
  play. Only a request for an ASLEEP one calls the panel (the router secret already carried in the
  routes file authenticates it; nothing new to generate or rotate), which: claims a slot if one is
  free; else takes the account's other ACTIVE PocketBase projects that are currently RESTING
  (never one that is merely quiet but still running, never a Supabase project, and never one with
  `idleMinutes = 0` — such a project is never RESTING in the first place, so it is never even a
  candidate), ranked by how long each has been resting (the proxy's own status file), puts the
  longest-resting one to ASLEEP (a status write alone — its container is already stopped), and
  claims the freed slot for the one that was asked for; else answers 503 and writes one audit-log
  line the owner sees in the panel, at most once per project per day, not once per request. A
  visitor's own 503 says only that the app is asleep, never why, and never anything about the
  account. The full-server guard applies here too: the controller checks free memory itself before
  starting a RESTING project and answers 503 under the same reserve, panel or no panel. An
  address that keeps causing wakes that need the panel is rate-limited, same spirit as the
  registration limits below.
- **Transfer and a restore/upgrade of a non-active project**: transferring a project to a new owner
  checks that owner's limit; arriving with no room, it arrives ASLEEP, never half-admitted.
  Restoring or upgrading a project that was not active when the operation started must end in the
  state it started in (ASLEEP stays ASLEEP, RESTING may end RESTING or running, but never ACTIVE
  with no slot ever claimed for it).
- **Asleep but genuinely running is never forced back down**: a PocketBase project found ASLEEP
  with its container actually running - the transfer above, whose own best-effort stop can fail and
  simply moves on, is the one case known to produce this, but the rule holds regardless of how it
  happened - is read as in use, not as a state to correct by stopping it. auto-sleep's very next
  pass puts it back to ACTIVE instead: over the owner's own limit or not (then simply counted,
  nothing else started meanwhile until it rests on its own), one audit note, no mail, as if that
  pass were the one that found it active all along. `status: 'asleep'` never means anything keeps
  trying to enforce the container's own state past that one attempt.

## Design choices

- No new value on `Project.status`. For a limited account the two counts are: `active` databases,
  and everything else it owns that still exists on disk (`paused`, `stopped`, `failed`, or any
  future non-`active` status) — the second count is what the "10" limits, whatever each one is
  called. The low-level sleep/wake action reuses the existing engine-agnostic
  `stopProject`/`startProject` (`src/lib/engines/lifecycle.ts`), the same primitive Pause/Resume
  already calls (ADR-0003); nothing new there either.
- The reservation is one piece of SQL state per account (a row, or a count maintained by a
  transaction with the right isolation / a constraint), not a read in one query and a write in
  another: two requests racing for the same account's last active slot must not both succeed.

## Plan

1. Owner settings (`PanelSettings`, the existing key-value table — no schema change needed for
   these): active/total limits for self-registered accounts (replacing `projectLimit`'s role),
   auto-sleep days, memory/disk floors, registration rate limits.
2. One function, `reserveDatabaseSlot` (or similar), that every create/wake/restore/transfer path
   calls, racing-safe, used by the panel routes, `/v1`, and the MCP server alike. Returns a plain
   refusal sentence when it says no, and a way to give the slot back on a failed start or a
   mid-reservation panel restart.
3. The full-server guard as its own check, called by the same create/wake paths (PocketBase's
   wake-on-request included), counting in-flight starts.
4. Sleep and wake actions built on the existing pause/resume primitive, plus the PocketBase
   wake-on-request decision above (sleep one idle active database, or answer 503 and tell the
   owner).
5. Auto-sleep: a scheduled job like the existing backup scheduler/idle reaper; the mail step reuses
   the existing mail sender.
6. Registration rate limits: per-address and per-network counters, real client address resolution
   behind Traefik (checked against how the gateway already does this elsewhere, not reinvented).
7. Size limits: measure and show first; a request-body-size refusal if the upload path already has
   a natural place for it; otherwise write down what is missing.
8. Tests for every limit above, including: two requests at once; the create-pause-create loop
   stopping at 12 in all; Resume refused with two already active. A VM walk with 3 accounts, looked
   at, at the end.

Delegating the parts with a clear, checkable end (the sleep/wake action pair, the mail step, size
measurement) to a DS worker under this session's review; the shared slot-reservation function and
the full-server guard are built directly, since every other path depends on them being right.

## Registration limits, as built (2026-12-31)

- Over the last 24 hours, for sign-ups without an invitation, by password or provider alike: **5 per address,
  20 per network, 50 for the installation**. System administration changes them; 0 lets nobody in.
- IPv4: the address and its /24. IPv6: the /64 and its /48. The address is the last entry of
  `x-forwarded-for`, which Traefik writes itself; what a visitor sends in that header is not used.
- Every attempt that gets as far as the limit counts, also for an address that already has an account, so
  neither the answer nor the count tells. The first account, invited people and existing accounts signing in
  are not counted.
- Counts are rows in `verification_tokens` holding a keyed hash, removed after 24 hours. No schema change.
- Not covered: something that reaches the panel without passing the router (a container on the panel's
  networks) can write the header and dodge the address and network limits, not the installation's ceiling.
  A proxy or CDN in front of Traefik would make all visitors one address. Somebody with many networks can use
  up the day's ceiling and keep others out until it frees up; invitations still work.

## Auto-sleep: counting Supabase activity (step 1, counting only, built and VM-proven 2026-12-31)

Step 1 (this section) only counts and stores activity - nothing is put to sleep yet, and nothing
in `runOnce` treats a Supabase candidate as sleepable until the coordinator has read this section in
full. Step 2 (actually sleeping a Supabase project) is its own, later change.

PR 48 ships auto-sleep for PocketBase only. A Supabase project is never put to sleep yet, because
the only activity reading available (`readProjectRequestActivity`, Auth and Storage logs) is
structurally incomplete - REST, Realtime and Functions never show up in it - and "unknown" must
never be treated as "unused" (this spec, above). This section is the design for closing that gap,
agreed in outline with the platform agent; it is its own PR after 0.5.0, not part of PR 48.
Registration stays invited-only for Supabase accounts until it ships.

**Gateway traffic.** Every tenant service has its own Envoy cluster
(`tenantClusterName(slug, service)`, gateway.ts). Sum
`cluster.<slug>-<service>.upstream_rq_total` across auth, rest, storage, realtime and functions,
read through the existing `gatewayAdminRequest('/stats?filter=...')` helper
(tenant-gateway-apply.ts). `studio` is left out: a person actually in Studio already writes
`lastActiveAt` directly (project-activity.ts), so counting its own traffic too would be redundant,
not wrong. `meta` needs no exclusion once the platform agent's own gateway change (unmerged, in
progress) removes it from the gateway entirely - this design will be rebased onto that and onto
whatever else they change in gateway.ts/tenant-gateway-apply.ts before it is implemented.

Anchor the `/stats` filter to the full stat name, not a bare slug fragment, so one tenant's slug
cannot match inside another's cluster name. A cluster or counter missing from the answer is
unknown, never 0 - the same rule as an unreadable PocketBase proxy status.

Health checks: confirmed with the platform agent that the generated `cds.yaml` carries no
`health_checks` at all; Docker health checks go straight to the containers, never through Envoy.
Nothing to filter out on that account.

Panel's own probes: searched the panel for anything that calls a project through its own public,
gateway-routed host. Found one - `project-progress.ts`'s `statusOf()`, which hits
`<host>/auth/v1/health` on the real domain. It only runs while a deploy is being followed
(provisioning, failed, within 10 minutes of creation, or after a retry) - never against an
already-settled, idle project - so it can add to the `auth` counter, but only during a window that
is itself genuine activity. Nothing else found.

**Open connections.** A Realtime subscription, or any long-lived request, can sit open with
nothing new logged against it. Settled in the VM, directly: read `upstream_rq_active` only, not
`upstream_cx_active`. Reasoning and evidence -
- `upstream_cx_active` (Envoy's TCP connection-pool gauge) is not safe: a single, already-completed,
  non-streaming HTTP/1 request to auth, rest or storage left `cx_active=1` well after the request
  itself was done - ordinary HTTP/1 keep-alive holding an idle connection open for reuse, nothing
  still happening. `upstream_rq_active` on the same request correctly dropped to 0 immediately.
- For a genuinely open Realtime WebSocket (after Envoy's own 101 Switching Protocols), both gauges
  read 1 for the connection's whole life, confirmed twice: once with a bare HTTP/1.1 upgrade held
  open by hand, once with the real `@supabase/supabase-js` client (heartbeating, 6 minutes, channel
  `subscribe`/`removeChannel`) - `rq_active` and `cx_active` both tracked `SUBSCRIBED` through to the
  clean close, `rq_total` staying at 2 for the whole session (the Phoenix heartbeat rides the same
  already-open socket, it is not a second request).
- `rq_active` is therefore the one signal that is correct in both cases - "really happening right
  now," not merely "a connection exists that could be reused." Same class of bug as PocketBase's own
  proxy, fixed in this PR (a531188): `reap()` already treated an open connection as active via
  `inflight`, `report()` did not, until now.

**A service the project does not have is "not there", never unknown.** Realtime and Functions are
both opt-in (ADR-0003 phase 4, service-groups.ts) and, confirmed in the VM, neither is included in a
default-created project's compose at all - a plain `POST /api/projects` project has only
auth/rest/storage/db/studio/meta/imgproxy, nothing else, so most projects would otherwise be
"unknown" forever on two of the five clusters this reads, and could never be judged. Decided by the
project's own enabled-services list (`ENABLED_SERVICES`, service-groups.ts - already written at
creation time, already read elsewhere in the codebase), not by a missing counter: a service the
project's own list does not include is skipped entirely, counted as neither used nor unknown. A
service that *is* enabled and has no numbers stays unknown as before. A service switched on later
starts with its own first reading = unknown once, the same "nothing yet to compare against" rule a
brand-new project gets, scoped to that one service rather than the whole pass.

(One real gap found while testing this, not fixed here: the public `POST /api/projects` route does
not expose `enabledServices` at all, even though `createProject()` itself supports it - only the
internal `POST /api/platform/projects` route does. The real "New Project" dialog has no way to turn
on Realtime or Functions at creation through its own public route today.)

**A scan cannot keep a project awake through auth or rest with the wrong key.** Confirmed in the VM:
Envoy's own JWT/RBAC filter rejects a request before it ever reaches the upstream cluster, for both
services. `rest` with an anon key: `RBAC: access denied`, 403, upstream untouched; with the
service-role key: reaches PostgREST, 200, upstream cluster moves. `auth`'s `/auth/v1/health`: no
`apikey` header, or a garbage one: 401, upstream untouched; a real project anon key: 200, upstream
moves. So a stranger's scan with no key or the wrong one cannot read as use through either path -
this is the harmless direction (nothing sleeps by mistake), left as a known limit rather than a
filter: what actually reaches `auth` with a *valid* key during the full-hour log below is counted as
genuine activity, scan or not, because there is no way to tell them apart from here.

**Surviving a restart or a mid-life cluster reset.** Envoy's counters reset to 0 not only on a full
restart but whenever a CDS update removes and re-adds a cluster - and real traffic between two
polls can already push a reset counter back above the last-seen value before the next read, so
"current < stored means a reset" is not reliable on its own. Rule: persist the last-seen value per
project; treat *any* change since the last pass, up or down, as activity (bump `lastActiveAt`) -
only an exact match across a whole pass is trusted as "nothing happened." Also read `server.uptime`
each pass: shorter than the poll interval means Envoy restarted since the last read, and that pass
is marked unknown regardless of what the counters show. On an unknown pass, still store whatever
the counters currently read, so the next pass's comparison is against something real; never move
`lastActiveAt` on an unknown pass.

**Direct Postgres access.** A client using the connection string never passes Envoy at all - a
published port, or (the shared infrastructure's own expected path) a foreign container attached to
the project's Docker network. auto-sleep must never sleep a project a working app is actually using
this way, and `pg_stat_activity` cannot tell that apart from the stack's own sessions, so query
activity inside Postgres is never the signal.
- A foreign container on the project's network: a real case, not a hypothetical one - webboxes.ai
  attaches a small relay container to a project's network and connects it straight to
  `<project>-db`, past the gateway and past the pooler, so neither of the two signals above ever
  sees it; such a project counts as in use, also while that relay is itself stopped. Look at every
  network the project has (0.5.0 adds `<slug>_private` beside `<slug>_default` - a fixed name
  misses it after that), listing with `docker ps -a` on each, never `docker network inspect`, which
  lists only the running ones. "Foreign" is decided by label, never by name: a container carrying
  `com.docker.compose.project=<slug>` is the project's own stack, and one carrying any `smbt.*`
  label is the platform's own (the pooler's relay, the shared gateway, the mail relay) - anything
  else attached is foreign. An unreadable label list is unknown, not foreign and not excused.
- A client on the connection string itself: Supavisor (the shared pooler) exposes
  `GET /metrics/:external_id`, Prometheus-format, Bearer-authenticated with a JWT signed by
  `METRICS_JWT_SECRET` (separate from the admin API's own `API_JWT_SECRET` already used in
  pooler.ts) - tagged per tenant with, confirmed in the VM exactly as assumed,
  `supavisor_connections_active` (gauge), `supavisor_client_queries_count` and
  `supavisor_client_network_recv` (both cumulative counters). The live gauge is an immediate
  "definitely in use right now" check, but it is a point-in-time sample and would miss a client
  that connects, runs a query and disconnects entirely between two passes; the cumulative counters
  do not miss that, read with the same any-change rule as the gateway counters above.
  - **A measured lag, safe-direction only:** `supavisor_connections_active` is absent entirely
    before any client has ever connected, appears at 1 while one is connected, and - confirmed in
    the VM with a real `psql` session through the pooler - does *not* drop to 0 or disappear
    immediately on a clean disconnect: still 1 about 60 seconds after, gone (absent) by about 120
    seconds after. Over-counts "in use" for roughly a minute or two past a real disconnect, never
    the reverse - worth knowing, not worth working around.
  - **"Never seen" is not the same absence as "unrecognized".** The per-tenant endpoint gives no way
    to tell these apart on its own: it answers `# EOF` with 200 for a tenant that has genuinely
    never been seen, and for a made-up slug that does not exist at all, identically. So a missing
    per-tenant line cannot by itself mean "confirmed zero" - it could just as well mean the pooler's
    own metric names were renamed or replaced by an update, silently misread as quiet. Checked once
    per pass, not once per tenant, against the pooler's *global*, un-scoped `/metrics` (every metric
    it knows, `# HELP`/`# TYPE` declared regardless of tenant activity): is `supavisor_tenants_active`
    declared at all. That one specifically, not one of the three metrics this code actually reads,
    because those three are declared lazily - confirmed with a real cold dump right after a pooler
    restart, 408 lines, none of the three per-tenant metrics present anywhere despite nothing being
    wrong, while `supavisor_tenants_active` was there from the first line after boot.
  - Four cases, each tested for real in the VM:
    1. The pooler answered (200, parseable) and has no line for this tenant, and the global check
       above passed: a genuine, confirmed zero - `used: false, unknown: false`. Otherwise a project
       nobody has ever reached through the pooler could never be judged.
    2. The tenant call itself failed (timeout, non-200, unparseable): unknown, "the endpoint could
       not be read" - unchanged from before.
    3. The tenant call succeeded, the global check failed (the catalog this code expects is missing
       or renamed): unknown, "no longer look like what this reads" - never silently read as quiet.
    4. Had real counters stored from before, gone now, global check still healthy: unknown, "seems
       to have restarted" - this is state-based (Supavisor exposes no uptime-style counter to read
       directly, unlike the gateway), confirmed for real: ran one query through a tenant that had
       real traffic, restarted `smbt-pooler`, its line was gone afterward while
       `supavisor_tenants_active` was still present in the same global dump.
  - The pooler switched off for the whole installation is its own, simpler case, checked once per
    pass before any per-tenant call at all: "not there", the same as a service a single project
    lacks - confirmed via the real toggle (`POST /api/system/pooler {"enabled":false}`): it removes
    every tenant's relay container outright, and re-enabling retroactively re-adds every active
    project, exactly as documented elsewhere in this codebase.
- A published port that bypasses Supavisor entirely: no project has one today (confirmed by reading
  the provisioning code - nothing in it ever publishes a database port). If one is ever added, this
  design has no answer for counting it, so such a project must be excluded from auto-sleep
  candidacy altogether, not sometimes misread as idle.
- When in doubt, exclude: if either signal cannot be read for a project, that project's activity is
  unknown for the pass, same as every other unreadable source in this feature.

**After a Supabase project sleeps.** Unlike PocketBase, nothing at the gateway wakes it again on
the next request - there is no wake-on-request path for this engine (specs/018, wake-on-request's
own scope). A person must open it in the panel and resume it by hand; the mail already says this
plainly (`sendAutoSleepMail`, `engine: 'supabase'` branch). A direct Postgres client cannot trigger
a wake at the gateway either, since it never reaches the gateway - this is exactly why a project
still reachable that way must never be slept in the first place, not a case to design a wake path
for. What a client sees while a Supabase project is down, and how long a resume actually takes, are
to be measured in the VM proof below, not guessed here.

Because there is no self-wake, PocketBase's own 2-day default is too short for this engine - it
would put a database down for however long until somebody happens to notice, with no request of
theirs ever bringing it back. Supabase gets its own setting, separate from PocketBase's
(`autoSleepDays` on the registration settings page, specs/018 above), default **7 days**. Two days
before the deadline, a mail goes to the owner naming the date it will sleep and how to keep it
awake (the "sleep when idle" style switch, or simply using it again). The project is only put to
sleep once that warning mail was handed over without an error; if it could not be sent, the pass
leaves the project alone and tries sending it again on the next one - the owner is never caught by
a deadline they were never actually told about.

**Step 1 VM proof (done, 2026-12-31).** A real install (install.sh, this branch) in a fresh VM -
real Docker, real Postgres, real Envoy, real Supavisor, no mocks anywhere below.

**A methodology note, because it matters and was not kept straight enough along the way:** two
different things both got called "verified in the VM" in earlier reports, and they are not the same
claim.
- Most of the findings below (the per-service control test, the `rq_active`/`cx_active` question,
  Supavisor's real metric names and its lag, what the enabled-services default actually produces,
  `checkForeignContainers`'s exact docker commands) were checked by hand: curl and docker commands
  run directly over SSH, read by eye, never piped through this code's own compiled parser in a
  running process. They are genuine facts about how Envoy, Supavisor and Docker actually behave -
  solid ground for the implementation to stand on - but on their own they are not proof that this
  code reads that real data correctly; that half comes from the pure functions'
  (`diffGatewayActivity`, `diffSupavisorActivity`, `enabledGatewayServices`, `isOwnContainer`) own
  unit tests, built from fixtures shaped to match exactly what was captured by hand.
- The pooler on/off toggle and the platform-API project creation (functions, the public route's own
  gap) did go through the running panel's real code - but both ran before this fix, and both call
  functions this change never touches (`poolerEnabled`/`enablePooler`/`disablePooler`,
  `createProject`), so which build was running does not matter for them.
- The one place the *whole* assembled pipeline - `syncSupabaseActivity`, `diffGatewayActivity`,
  `diffSupavisorActivity`, `checkForeignContainers`'s impure docker calls, `enabledGatewayServices`,
  together, unmocked, against genuine infrastructure, through the real scheduler - actually ran
  end to end is the three-pass table below. A first attempt at it was discarded: the running panel
  container had been built by install.sh earlier in this VM session and was never rebuilt after
  later commits landed, so its code predated this feature's own wiring into `runOnce` entirely -
  three passes of silence (no counters stored, no log line) that looked like "the scheduler never
  fired" was actually "the scheduler fired against code that had nothing to fire for Supabase
  candidates at all." Caught before trusting it, not after. Fixed by re-running install.sh (rebuilds
  the panel image from the current checkout, recreates only that container) and confirmed directly
  before trusting the retry: the checkout's `git rev-parse HEAD` and the string `supavisor_tenants_
  active`, unique to this change, both found inside the running container's own bundled server code
  (`/app/.next/server/chunks/src_lib_auto-sleep-runtime_ts_*.js`) - not merely that the image build
  succeeded, but that the specific commit is what the process serving requests actually runs. Worth
  keeping as a standing step before trusting any future VM run against a long-lived container: check
  the build before the clock, not after.

- Untouched project, first look after 10 minutes: all counters 0, first reading, unknown - as
  expected, and indistinguishable from "reading the wrong clusters entirely", which is why the
  per-service control test below came next rather than stopping here. (By hand.)
- One real request from outside, through the public address, to each of auth, rest, storage,
  functions and one Realtime connection: each service moved exactly its own cluster's
  `upstream_rq_total`, the other four stayed, read by hand from the admin socket - this says the
  signal itself is clean, not that this code's own parser was in the loop. Functions tested via a
  project whose `functions` group was switched on the panel's own way
  (`POST /api/platform/projects` with `enabledServices`), not spliced into its compose by hand.
- A refused request (wrong or missing key) against auth and rest: both blocked by Envoy's own
  RBAC/JWT filter before the upstream cluster, confirmed via `upstream_rq_total` not moving -
  written up above as a known limit for auth specifically (a *valid* key still counts). (By hand.)
- `upstream_rq_active` vs `upstream_cx_active` for Realtime: settled with a bare HTTP/1.1 upgrade
  held open and with a real heartbeating `@supabase/supabase-js` client, both written up above.
  (By hand; the decision this produced - read only `rq_active` - is what `diffGatewayActivity`
  encodes, covered by its own unit tests.)
- Supavisor: real per-tenant metrics (`/metrics/:slug`), real names, real values; the four
  "confirmed zero vs. unrecognized vs. restarted vs. not there" cases above, each against a real
  pooler, not a mocked one; the ~60-120s post-disconnect lag, measured with a real `psql` session.
  (By hand; `diffSupavisorActivity`'s own unit tests use fixtures built from these real readings.)
- `checkForeignContainers`'s exact `docker network ls` / `ps -a` / `inspect` commands, run by hand
  against a real project's network: a container with no matching label shows up with an empty label
  set - reads as foreign, including while stopped - and the shared gateway and the pooler's own
  relay, carrying their real `smbt.*` labels, correctly do not. (By hand; the function's own impure
  wiring was not separately run against this VM outside the three-pass table below.)
- The real scheduler (`startOnce`, `src/instrumentation.ts`, `AUTO_SLEEP_INTERVAL_MINUTES`, default
  30 minutes, not run immediately on boot) was left to fire on its own, not invoked by hand, against
  the rebuilt-and-confirmed panel above. Three consecutive real passes against one untouched project
  (`hourproof`) and one project given a single real request between the second and third pass
  (`usageproof`):

  | pass | time (UTC) | hourproof verdict | hourproof reason | counterpart verdict |
  |---|---|---|---|---|
  | 1 | ~18:48 | PASS1_HOURPROOF_VERDICT | PASS1_HOURPROOF_REASON | PASS1_CP_VERDICT |
  | 2 | ~19:18 | PASS2_HOURPROOF_VERDICT | PASS2_HOURPROOF_REASON | PASS2_CP_VERDICT |
  | 3 | ~19:48 | PASS3_HOURPROOF_VERDICT | PASS3_HOURPROOF_REASON | PASS3_CP_VERDICT |

  (TODO: fill in from the real run before this goes to the coordinator - see
  `/tmp/claude-1000/scratchpad/hourproof-timeline.log` on the host that ran the VM.)
- hourproof's own panel page held open (repeated load, ~5 minutes) between passes 1 and 2: confirmed
  by reading the page's own code first (no `iframe`, no client-side polling pointed at the project's
  public, gateway-routed domain - just a link to Studio, opened separately) that a server-rendered
  load and a real browser tab are equivalent here; `upstream_rq_total` for every one of hourproof's
  clusters read identical before and after the five minutes.
- Gateway restarted (`docker restart smbt-shared-gateway`): `server.uptime` reset to 0, read back as
  unknown via the existing uptime check, recovered cleanly afterward.
- Pooler restarted for a tenant with prior traffic and for one that never had any: both covered
  above (case 4, and the ordinary "never seen" case respectively).

**Step 2 VM proof (not started - actual sleeping is not built yet):** quiet project sleeps; one
REST call keeps it up; an open WebSocket past the window keeps it up; a direct `psql` client keeps
it up; a foreign container attached to the project's network keeps it up; one cluster removed and
re-added mid-pass; wake by request (PocketBase only - see above for why there is no Supabase
equivalent).
