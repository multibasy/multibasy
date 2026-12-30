import { prisma } from './db'
import { claimActiveSlot } from './account-capacity'
import { reserveCapacity, STARTUP_GRACE_MS } from './server-capacity'
import type { EngineId } from './engines/types'

export type GuardedResult<T> = { ok: true; result: T } | { ok: false; error: string; status: 403 | 503 }

// A status this row had before its own first start (see createProject/PocketBase's create). Only
// `paused` and `failed` are "it was already dormant for a reason" — reverting *to* `stopped` makes
// no sense (nothing has ever landed), so a first start that does not land becomes `failed` instead.
const REVERT_TO_ON_FAILURE = new Set(['paused', 'failed'])

/**
 * The one place every path that starts containers calls (specs/018): `deployProject`,
 * `resumeProject`, PocketBase's `create` and `start`, and later restore, PocketBase's
 * wake-on-request and transfer.
 *
 * Checks the full-server guard, then claims the account's active slot by writing `provisioning`
 * onto `projectId` (always excluded from its own count) — both done up front, so neither check is
 * satisfied by the caller merely returning. A refusal from either touches the row's status not at
 * all. The account's lock is held only for the claim, not for `work` itself (which can take
 * minutes): a second request for the same account must not wait behind it.
 *
 * `work` throwing, or resolving to a value the caller itself judges a failure (see
 * `guardedProjectStart` in project.ts, which turns `{ success: false }` into a throw before this
 * ever sees it) are treated the same way: `isRunningNow` is asked, after the fact, whether
 * anything actually ended up running. If so the row is marked `active` regardless — the error is
 * still returned to the caller, but a database whose containers are genuinely up must keep
 * counting as active and keep being found by anything that looks for one (backups included), not
 * silently drop out because one step after the container came up failed. If not, the row goes
 * back to whatever dormant status it already had (a failed Resume returns to `paused`, not stuck
 * on `provisioning`), or `failed` for a first start that never landed at all.
 */
export async function guardedStart<T>(
  ownerId: string,
  engineId: EngineId,
  projectId: string,
  work: () => Promise<T>,
  isRunningNow: () => Promise<boolean>,
): Promise<GuardedResult<T>> {
  const capacity = await reserveCapacity(engineId)
  if (!capacity.ok) return capacity

  const before = await prisma.project.findUnique({ where: { id: projectId }, select: { status: true } })
  const claim = await claimActiveSlot(ownerId, projectId)
  if (!claim.ok) {
    capacity.release()
    return claim
  }

  try {
    const result = await work()
    await prisma.project.updateMany({ where: { id: projectId }, data: { status: 'active' } })
    setTimeout(capacity.release, STARTUP_GRACE_MS).unref?.()
    return { ok: true, result }
  } catch (error) {
    const running = await isRunningNow().catch(() => false)
    const status = running ? 'active' : before && REVERT_TO_ON_FAILURE.has(before.status) ? before.status : 'failed'
    await prisma.project.updateMany({ where: { id: projectId }, data: { status } }).catch(() => undefined)
    if (running) setTimeout(capacity.release, STARTUP_GRACE_MS).unref?.()
    else capacity.release()
    throw error
  }
}
