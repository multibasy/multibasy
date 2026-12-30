import { prisma } from './db'
import { withProjectLock } from './project-lock'

/**
 * Per-account database limits for self-registered accounts (specs/018). Replaces the single
 * `projectLimit` number: a self-registered account (`User.projectLimit` not null) gets two
 * owner-wide limits instead of one, both counted across every organization it owns.
 *
 * For a limited account, "active" and "total" are what matter, not any particular status name:
 * every database still on disk that is not `active` counts toward the total, and every way a
 * database becomes active — create, Resume, Restart, a restore, PocketBase waking on request —
 * takes one of the active slots. Invited accounts and the owner (`projectLimit` null) are
 * untouched, as before.
 */

export const DEFAULT_ACCOUNT_ACTIVE_LIMIT = 2
export const DEFAULT_ACCOUNT_TOTAL_LIMIT = 12

const ACTIVE_LIMIT_KEY = 'accountActiveLimit'
const TOTAL_LIMIT_KEY = 'accountTotalLimit'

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

/**
 * Checks the account's limit and, only if it holds, runs `work` — all under one lock per
 * account, so two requests racing for the same account's last slot cannot both pass. Nothing is
 * reserved ahead of `work` actually landing: if it throws, or the panel restarts mid-call, the
 * count next time is read straight from the real rows, so there is nothing to give back.
 *
 * `excludeProjectId`: the database itself, when this is an existing one going active (Resume,
 * Restart, a restore, a PocketBase wake) rather than a new one, so it is not counted against
 * itself.
 */
export async function withActiveSlot<T>(
  ownerId: string,
  work: () => Promise<T>,
  options: { excludeProjectId?: string } = {},
): Promise<SlotResult<T>> {
  const account = await prisma.user.findUnique({ where: { id: ownerId }, select: { projectLimit: true } })
  if (account?.projectLimit === null || account?.projectLimit === undefined) return { ok: true, result: await work() }

  return withProjectLock(`account-capacity:${ownerId}`, async () => {
    const { activeLimit, totalLimit } = await readAccountLimits()
    const scope = { ownerId, ...(options.excludeProjectId ? { id: { not: options.excludeProjectId } } : {}) }
    const [active, total] = await Promise.all([
      prisma.project.count({ where: { ...scope, status: 'active' } }),
      prisma.project.count({ where: scope }),
    ])

    if (active >= activeLimit) {
      return {
        ok: false,
        error: `Your account can have ${activeLimit} active database${activeLimit === 1 ? '' : 's'} at a time. Put one to sleep first, or ask the panel owner for more.`,
      }
    }
    if (total >= totalLimit) {
      return {
        ok: false,
        error: `Your account can have ${totalLimit} databases in all, active and sleeping together. Remove one first, or ask the panel owner for more.`,
      }
    }
    return { ok: true, result: await work() }
  })
}
