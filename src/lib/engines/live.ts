/** What is actually running, for projects of any engine. */
import { liveRuntimeStates } from '@/lib/runtime-state-live'
import type { RuntimeSummary } from '@/lib/runtime-state'
import { can, engineOf } from './index'
import type { EngineStatus } from './types'

type Row = {
  id: string
  slug: string
  status: string
  engine?: string | null
  engineVersion?: string | null
  idleMinutes?: number | null
  domain?: string | null
  organizationId?: string | null
  ownerId?: string
}

const AS_RUNTIME: Record<EngineStatus, RuntimeSummary['state'] | null> = {
  running: 'running', starting: 'running', sleeping: 'sleeping', paused: null, stopped: 'down', failed: 'down',
}

/** By slug, like `liveRuntimeStates`; null when Docker cannot be asked. */
export async function liveStates(rows: Row[]): Promise<Record<string, RuntimeSummary> | null> {
  const stacks = rows.filter((row) => can(row, 'sql'))
  const states: Record<string, RuntimeSummary> = (stacks.length ? await liveRuntimeStates(stacks.map((row) => row.slug)) : {}) ?? {}
  await Promise.all(
    rows.filter((row) => !can(row, 'sql')).map(async (row) => {
      try {
        const status = await engineOf(row).status({
          id: row.id, slug: row.slug, status: row.status, engineVersion: row.engineVersion ?? null,
          idleMinutes: row.idleMinutes ?? null, domain: row.domain ?? null,
          organizationId: row.organizationId ?? null, ownerId: row.ownerId ?? '',
        })
        const state = AS_RUNTIME[status]
        if (state) states[row.slug] = { state, problems: [] }
      } catch {
        // Say nothing rather than guess.
      }
    })
  )
  return states
}
