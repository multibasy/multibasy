/**
 * Endpoints that exist only for engines able to do the thing. Checked inside the two access guards,
 * by path, so a new handler under one of these folders is covered without remembering to ask.
 * Free of engine imports: the capabilities are repeated here and a test keeps them in step.
 */
import type { Capability, EngineId } from './types'

const NEEDS: Record<string, Capability> = {
  ai: 'sql', 'api-keys': 'keys', auth: 'oauth', 'auth-options': 'oauth', 'backups/import': 'sql',
  credentials: 'sql', deploy: 'sql', env: 'sql', functions: 'functions', keys: 'keys',
  'mail-templates': 'sql', pitr: 'pitr', progress: 'sql', scheduler: 'cron', secrets: 'sql',
  services: 'sql', sql: 'sql', storage: 'sql', upgrade: 'sql',
}

const ABSENT: Record<Exclude<EngineId, 'supabase'>, ReadonlySet<Capability>> = {
  pocketbase: new Set(['sql', 'studio', 'keys', 'oauth', 'functions', 'pitr', 'cron']),
}

export interface GuardedPath {
  project: string
  needs: Capability
}

/** The project and capability a request path asks about, if it asks about one. */
export function guardedPath(url: string): GuardedPath | null {
  const match = new URL(url, 'http://panel').pathname.match(/^\/api\/(?:platform\/)?projects\/([^/]+)\/([^/]+)(?:\/([^/]+))?/)
  if (!match) return null
  const [, project, first, second] = match
  const needs = NEEDS[`${first}/${second}`] ?? NEEDS[first]
  return needs ? { project: decodeURIComponent(project), needs } : null
}

export const engineLacks = (engine: string | null | undefined, capability: Capability): boolean =>
  Boolean(ABSENT[engine as keyof typeof ABSENT]?.has(capability))

export const REFUSAL = 'This kind of project does not have that'
