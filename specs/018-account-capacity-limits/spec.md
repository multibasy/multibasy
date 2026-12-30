# 018 Account limits and server capacity guards

**Input**: owner's decision, 2026-12-30, relayed by the coordinator: anybody may register and use
`db.webboxes.ai`; each account gets 2 active and 10 sleeping databases (both engines, across every
organization it owns), with reasonable rate limits by default.
**Milestone**: 0.5.0.
**Status**: planned; building now.

## Decision

- **Account limit** replaces the single `projectLimit` (self-registered accounts only; invited
  accounts and the owner stay unlimited): 2 active databases and 10 sleeping ones, counted across
  every organization the account owns, both engines together. Both numbers are owner settings.
  Enforced wherever a database becomes active or is created: panel, `/v1`, and MCP, and safe under
  two requests racing each other (a DB-level check, not a read-then-write in application code).
- **Sleeping**: a new project status. Containers stopped, data kept, one click to sleep or wake. A
  third active database is refused with a sentence that offers to sleep another one first.
- **Automatic sleep**: an unused self-registered database sleeps after N days (owner setting,
  default 2). A mail is sent before or at the moment it happens. PocketBase is excluded: it already
  wakes on request and stays that way. "Used" is measured without a helper process inside the
  Postgres container (see Open questions).
- **Full-server guard**: before a create or a wake, refuse with a clear sentence if fewer than G GiB
  of memory or D GiB of disk would be left afterward (owner settings, default 6 and 100). Counts a
  start already in progress as if it had already landed. This is the most important item: it
  protects `webboxes.ai`, `all0e` and everything else sharing this host, not only MultiBasy.
- **Registration limits**: per address and per network, and a ceiling of new accounts per day (owner
  settings, sensible defaults). Still needs a proven address first, as today. Reads the caller's real
  address from behind Traefik, not a header a client could forge.
- **Size limits**: for self-registered accounts, at minimum measured and shown; a refusal on upload
  where that is simple to add; otherwise this spec says exactly what plumbing it still needs.
- **Privacy link**: already a setting, not code (`PRIVACY_URL`, see `src/lib/privacy.ts`). Nothing to
  build; `https://webboxes.ai/multibasy-privacy` is a value for whoever configures the live install,
  which is outside what this session touches (live deploys are the platform agent's).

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

## Design choices

- `Project.status` gets a new value, `sleeping`, alongside the existing `active`/`paused`/`stopped`.
  The low-level action reuses the existing engine-agnostic `stopProject`/`startProject`
  (`src/lib/engines/lifecycle.ts`) — the same primitive the owner's own Pause/Resume already calls
  (ADR-0003). `sleeping` is kept distinct from `paused` on purpose: `paused` is anyone's own choice
  and never counts against a cap that may not even apply to that account; `sleeping` is the
  quota-relevant state and is what the 2-active/10-sleeping counts actually count.
- The reservation is one piece of SQL state per account (a row, or a count maintained by a
  transaction with the right isolation / a constraint), not a read in one query and a write in
  another: two requests racing for the same account's last active slot must not both succeed.

## Plan

1. Schema: `sleeping` project status; two new `PlatformSettings`-style owner settings for the active/
   sleeping limits, replacing `projectLimit`'s role for open registration; settings for auto-sleep
   days, memory/disk floors, registration rate limits.
2. One function, `reserveDatabaseSlot` (or similar), that every create/wake/restore/transfer path
   calls, racing-safe, used by the panel routes, `/v1`, and the MCP server alike. Returns a plain
   refusal sentence when it says no.
2a. Sleep and wake actions (stop containers / start them), reusing `stopServices`/`startServices`
    from the storage-restore work.
3. The full-server guard as its own check, called by the same create/wake paths, counting in-flight
   starts.
4. Auto-sleep: a scheduled job like the existing backup scheduler/idle reaper; the mail step reuses
   the existing mail sender.
5. Registration rate limits: per-address and per-network counters, real client address resolution
   behind Traefik (checked against how the gateway already does this elsewhere, not reinvented).
6. Size limits: measure and show first; a request-body-size refusal if the upload path already has
   a natural place for it; otherwise write down what is missing.
7. Tests for every limit above, including two requests at once; a VM walk with 3 accounts, looked at.

Delegating the parts with a clear, checkable end (schema migration, the sleep/wake action pair, the
mail step, size measurement) to a DS worker under this session's review; the shared slot-reservation
function and the full-server guard are built directly, since every other path depends on them being
right.
