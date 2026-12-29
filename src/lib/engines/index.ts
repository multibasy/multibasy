import { pocketbaseEngine } from './pocketbase'
import { supabaseEngine } from './supabase'
import { ENGINE_IDS, type Capability, type Engine, type EngineId } from './types'

export * from './types'

const ENGINES: Record<EngineId, Engine> = { supabase: supabaseEngine, pocketbase: pocketbaseEngine }

export const listEngines = (): Engine[] => ENGINE_IDS.map((id) => ENGINES[id])

/** The engine of a project row. A row from before the field existed is a Supabase project. */
export function engineOf(project: { engine?: string | null }): Engine {
  const id = (project.engine ?? 'supabase') as EngineId
  const engine = ENGINES[id]
  if (!engine) throw new Error(`Unknown engine: ${project.engine}`)
  return engine
}

export const can = (project: { engine?: string | null }, capability: Capability) => engineOf(project).capabilities.has(capability)
