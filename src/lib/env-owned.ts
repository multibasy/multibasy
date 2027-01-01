/**
 * Settings the general editor neither receives nor writes: each has its own screen, or is a secret
 * that only goes in. Without this the editor handed client secrets and the private signing key to
 * anyone with `env:read`, and saving a form opened earlier undid what the other screens had saved.
 */
const OWNED = [
  /^GOTRUE_/, // sign-in providers, e-mail templates and the sign-in settings, secrets among them
  /^THIRD_PARTY_(AUTH|JWKS)$/, // outside token issuers and their keys
  /^(JWT_KEYS|JWT_JWKS|ANON_KEY_ASYMMETRIC|SERVICE_ROLE_KEY_ASYMMETRIC)$/, // signing keys
  /^SUPABASE_(PUBLISHABLE|SECRET)_KEY$/,
  /^OPENAI_(API_KEY|BASE_URL)$/, // the assistant card
]

/** Write-only: never sent to the browser, saved when the user types a new one. */
const WRITE_ONLY = /^SMTP_PASS$/

export const isOwnedElsewhere = (key: string) => OWNED.some((pattern) => pattern.test(key))

export function readableEnv(rows: Array<{ key: string; value: string }>): Record<string, string> {
  return Object.fromEntries(rows.filter((r) => !isOwnedElsewhere(r.key) && !WRITE_ONLY.test(r.key)).map((r) => [r.key, r.value]))
}

/**
 * Set by the platform and shown, never written from the editor: the project's hostnames and gateway
 * slot, from which routing is built, and what the compose file takes a published port or a mounted
 * socket from.
 */
export const isPlatformSet = (key: string) =>
  /^(GATEWAY_|GW_|PLATFORM_MAIL$|DOCKER_SOCKET_LOCATION$|(API_GW|KONG)_HTTPS?_PORT$|(POSTGRES|STUDIO|ANALYTICS)_PORT$|POOLER_PROXY_PORT_TRANSACTION$)/.test(key)

/** Compose and the docker client read these about themselves: never a project's setting. */
export const isComposeName = (key: string) => /^(COMPOSE|DOCKER|BUILDKIT|BUILDX)_/.test(key) && key !== 'DOCKER_SOCKET_LOCATION'

/** The template puts this one into a shell command (a health check), so it holds nothing a shell reads. */
export const badShape = (key: string, value: string): string | null =>
  key === 'ANON_KEY' && !/^[A-Za-z0-9._-]*$/.test(value) ? `${key} may contain only letters, digits and . _ -` : null

/** Why a save of this setting is refused, or null. `stored` is the value the project has now. */
export function refusedSetting(key: string, value: string, stored: string | undefined): string | null {
  if (isComposeName(key)) return `${key} is read by Docker Compose itself and cannot be set on a project`
  if (isPlatformSet(key) && value !== stored) return `${key} is set by the platform and cannot be changed here`
  return badShape(key, value)
}

/** Once a project has signing keys, these three change only by rotating, which keeps the sets in step. */
export const ROTATE_ONLY = ['JWT_SECRET', 'ANON_KEY', 'SERVICE_ROLE_KEY']
