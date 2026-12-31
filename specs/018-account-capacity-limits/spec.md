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

## Auto-sleep: counting Supabase activity (design, 2026-12-31, not yet built)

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
nothing new logged against it. Check both `cluster.<slug>-<service>.upstream_cx_active` (active
connections) and `upstream_rq_active` (active requests) on all five services, not only realtime -
a pooled idle connection can hold `cx_active` above 0 for a while even with nothing really
happening (harmless to read as active here, the safe direction), and it is not yet verified which
gauge actually holds for an upgraded WebSocket's whole life. The VM proof must settle this before
the implementation relies on either alone. Same class of bug as PocketBase's own proxy, fixed in
this PR (a531188): `reap()` already treated an open connection as active via `inflight`, `report()`
did not, until now.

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
  pooler.ts) - tagged per tenant with, among others, the number of currently-connected clients and
  cumulative query counts and network byte counts. The live "connected clients" gauge is an
  immediate "definitely in use right now" check, but it is a point-in-time sample and would miss a
  client that connects, runs a query and disconnects entirely between two passes. The cumulative
  counters (query count, network bytes) do not miss that: read them with the same "any change is
  activity" rule as the gateway counters above, so a connection that closed before the next poll
  still shows up as a bump the next time it is read. Not yet verified: that these counters stay
  per tenant, and that they survive the pooler's own restart - treat a pooler restart the same as
  the gateway's (an unknown pass via its own `server.uptime`-equivalent, if Supavisor has one, or
  the same any-change rule otherwise), and the VM proof must show that the platform's own sessions
  (pooler administration, backups, migrations) do not themselves move these counters - otherwise a
  project could never be read as quiet at all.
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

**VM proof, once this is implemented:** quiet project sleeps; one REST call keeps it up; an open
WebSocket past the window keeps it up; a direct `psql` client keeps it up; a foreign container
attached to the project's network keeps it up; Envoy restarted; one cluster removed and re-added;
the admin API unreachable; wake by request (PocketBase only - see above for why there is no
Supabase equivalent).
