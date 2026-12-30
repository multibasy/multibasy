/**
 * Values this repository has printed, in compose files, scripts or examples. Anyone can read them,
 * so a production panel that uses one has no secret at all.
 */
const SESSION = [
  'your-secret-key-here-make-this-random-and-secure',
  'supabase-multitenant-change-me-please',
  'supabase-multitenant-change-me',
  'smt-change-me-please',
]
const DATABASE = ['supabase_multitenant', 'supabase_multitenant_dev_password', 'your_password', 'smt-local-dev']

/** The names of the settings that hold a published value. Never the values. */
export function publishedSecrets(env: Record<string, string | undefined>): string[] {
  const found = ['AUTH_SECRET', 'NEXTAUTH_SECRET'].filter((name) => SESSION.includes(env[name]?.trim() ?? ''))
  try {
    if (DATABASE.includes(decodeURIComponent(new URL(env.DATABASE_URL ?? '').password))) found.push('DATABASE_URL (password)')
  } catch {
    /* no database URL, or one the database client will reject by itself */
  }
  return found
}
