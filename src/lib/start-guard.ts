import { prisma } from './db'
import { claimActiveSlot } from './account-capacity'
import { reserveCapacity, STARTUP_GRACE_MS } from './server-capacity'
import type { EngineId } from './engines/types'

export type GuardedResult<T> = { ok: true; result: T } | { ok: false; error: string; status: 403 | 503 }

/**
 * The one place every path that starts containers calls (specs/018): `deployProject`,
 * `resumeProject`, PocketBase's `create` and `start`, and later restore, PocketBase's
 * wake-on-request and transfer.
 *
 * Checks the full-server guard, then claims the account's active slot by writing `provisioning`
 * onto `projectId` (always excluded from its own count) — both done up front, so neither check is
 * satisfied by the caller merely returning. The account's lock is held only for that claim, not for
 * `work` itself (which can take minutes): a second request for the same account must not wait
 * behind it. If `work` does not land, the claim is undone (`status: 'failed'`) so the slot is not
 * stuck as taken; the capacity reservation is released at once on failure, or after a short grace
 * period on success, since a just-landed container keeps using memory `/proc/meminfo` has not
 * caught up to yet.
 */
export async function guardedStart<T>(ownerId: string, engineId: EngineId, projectId: string, work: () => Promise<T>): Promise<GuardedResult<T>> {
  const capacity = await reserveCapacity(engineId)
  if (!capacity.ok) return capacity

  const claim = await claimActiveSlot(ownerId, projectId)
  if (!claim.ok) {
    capacity.release()
    return claim
  }

  try {
    const result = await work()
    setTimeout(capacity.release, STARTUP_GRACE_MS).unref?.()
    return { ok: true, result }
  } catch (error) {
    capacity.release()
    await prisma.project.updateMany({ where: { id: projectId }, data: { status: 'failed' } }).catch(() => undefined)
    throw error
  }
}
