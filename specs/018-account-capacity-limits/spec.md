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
each pass: shorter than the real elapsed time since this project's own last successful read (never
the configured interval - a slow or missed pass must not forgive a restart that genuinely happened
in a longer-than-usual gap) means Envoy restarted since the last read, and that pass is marked
unknown regardless of what the counters show.

**Evidence of use is never thrown away just because something else about the same pass is
unknown.** The general rule, found missing on the coordinator's review of the first cut of this
code: a difference that proves use counts as used, whatever else about the pass is unknown -
"unknown" only ever replaces what would otherwise be a *quiet* reading, never a used one. Four
places this mattered in practice:
- A restart is still marked unknown (the counters before it are gone, so the full picture is
  genuinely incomplete) - but any counter already above 0, or a connection already open, since that
  restart is real use that happened after it, not before it, and is reported as used all the same.
  Reading it as "unknown, nothing used" the way an earlier cut of this code did would have
  discarded a real request simply for landing moments after a redeploy.
- A single enabled service the gateway could not read for one pass keeps its own last known number
  (not dropped to empty) while the services that *were* read still update normally - and if one of
  those still-readable services shows a real change, the pass reads as used even though the one
  unreadable service stays its own kind of unknown.
- The gateway's admin API failing to answer at all now keeps the previous baseline completely
  untouched, rather than replacing it with an empty one - an earlier cut of this code did the
  latter, which would have silently thrown away a real baseline and let traffic during the outage
  go unnoticed forever after. (This also fixed a bug of the same shape in an existing unit test,
  below.)
- The pooler's own 25-minute too-stale-to-trust guard (below) is itself an "unknown" branch for the
  same reason - but if the tenant's own counters moved anyway, or a client is connected right now,
  that is used, not unknown, regardless of how long the gap was.
On an unknown pass that is not itself overridden by one of the cases above, still store whatever the
counters currently read, so the next pass's comparison is against something real; only move
`lastActiveAt` when the pass itself read as used.

**The restart margin's sign.** `GATEWAY_RESTART_MARGIN_SECONDS`/`SUPAVISOR_RESTART_MARGIN_SECONDS`
(both 60s) bias toward calling a borderline case a restart, not away from it:
`uptimeSeconds < realElapsedSeconds + MARGIN`, not `uptimeSeconds + MARGIN < realElapsedSeconds`.
An earlier cut of this code had the sign the other way round, which forgives a restart that happened
in the first minute after the last reading - exactly the minute most likely to hold real use the old
code would then have missed entirely. One extra unknown pass costs nothing; a missed restart risks
reading real use as if it never happened.

**Direct Postgres access.** A client using the connection string never passes Envoy at all - a
published port, or (the shared infrastructure's own expected path) a foreign container attached to
the project's Docker network. auto-sleep must never sleep a project a working app is actually using
this way, and `pg_stat_activity` cannot tell that apart from the stack's own sessions, so query
activity inside Postgres is never the signal.
- A foreign container on the project's network: a real case, not a hypothetical one - another app
  on the same server attaches a small relay container to a project's network and connects it
  straight to `<project>-db`, past the gateway and past the pooler, so neither of the two signals
  above ever sees it; such a project counts as in use, also while that relay is itself stopped. Look at every
  network the project has (0.5.0 adds `<slug>_private` beside `<slug>_default` - a fixed name
  misses it after that), with `docker ps -a`, never `docker network inspect`, which lists only the
  running ones - confirmed again in the VM with a real stopped container, absent from
  `docker network inspect`'s own output for its network while still showing up in `docker ps -a`.
  "Foreign" is decided by label, never by name: a container carrying
  `com.docker.compose.project=<slug>` is the project's own stack, and one carrying any `smbt.*`
  label is the platform's own (the pooler's relay, the shared gateway, the mail relay) - anything
  else attached is foreign. An unreadable label list is unknown, not foreign and not excused.
  Batched once for the whole pass (one `docker network ls`, one `docker ps -a`, one `docker inspect`
  for only the containers on a network this pass cares about) rather than once per project - the
  same check, ~500 docker calls a pass down to 3 at 100 projects, since it almost never finds
  anything. **A known, accepted gap from that:** a container attached and fully detached again
  within a single interval between two passes (now 15 minutes) is never seen either way - this was
  already true checking per-project every pass, since a pass is still a point-in-time sample, and
  checking more often than the interval itself defeats the point of batching it once per pass.
- A client on the connection string itself: Supavisor (the shared pooler) exposes Prometheus-format
  metrics, Bearer-authenticated with a JWT signed by `METRICS_JWT_SECRET` (separate from the admin
  API's own `API_JWT_SECRET` already used in pooler.ts), at two different endpoints with two
  different, confirmed-in-the-VM lifetimes - this distinction took two real tries to get right, and
  is the reason the final design below reads only one of them:
  - `GET /metrics/:external_id`, scoped to one tenant. **Not read by this code at all, for a reason
    found the hard way.** First assumed (like the gateway's own counters) to be a lasting, cumulative
    record. It is not: a real, careful, repeatedly-timed test (connect, hold 15 seconds, disconnect,
    then poll every 30 seconds) showed the tenant's *entire* entry there - cumulative counters
    included, not just the live connection gauge - gone (back to a bare `# EOF`) within 30 seconds of
    disconnect, and still gone 4 minutes later. A quicker, sub-second connection never registered
    there at all. Reading Supavisor's own source settles why: `lib/supavisor/tenants_metrics.ex`
    (v2.9.12) polls every `@check_timeout 10_000` (10 seconds) and runs `Cachex.del(Supavisor.Cache,
    {:metrics, tenant})` for any tenant whose connection pool has disappeared since the last tick;
    `lib/supavisor_web/controllers/metrics_controller.ex`'s `tenant/2` action serves exactly that
    cache entry (`Cachex.get(Supavisor.Cache, {:metrics, tenant})`, `%{}` when absent). A first version
    of this code shipped reading this endpoint anyway, treating "had real counters, now gone" as "the
    pooler restarted" - a bug that would have made *any* project ever queried through the pooler even
    once read as permanently unknown on every later pass, exactly backwards for a feature meant to
    never sleep something in use. Caught before being reported as done; see the fix note below.
  - `GET /metrics`, global and un-scoped - every tenant's own lines together, plus
    `supavisor_tenants_active` (declared from the moment the pooler boots, before any tenant has ever
    connected - the catalog-recognition check below) and
    `supavisor_prom_ex_application_uptime_milliseconds_count` (the pooler's own uptime, read exactly
    like the gateway's `server.uptime`). This is the endpoint this code actually reads, once per pass
    for every candidate together, not once per tenant. Its own controller action (`index/2`) reads
    straight from the live Peep/PromEx store (`PromEx.get_cluster_metrics()` →
    `Peep.Persistent.fetch(...)`), which is *not* cleared on the pool-disappears tick above - it is
    only swept by `lib/supavisor/metrics_cleaner.ex`'s mark-and-sweep.
  - **How long a quiet tenant's lines really survive there - worked out twice, the first time wrong.**
    `metrics_cleaner.ex` runs every `@interval :timer.minutes(30)`; `mark/3` marks a tenant's series
    the moment `tenant_down?/1` (a plain ETS/Registry lookup, no debounce of its own) is true, and
    `sweep/4` deletes whatever was marked on the *previous* tick. First read as "up to two cycles,
    about 60 minutes" - true for the *longest* a line can survive, but the coordinator's own re-check
    of the same math caught that this is not the number that matters: a tenant whose pool happens to
    go down *just before* a mark tick is marked immediately and swept one tick later, so the real
    *minimum* survival is one cycle, about 30 minutes - and that minimum equalled this feature's own
    old default interval outright, meaning a pass landing even a few seconds late could already miss a
    used-then-swept tenant purely by the phase of the sweep, not a safe margin at all. One more layer,
    found while checking this: `tenant_down?/1` reflects the tenant's *pool process*, not its clients -
    `lib/supavisor/manager.ex`'s `check_subscribers` (`@check_timeout 120_000`, restarted by every
    client disconnect/connect) only stops an idle pool about 120 seconds after its last client leaves.
    So the full real minimum, client-disconnect to line-gone, is about 30 minutes plus that ~120
    seconds, not exactly 30 - confirmed for real in the VM besides being read from the source: a
    tenant's lines were still present in this dump several minutes after the same connection had
    already vanished from its own per-tenant view, consistent with this math, and a side log polling
    this dump once a minute around a deliberately worst-cased query (see the VM proof below) measured
    the real moment it disappeared rather than relying on the calculated one.
  - **The real design, after all three corrections:**
    1. Once per pass: fetch the global dump. If the call itself fails, every Supabase candidate's
       pooler signal is unknown this pass, "the endpoint could not be read" - never silently read as
       "not there."
    2. If it answers but does not declare `supavisor_tenants_active` at all, the catalog this code
       expects is missing or renamed: unknown for every candidate, "no longer look like what this
       reads" - never silently misread as quiet.
    3. The pooler's own uptime, read from this same dump, shorter than the real elapsed time since
       *this* project's own last successful pooler read (never the configured interval alone, the
       same correction the gateway's own check got - a pass running late, against a longer real
       gap than the setting implies, must still catch a restart that happened somewhere in it): the
       real restart signal, the same shape as the gateway's own uptime check - unknown, "the pooler
       restarted since the last pass," though any queries already counted, or network bytes moved,
       or a client already connected since that restart still read as used (see "Evidence of use is
       never thrown away," above). Read this way, not inferred from a vanished line (the bug
       above), because an ordinary quiet tenant and a real restart cannot otherwise be told apart.
    4. Per project, not per the installation's setting: if more than 25 minutes (5 minutes under the
       real ~30-minute minimum above) have really passed since *this* project's own pooler reading
       was last trustworthy (`StoredSupavisorCounters.lastReadAt`, refreshed on every pass that gets
       this far) - whether from a missed pass, a panel that was down, a slow pass, or simply a longer
       `AUTO_SLEEP_INTERVAL_MINUTES` than this code was built around - a quiet reading now cannot be
       trusted as confirmed: unknown, "too long since Supavisor was last read successfully to trust a
       quiet reading." The *setting* is never what this checks, because a setting is not what actually
       elapsed - `AUTO_SLEEP_INTERVAL_MINUTES`'s own default is now **15 minutes**, not 30, specifically
       so the real gap between passes stays comfortably under that 25-minute line even on an ordinary
       pass, not just a fast one.
    5. Otherwise, each candidate's own lines are pulled out of that one shared dump
       (`findTenantMetric`). No line for this tenant at all: a genuine, confirmed zero -
       `used: false, unknown: false` - stored as an explicit `{queries: 0, networkBytes: 0, lastReadAt}`
       rather than null, so a line that appears for the first time on a later pass compares against a
       real baseline and reads as used, not as an unexplained first reading. A real line: the same
       any-change rule as the gateway's cumulative counters, plus the live connection gauge for
       "definitely in use right now."
  - **What running the counting pass twice as often actually costs.** `checkForeignContainers` is the
    one part of this that scales per project, not once per pass: one `docker network ls` plus, per
    network (two today), one `docker ps -a` and one `docker inspect` - about 5 docker subprocess calls
    and one database lookup per Supabase project, every pass, while the gateway and Supavisor reads
    stay at one call each for the whole pass regardless of project count. At 100 Supabase projects,
    moving the default from 30 to 15 minutes doubles this feature's own load from roughly 1,000 to
    roughly 2,000 docker subprocess calls an hour (and 200 to 400 database lookups), nothing else in
    the pass scaling with the interval at all.
  - The pooler switched off for the whole installation is its own, simpler case, checked before any
    of the above: "not there", the same as a service a single project lacks - confirmed via the real
    toggle (`POST /api/system/pooler {"enabled":false}`): it removes every tenant's relay container
    outright, and re-enabling retroactively re-adds every active project, exactly as documented
    elsewhere in this codebase.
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
  Supavisor's real metric names, what the enabled-services default actually produces,
  `checkForeignContainers`'s exact docker commands) were checked by hand: curl and docker commands
  run directly over SSH, read by eye, never piped through this code's own compiled parser in a
  running process. They are genuine facts about how Envoy, Supavisor and Docker actually behave -
  solid ground for the implementation to stand on - but on their own they are not proof that this
  code reads that real data correctly. One earlier report of this section's own per-service control
  test said its result was "read back through this code's own parser, not curl-by-eye" - that was
  wrong; it was read by hand, the same as everything else in this bullet, and the sentence above is
  the corrected account. The parser-correctness half of the claim instead comes from two places: the
  pure functions' (`diffGatewayActivity`, `diffSupavisorActivity`, `enabledGatewayServices`,
  `isOwnContainer`) own unit tests, and - added after the coordinator pointed out that fixtures
  "shaped to match" what was seen by hand do not prove the real parser reads real output - six real,
  unedited captures (only renamed) now run through the real parsing functions directly, in
  `tests/supabase-activity.test.ts`.
- A measured lag reported earlier for Supavisor ("still 1 about 60 seconds after a disconnect, gone
  by about 120 seconds") turned out to describe the *global* `/metrics` endpoint's view of a
  disconnected tenant, not the *per-tenant* `/metrics/:slug` endpoint the code was then reading -
  the two were not kept apart carefully enough at the time. A later, more careful repeat (fixed
  timestamps, 30-second polling) found the per-tenant endpoint's own view gone within 30 seconds, not
  60-120 - and, worse, this same conflation hid a real correctness bug (see the design section
  above): the per-tenant endpoint's fast, ordinary decay had been mistaken for a restart signal.
  That shipped, was caught before being reported done, and the whole design now reads the global
  endpoint instead, with the real restart signal being the pooler's own uptime.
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
- A second, different silent failure found the same way - caught, not shipped: a build-matches-
  checkout three-pass run came back with every counter still null and not one `[auto-sleep]` log
  line anywhere, even though the scheduler had genuinely fired three times on schedule. Cause:
  `listCandidates` requires `owner.projectLimit not null` (self-registered accounts only, by
  design - the owner's own projects are never candidates), and the VM's three test projects had
  been created straight under the install's own account, whose `projectLimit` was null - so every
  pass found zero candidates and `runOnce` returned with nothing printed at all for that case. The
  code was behaving correctly; the VM's own test setup was the bug, and nothing said so. Fixed in
  two ways: the VM fix (give that account a real `projectLimit`), and a code fix that should have
  been there from the start - `runOnce` now prints one summary line every pass, candidates or not
  (count, used, unchanged, unknown), and a unit test pins the real query's own `where` shape down
  directly, since a project-level mock cannot otherwise simulate what a missing owner limit does to
  it.
- A third, found testing the foreign-container fix against the VM: `src/lib/shell.ts`'s shared
  `run()` kept only the last 20,000 characters of a command's stdout, unconditionally - fine for a
  short log or an error message, silently wrong for the batched `docker inspect` call over every
  container on a pass's networks, which `docker ps -a` lists newest-first, so the freshly attached
  foreign container (exactly what the check exists to catch) was the one most likely cut. First fix
  (raise the cap) was rejected on review: a bigger fixed cap still drops the beginning without
  saying so, just at a bigger size - the pooler's own global dump and `docker inspect`'s own output
  both grow with the install, so the same silent drop would recur. Settled instead on two modes:
  the short tail stays the default, right for an error message; an opt-in `full` mode never
  truncates and fails outright past a generous 32 MB limit instead, with a clear stderr message -
  for the counting pass a failure already means unknown via the ordinary `code !== 0` path, never a
  silent quiet. Three tests pin this down (the default still truncates; `full` survives past the old
  cap; `full` fails outright past the new one).
- A fourth: `startOnce`'s own scheduled tick called `runOnce()` with no options at all, so every
  real pass fell back to `runOnce`'s own 180-minute default `windowMinutes` regardless of
  `AUTO_SLEEP_INTERVAL_MINUTES` - found live, not guessed, when a gateway and pooler restart during
  the fast 3-minute VM test still read "restarted" two full passes later, well past the point a
  3-minute-real interval should have cleared it. In production, at the real 15-minute interval, an
  ordinary gateway or pooler redeploy would have read every Supabase project as unknown for up to
  three hours, not ~20-30 minutes. Fixed by having `startOnce` pass its own computed interval
  through as `runOnce`'s `windowMinutes`, pinned down with a test using fake timers that fails
  without the fix and passes with it (confirmed both ways before trusting it).
- A fifth round, from a read of the counting code itself rather than a VM run - five more real
  bugs, each given a failing test first: (1) `diffSupavisorActivity`'s restart and
  too-stale-to-trust branches stored `nextCounters: previous` unchanged, so `lastReadAt` never
  advanced and a project once flagged could never be judged again - both now store the pass's own
  real reading with a fresh `lastReadAt`, verdict unknown once, same as the owner-limit and
  `startOnce` fixes above in spirit: never stuck forever on one bad pass. (2) `findTenantMetric`
  returned only the first matching Prometheus line for a tenant; a real dump carries one line per
  label combination (user, pool mode), so a tenant with two users or both transaction and session
  mode already has more than one line for the same metric - now summed. (3) The batched
  `docker inspect` line parsing split on every `|`, but a container's own label can contain one (a
  Traefik rule such as `` Host(`a`) || Host(`b`) ``) - `JSON.parse` then got a truncated fragment and
  threw, uncaught, outside any per-project try/catch, ending the whole pass, PocketBase candidates
  included. Splits on the first `|` only now; a parse failure anywhere in the batch makes the
  foreign-container signal unknown for everyone that pass instead of throwing past the function at
  all. (4) `diffGatewayActivity`'s restart check compared the gateway's own uptime against the
  *configured* interval, not the real gap since this project was last read - `StoredGatewayCounters`
  now carries its own `lastReadAt`, the same pattern Supavisor's side already had. (5) Supavisor
  uptime `null` was silently read as "no restart" (`null < interval` is `false`); fixed to its own
  explicit unknown reason, matching what the gateway side already did. An active Supabase project
  missing from the network map entirely (no entry at all for its own slug, as opposed to the map
  itself failing to read) read as "nothing foreign" - a real project always has at least one
  network, so a missing entry means the map did not cover it, not that it found nothing; now
  unknown. Also simplified the gateway's own per-project stats filter, previously one alternation
  joined per candidate (grows without bound, would eventually be refused by the admin API at enough
  projects) into one fixed pattern for every project at once, matched the same way the pooler's
  global dump already is.
- A sixth round, from the coordinator's own read of the fifth round's fix: evidence of use was
  still being thrown away on several of the very unknown passes the fifth round introduced - see
  "Evidence of use is never thrown away," in the design section above, for the four cases this
  covers and the reasoning behind each. Besides that general fix, two more, both pinned down with a
  test that fails first: (1) `diffSupavisorActivity`'s own restart check still compared the
  pooler's uptime against the *configured* interval, the exact bug the fifth round had already
  fixed on the gateway's side alone - now uses the real elapsed time since this project's own last
  read, the same as the gateway. (2) The restart margin on both sides had its sign backwards
  (`uptime + margin < elapsed`, forgiving a restart in the margin's own first minute) - flipped to
  `uptime < elapsed + margin`, so a genuinely ambiguous case now reads as a restart rather than as
  "nothing happened." Also, while fixing this round's own points: the existing unit test asserting
  an unreadable gateway "still stores whatever it saw" was itself pinning the bug in point (3) of
  the evidence rule above - rewritten to assert the corrected behavior (the old baseline, kept
  untouched) instead. About 11,900 lines of raw, unedited dumps across `tests/fixtures/supavisor/`
  were cut down to the lines each test actually reads plus a few real neighbouring lines (down to
  124 lines total) - the "real raw captures" tests above still run the same real, unedited bytes
  through the real parsers, just a shorter real excerpt of them, not a hand-shaped stand-in.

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
- Supavisor: real metric names and values, at both its endpoints, against a real pooler, not a
  mocked one - including the per-tenant endpoint's own fast decay (gone within 30 seconds of a real
  disconnect, never registering at all for a sub-second connection) that led to abandoning it and
  reading the global dump instead, and the real source citations for why the two endpoints differ
  (see the design section above). Every one of the five cases there - endpoint unreadable, catalog
  unrecognized, interval too long for the real cleanup cycle, restarted, confirmed zero/used - each
  against real infrastructure, not a mock. (By hand for the infrastructure facts themselves;
  `diffSupavisorActivity`'s own unit tests cover the logic, and six real, unedited raw captures -
  not hand-shaped text - are now run through the actual parsing functions in
  `tests/supabase-activity.test.ts`'s own "real raw captures" block, see tests/fixtures/supavisor/.)
- `checkForeignContainers`'s exact `docker network ls` / `ps -a` / `inspect` commands, run by hand
  against a real project's network: a container with no matching label shows up with an empty label
  set - reads as foreign, including while stopped - and the shared gateway and the pooler's own
  relay, carrying their real `smbt.*` labels, correctly do not. (By hand; the function's own impure
  wiring was not separately run against this VM outside the three-pass table below.)
- The worst-cased ~45-minute real-time timing attempt above this bullet in an earlier draft (timed
  deliberately against Supavisor's own ~30-minute mark-and-sweep tick) was abandoned on the
  coordinator's own direction: it already had a reliable number from an earlier, separate measured
  run (the global dump holding a closed connection's line for ~32-33 minutes, well past
  `SUPAVISOR_SAFE_ELAPSED_SECONDS`'s own 25-minute margin), and what a fast run at a shortened
  interval can check - the pipeline's correctness, not Supavisor's own timing, already proven - is
  worth more per minute spent. Replaced with the table below.
- The real scheduler (`startOnce`, `src/instrumentation.ts`), left to fire on its own at a
  shortened `AUTO_SLEEP_INTERVAL_MINUTES=3` for this run only (never 3 in production - see the
  design section above for why even 15, not 30, is the production default), against the
  rebuilt-and-confirmed panel, build verified against the checkout before trusting each run (the
  same check as every earlier attempt) - five candidates sharing one account
  (`vmtest@example.test`, given a real `projectLimit` for this test, see the owner-limit bullet
  above): `hourproof` (untouched throughout), `usageproof` (one real gateway request between
  passes 2 and 3), `poolerproof` (one real `select 1` through the pooler between passes 2 and 3),
  and `fnproof`/`rtproof` (sharing the same owner, so also candidates, left alone throughout - a
  check that correctly finding more candidates than intended changes nothing for the ones that
  were not touched).

  | pass | gateway/pooler (usageproof) | pooler (poolerproof) | untouched (hourproof) |
  |---|---|---|---|
  | 1 (first reading) | unknown, first reading | unknown, first reading | unknown, first reading |
  | 2 (confirmed quiet) | unchanged | unchanged | unchanged |
  | 3 (real traffic sent before this pass) | **used** - gateway `requestTotal` auth:1, rest:3 | **used** - supavisor queries:1, networkBytes:753 | unchanged |
  | 4 (confirmed quiet again) | unchanged (counters held, no further use) | unchanged | unchanged |

  All four passes matched exactly what the design predicts, confirming the gateway and pooler
  halves of the pipeline both work end to end against real infrastructure, not mocks (verified by
  querying the database directly - the snapshot endpoint used for a first attempt at this table
  turned out not to serialize `activityCounters`/`lastActiveAt` at all, a harness bug, not a product
  one, caught before trusting a table built on it).
- The foreign-container case needed its own pass, run separately after the shell.ts truncation bug
  above was found and fixed: a one-off `alpine:3` container, no compose/smbt labels, attached to
  `hourproof`'s own network and then stopped (`docker ps -a`, not `docker network inspect` - see
  the design section). Confirmed via the database directly: `hourproof.lastActiveAt` moved to the
  real pass time while `usageproof`/`poolerproof` kept their prior timestamps unchanged in the same
  pass - the foreign-container signal flips the right project and only that one.
- Restart fixtures, run again after the fifth round of bugs above (`startOnce`'s own `windowMinutes`
  chief among them - this is exactly the case it was found from): `smbt-shared-gateway` and
  `smbt-pooler` restarted together; the very next pass (within the real 3-minute interval) correctly
  read every candidate as unknown, `lastActivityUnknownReason` naming both "the gateway restarted
  since the last pass" and "the pooler restarted since the last pass"; the pass after that, once
  real elapsed time genuinely cleared the restart window, correctly read every candidate back to a
  clean, reason-free "nothing happened" - confirming both the gateway's own new real-elapsed-time
  restart check and the `startOnce` interval fix together, not separately. The panel itself was then
  restarted too: the next scheduled pass fired on the same real cadence and read the existing,
  already-stored counters normally (a clean "nothing happened," not "first reading" again) -
  confirming a panel restart loses no baseline, since every reading comes from the database, never
  from anything held in the process's own memory.
- hourproof's own panel page held open (repeated load, ~5 minutes), from an earlier run of this
  same check: confirmed by reading the page's own code first (no `iframe`, no client-side polling
  pointed at the project's public, gateway-routed domain - just a link to Studio, opened
  separately) that a server-rendered load and a real browser tab are equivalent here;
  `upstream_rq_total` for every one of hourproof's clusters read identical before and after the
  five minutes.
- **The two-user / two-port case, measured for real (requested by the coordinator's own review -
  the spec had this only as a reason, never as a result).** One project (`hourproof`), two real
  database roles each sending one real query through a different port: `postgres` via
  `postgres.hourproof-1798735436996`, `sslmode=require`, through 16543 (transaction mode, port
  6543 inside the VM); `authenticator` via `authenticator.hourproof-1798735436996`, same mode,
  through 15432 (session mode, port 5432). The real global dump taken right after shows two
  separate lines for the same tenant, one per user/mode pair - this is `findTenantMetric`'s own
  reason for summing rather than taking the first line it finds:
  ```
  supavisor_client_queries_count{...,mode="transaction",...,tenant="hourproof-1798735436996",...,user="postgres"} 1
  supavisor_client_queries_count{...,mode="session",...,tenant="hourproof-1798735436996",...,user="authenticator"} 1
  supavisor_client_network_recv{...,mode="transaction",...,tenant="hourproof-1798735436996",...,user="postgres"} 785
  supavisor_client_network_recv{...,mode="session",...,tenant="hourproof-1798735436996",...,user="authenticator"} 790
  ```
  Run through the real `parsePrometheusMetrics`/`findTenantMetric` functions against this exact
  dump, not just added by hand: `findTenantMetric(stats, 'supavisor_client_queries_count',
  'hourproof-1798735436996')` → **2**; `findTenantMetric(stats, 'supavisor_client_network_recv',
  'hourproof-1798735436996')` → **1575** - the real sum of both real lines, confirming the fix from
  the fifth round above against real multi-line output, not only its own unit tests.
- **A restart with one real request right after it, measured for real (requested by the
  coordinator's own review, point A).** `smbt-shared-gateway` and `smbt-pooler` restarted together;
  one real `rest` request sent through the gateway and one real query sent through the pooler, both
  landing 4 seconds after the restart. Read back immediately after: the gateway's own
  `server.uptime` was 25s, `cluster.hourproof-1798735436996-rest.upstream_rq_total` was **1** (the
  one real post-restart request, a fresh counter that would have been invisible at 0 under the
  pre-fix code); the pooler's own uptime was 6.883s,
  `supavisor_client_queries_count{tenant="hourproof-1798735436996",...}` was **1** (the one real
  post-restart query). Both real readings, run through the real `diffGatewayActivity`/
  `diffSupavisorActivity` against a representative `previous` (a quiet baseline from ten minutes
  before the restart, the shape a real prior pass would have stored): both verdicts came back
  `unknown: true` (correctly still flagging the restart - what came before it is genuinely lost) and
  **`used: true`** (correctly not losing the real request and query that happened after it) -
  confirming the fix is not only consistent with the gateway/pooler's real post-restart behavior in
  the abstract, but reads this exact real scenario the way the design intends.

**Step 2 design note (write this down now, do not build it yet - the coordinator's own direction):**
the time a project has gone without use is not measured from the last pass alone - it counts from
the *later* of the last pass that read used and the last pass that read unknown. A project is only
a candidate to sleep once the full run of days required has passed with every single pass in that
run reading quiet - one unknown pass anywhere in the run resets the clock, the same way one used
pass would. This is the reason "unknown" must stay rare and short: a design where an occasional
unknown pass is cheap to absorb would let real use hide behind it; a design where unknown passes are
rare (this section's whole point) makes that an acceptable price instead of a loophole. Step 2 is
its own, later change - nothing above puts a Supabase project to sleep yet.

**Step 2 VM proof (not started - actual sleeping is not built yet):** quiet project sleeps; one
REST call keeps it up; an open WebSocket past the window keeps it up; a direct `psql` client keeps
it up; a foreign container attached to the project's network keeps it up; one cluster removed and
re-added mid-pass; wake by request (PocketBase only - see above for why there is no Supabase
equivalent).
