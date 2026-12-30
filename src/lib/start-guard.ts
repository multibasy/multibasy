import { withActiveSlot } from './account-capacity'
import { withCapacityReservation } from './server-capacity'
import type { EngineId } from './engines/types'

/**
 * The one place every path that starts containers calls (specs/018): `deployProject`,
 * `resumeProject`, PocketBase's `create` and `start`, and later restore, PocketBase's
 * wake-on-request and transfer. Checks the full-server guard and the account's active-slot limit,
 * and only then runs `work` — the actual `docker compose up`/`start` (or equivalent). Neither
 * check is satisfied by the route handler returning; both are held for as long as `work` itself
 * takes, which is the real duration of the start, background job or not.
 */
export async function guardedStart<T>(
  ownerId: string,
  engineId: EngineId,
  work: () => Promise<T>,
  options: { excludeProjectId?: string } = {},
): Promise<{ ok: true; result: T } | { ok: false; error: string }> {
  try {
    return await withCapacityReservation(engineId, async () => {
      const slot = await withActiveSlot(ownerId, work, options)
      if (!slot.ok) throw new GuardRefusal(slot.error)
      return { ok: true as const, result: slot.result }
    })
  } catch (error) {
    if (error instanceof GuardRefusal) return { ok: false, error: error.message }
    throw error
  }
}

class GuardRefusal extends Error {}
