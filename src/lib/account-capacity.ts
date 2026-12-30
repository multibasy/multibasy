import { prisma } from './db'
import { withProjectLock } from './project-lock'

/**
 * Per-account database limits for self-registered accounts (specs/018). Replaces the single
 * `projectLimit` number: a self-registered account (`User.projectLimit` not null) gets two
 * owner-wide limits instead of one, both counted across every organization it owns.
 *
 * Two separate checks, because they land at different moments: the total (12) is checked where a
 * row is made (`createProject`, `engine.create`); the active (2) is checked where containers
 * actually start (`deployProject`, `resumeProject`, the engine's own `start`, and later restore,
 * PocketBase's wake-on-request, and transfer). "Active" is not the `active` status alone: for a
 * limited account, everything not `paused`, `stopped` or `failed` — `active`, `provisioning`, and
 * any later in-between status — takes one of the active slots, so a redeploy or a stuck
 * provisioning row cannot be used to get a third one running for free. A row is never created with
 * one of these statuses: `createProject`/`engine.create` make it `stopped` until its own first
 * start claims a slot. Invited accounts and the owner (`projectLimit` null) are untouched, as
 * before.
 */

export const DEFAULT_ACCOUNT_ACTIVE_LIMIT = 2
export const DEFAULT_ACCOUNT_TOTAL_LIMIT = 12

const ACTIVE_LIMIT_KEY = 'accountActiveLimit'
const TOTAL_LIMIT_KEY = 'accountTotalLimit'

// A limited account's database with one of these statuses has its containers really down and
// does not count as active. Anything else — active, provisioning, or a status not yet named — is
// treated as active, on purpose: the safe direction for this count to be wrong in is "too many",
// never "too few".
export const DORMANT_STATUSES = ['paused', 'stopped', 'failed', 'asleep']

export interface AccountLimits {
  activeLimit: number
  totalLimit: number
}

export async function readAccountLimits(): Promise<AccountLimits> {
  const rows = await prisma.panelSettings.findMany({ where: { key: { in: [ACTIVE_LIMIT_KEY, TOTAL_LIMIT_KEY] } } })
  const value = (key: string) => rows.find((row) => row.key === key)?.value
  const int = (raw: string | undefined, fallback: number) => {
    const n = Number(raw)
    return raw !== undefined && Number.isInteger(n) && n >= 0 ? n : fallback
  }
  return {
    activeLimit: int(value(ACTIVE_LIMIT_KEY), DEFAULT_ACCOUNT_ACTIVE_LIMIT),
    totalLimit: int(value(TOTAL_LIMIT_KEY), DEFAULT_ACCOUNT_TOTAL_LIMIT),
  }
}

export async function writeAccountLimits(next: AccountLimits): Promise<void> {
  for (const [key, value] of [
    [ACTIVE_LIMIT_KEY, String(next.activeLimit)],
    [TOTAL_LIMIT_KEY, String(next.totalLimit)],
  ]) {
    await prisma.panelSettings.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
}

export const DEFAULT_AUTO_SLEEP_DAYS = 2
const AUTO_SLEEP_DAYS_KEY = 'accountAutoSleepDays'

/** Owner setting (specs/018): days a self-registered account's database may go unused before auto-sleep.ts puts it down. */
export async function readAutoSleepDays(): Promise<number> {
  const row = await prisma.panelSettings.findUnique({ where: { key: AUTO_SLEEP_DAYS_KEY } })
  const n = Number(row?.value)
  return row?.value !== undefined && Number.isInteger(n) && n > 0 ? n : DEFAULT_AUTO_SLEEP_DAYS
}

export async function writeAutoSleepDays(days: number): Promise<void> {
  await prisma.panelSettings.upsert({
    where: { key: AUTO_SLEEP_DAYS_KEY },
    create: { key: AUTO_SLEEP_DAYS_KEY, value: String(days) },
    update: { value: String(days) },
  })
}

export type SlotRefusal = { ok: false; error: string; status: 403 }
export type SlotResult<T> = { ok: true; result: T } | SlotRefusal

async function withAccountLock<T>(ownerId: string, work: () => Promise<T>): Promise<T> {
  return withProjectLock(`account-capacity:${ownerId}`, work)
}

/**
 * The total (12) check, for where a new row is made. Unlimited accounts skip straight to `work`.
 */
export async function withinTotalLimit<T>(ownerId: string, work: () => Promise<T>): Promise<SlotResult<T>> {
  const account = await prisma.user.findUnique({ where: { id: ownerId }, select: { projectLimit: true } })
  if (account?.projectLimit === null || account?.projectLimit === undefined) return { ok: true, result: await work() }

  return withAccountLock(ownerId, async () => {
    const { totalLimit } = await readAccountLimits()
    const total = await prisma.project.count({ where: { ownerId } })
    if (total >= totalLimit) {
      return {
        ok: false,
        status: 403,
        error: `Your account can have ${totalLimit} databases in all, active and sleeping together. Remove one first, or ask the panel owner for more.`,
      }
    }
    return { ok: true, result: await work() }
  })
}

/** Read-only: would the active limit refuse `ownerId` a slot right now? No lock, no write. */
export async function previewActiveSlot(ownerId: string, excludeProjectId?: string): Promise<{ ok: true } | SlotRefusal> {
  const account = await prisma.user.findUnique({ where: { id: ownerId }, select: { projectLimit: true } })
  if (account?.projectLimit === null || account?.projectLimit === undefined) return { ok: true }
  const { activeLimit } = await readAccountLimits()
  const scope = { ownerId, ...(excludeProjectId ? { id: { not: excludeProjectId } } : {}) }
  const active = await prisma.project.count({ where: { ...scope, status: { notIn: DORMANT_STATUSES } } })
  if (active >= activeLimit) {
    return {
      ok: false,
      status: 403,
      error: `Your account can have ${activeLimit} active database${activeLimit === 1 ? '' : 's'} at a time. Put one to sleep first, or ask the panel owner for more.`,
    }
  }
  return { ok: true }
}

/**
 * The active (2) check, for where containers actually start. Claims the slot by writing
 * `provisioning` onto `projectId` — the project about to start, always excluded from its own
 * count — and holds the account's lock only for that check-and-write, not for the start itself,
 * which can take minutes: a second request for the same account (a different database, or the
 * total-limit check on a new one) must not wait behind it, and a locked project operation that
 * later calls into this must not be able to form a lock cycle with one that goes the other way.
 *
 * Returns the claim only; the caller runs the real start afterwards and is responsible for
 * putting the status back (`failed`) if it does not land — see `guardedStart`, which does this.
 */
export async function claimActiveSlot(ownerId: string, projectId: string): Promise<{ ok: true } | SlotRefusal> {
  const account = await prisma.user.findUnique({ where: { id: ownerId }, select: { projectLimit: true } })
  if (account?.projectLimit === null || account?.projectLimit === undefined) {
    await prisma.project.update({ where: { id: projectId }, data: { status: 'provisioning' } })
    return { ok: true }
  }

  return withAccountLock(ownerId, async () => {
    const preview = await previewActiveSlot(ownerId, projectId)
    if (!preview.ok) return preview
    await prisma.project.update({ where: { id: projectId }, data: { status: 'provisioning' } })
    return { ok: true }
  })
}

/**
 * Moves a project's `ownerId` — organization ownership transfer, not the active (2) check's own
 * concern, calls this for each project the departing owner personally held (specs/018). Never
 * refuses the move itself: the new owner's active limit is only ever the reason the project lands
 * ASLEEP instead of keeping whatever it was, not a reason the transfer as a whole fails halfway.
 * An unlimited new owner (`projectLimit` null) always just keeps the project's status as it was.
 */
/**
 * Moves ownership and, if the new owner has no room, decides the project must go dormant - but
 * never pretends to have stopped anything itself. `dormantStatus: null` means an engine with no
 * wake-on-request of its own (Supabase): the caller must run that engine's own real stop, which
 * sets its own correct status, and this leaves the row alone beyond the ownerId move so there is
 * only ever one write of a final status, never two disagreeing ones. A string (default 'asleep')
 * is for an engine this project's row can be written straight to, because the status alone - with
 * no real engine stop at all - already means "not running" for it (PocketBase's `asleep`: the
 * caller still has to actually stop the container; only the status is decided here).
 */
export async function transferProjectOwner(
  projectId: string,
  newOwnerId: string,
  dormantStatus: string | null = 'asleep',
): Promise<{ wentDormant: boolean }> {
  const [project, account] = await Promise.all([
    prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { status: true } }),
    prisma.user.findUnique({ where: { id: newOwnerId }, select: { projectLimit: true } }),
  ])
  const wasActive = !DORMANT_STATUSES.includes(project.status)
  if (account?.projectLimit === null || account?.projectLimit === undefined || !wasActive) {
    await prisma.project.update({ where: { id: projectId }, data: { ownerId: newOwnerId } })
    return { wentDormant: false }
  }

  return withAccountLock(newOwnerId, async () => {
    const preview = await previewActiveSlot(newOwnerId, projectId)
    const wentDormant = !preview.ok
    await prisma.project.update({
      where: { id: projectId },
      data: { ownerId: newOwnerId, ...(wentDormant && dormantStatus ? { status: dormantStatus } : {}) },
    })
    return { wentDormant }
  })
}
