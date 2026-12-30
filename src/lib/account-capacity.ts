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
 * provisioning row cannot be used to get a third one running for free. Invited accounts and the
 * owner (`projectLimit` null) are untouched, as before.
 */

export const DEFAULT_ACCOUNT_ACTIVE_LIMIT = 2
export const DEFAULT_ACCOUNT_TOTAL_LIMIT = 12

const ACTIVE_LIMIT_KEY = 'accountActiveLimit'
const TOTAL_LIMIT_KEY = 'accountTotalLimit'

// A limited account's database with one of these statuses has its containers really down and
// does not count as active. Anything else — active, provisioning, or a status not yet named — is
// treated as active, on purpose: the safe direction for this count to be wrong in is "too many",
// never "too few".
const DORMANT_STATUSES = ['paused', 'stopped', 'failed']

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

export type SlotResult<T> = { ok: true; result: T } | { ok: false; error: string }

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
        error: `Your account can have ${totalLimit} databases in all, active and sleeping together. Remove one first, or ask the panel owner for more.`,
      }
    }
    return { ok: true, result: await work() }
  })
}

/**
 * The active (2) check, for where containers actually start. `excludeProjectId`: the database
 * itself, when this is an existing one going active again (Resume, Restart, a restore, a
 * PocketBase wake) rather than a new one, so it is not counted against itself.
 *
 * Checks and runs `work` under one lock per account, so two requests racing for the same
 * account's last slot cannot both pass. Nothing is reserved ahead of `work` actually landing: if
 * it throws, or the panel restarts mid-call, the count next time is read straight from the real
 * rows, so there is nothing to give back.
 */
export async function withActiveSlot<T>(
  ownerId: string,
  work: () => Promise<T>,
  options: { excludeProjectId?: string } = {},
): Promise<SlotResult<T>> {
  const account = await prisma.user.findUnique({ where: { id: ownerId }, select: { projectLimit: true } })
  if (account?.projectLimit === null || account?.projectLimit === undefined) return { ok: true, result: await work() }

  return withAccountLock(ownerId, async () => {
    const { activeLimit } = await readAccountLimits()
    const scope = { ownerId, ...(options.excludeProjectId ? { id: { not: options.excludeProjectId } } : {}) }
    const active = await prisma.project.count({ where: { ...scope, status: { notIn: DORMANT_STATUSES } } })

    if (active >= activeLimit) {
      return {
        ok: false,
        error: `Your account can have ${activeLimit} active database${activeLimit === 1 ? '' : 's'} at a time. Put one to sleep first, or ask the panel owner for more.`,
      }
    }
    return { ok: true, result: await work() }
  })
}
