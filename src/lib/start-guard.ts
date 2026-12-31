import { prisma } from './db'
import { claimActiveSlot } from './account-capacity'
import { reserveCapacity, STARTUP_GRACE_MS } from './server-capacity'
import type { EngineId } from './engines/types'

export type GuardedResult<T> = { ok: true; result: T } | { ok: false; error: string; status: 403 | 503 | 409 }

// A status this row had before its own first start (see createProject/PocketBase's create). Only
// `paused` and `failed` are "it was already dormant for a reason" — reverting *to* `stopped` makes
// no sense (nothing has ever landed), so a first start that does not land becomes `failed` instead.
const REVERT_TO_ON_FAILURE = new Set(['paused', 'failed', 'asleep'])

// Which projects this process is already starting — a double click on Resume, or any other two
// calls racing for the same project, must not both run `work`. Not meant to survive a restart: a
// row left on `provisioning` by one is not "in flight" to a fresh process, and must still be
// startable — that is exactly why this is in-memory, like project-lock.ts's own map, not a column.
const inFlight = ((globalThis as Record<string, unknown>).__guardedStartInFlight ??= new Set<string>()) as Set<string>

/**
 * The one place every path that starts containers calls (specs/018): `deployProject`,
 * `resumeProject`, PocketBase's `create` and `start`, and later restore, PocketBase's
 * wake-on-request and transfer.
 *
 * Checks the full-server guard, then claims the account's active slot by writing `provisioning`
 * onto `projectId` (always excluded from its own count) — both done up front, so neither check is
 * satisfied by the caller merely returning. A refusal from either touches the row's status not at
 * all. The account's lock is held only for the claim, not for `work` itself (which can take
 * minutes): a second request for the same account must not wait behind it. A second call for the
 * *same project* while one is already running here is refused outright (409) rather than queued —
 * two starts of the same database racing is never useful.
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
 *
 * Either final write only takes if the row is still `provisioning`: `work` can release its own
 * lock (or, for an engine with none, hold none at all) before this settles the status, and a Pause
 * queued right behind it can land in that gap. Once Pause has written its own status, this must
 * not write over it — a `where: status: 'provisioning'` keeps the two from racing regardless of
 * which one actually got there first.
 */
export async function guardedStart<T>(
  ownerId: string,
  engineId: EngineId,
  projectId: string,
  work: () => Promise<T>,
  isRunningNow: () => Promise<boolean>,
): Promise<GuardedResult<T>> {
  if (inFlight.has(projectId)) return { ok: false, status: 409, error: 'This database is already starting.' }
  inFlight.add(projectId)
  try {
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
      // The one place every path that starts a container writes `lastActiveAt` (specs/018's
      // auto-sleep): Resume and a wake-on-request start never went through recordProjectActivity,
      // so without this a project could go back to sleep within the same pass it just woke for.
      await prisma.project.updateMany({ where: { id: projectId, status: 'provisioning' }, data: { status: 'active', lastActiveAt: new Date() } })
      setTimeout(capacity.release, STARTUP_GRACE_MS).unref?.()
      return { ok: true, result }
    } catch (error) {
      const running = await isRunningNow().catch(() => false)
      const status = running ? 'active' : before && REVERT_TO_ON_FAILURE.has(before.status) ? before.status : 'failed'
      await prisma.project.updateMany({
        where: { id: projectId, status: 'provisioning' },
        data: { status, ...(status === 'active' ? { lastActiveAt: new Date() } : {}) },
      }).catch(() => undefined)
      if (running) setTimeout(capacity.release, STARTUP_GRACE_MS).unref?.()
      else capacity.release()
      throw error
    }
  } finally {
    inFlight.delete(projectId)
  }
}

export function __clearInFlightForTests(): void {
  inFlight.clear()
}
