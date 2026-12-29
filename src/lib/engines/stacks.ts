/**
 * The database filter for work that only concerns full database stacks (shared gateway, scheduled
 * dumps, vault, idle reaper, pooler). Free of imports, so background jobs can use it without pulling
 * the engines in.
 */
export const DATABASE_STACKS = { engine: 'supabase' } as const
