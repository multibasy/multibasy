/** What the gateway needs to know about a project's outside issuers, from its stored settings. */
import type { GatewayThirdParty } from './gateway-third-party'

export interface StoredIssuer {
  id: string
  type: string
  issuer: string
  audiences: string[]
  jwksUri: string
  /** The public keys fetched last. */
  keys: Array<Record<string, unknown>>
}

export function storedIssuers(env: Record<string, string>): StoredIssuer[] {
  const list = env.THIRD_PARTY_AUTH ? (JSON.parse(env.THIRD_PARTY_AUTH) as StoredIssuer[]) : []
  if (!Array.isArray(list) || list.some((i) => !i?.issuer || !Array.isArray(i.audiences) || !i.jwksUri?.startsWith('https://'))) {
    throw new Error('THIRD_PARTY_AUTH does not hold a list of issuers')
  }
  return list
}

/** The project's own verification keys: its key set, else the HS256 secret. Public halves only. */
export function ownKeys(env: Record<string, string>): Array<Record<string, unknown>> {
  if (env.JWT_JWKS) {
    const set = JSON.parse(env.JWT_JWKS) as { keys: Array<Record<string, unknown>> }
    return set.keys.map(({ d: _private, ...key }) => key)
  }
  if (!env.JWT_SECRET) throw new Error('No JWT secret')
  return [{ kty: 'oct', k: Buffer.from(env.JWT_SECRET).toString('base64url'), alg: 'HS256' }]
}

export function gatewayThirdParty(env: Record<string, string>): GatewayThirdParty | undefined {
  const issuers = storedIssuers(env)
  if (issuers.length === 0) return undefined
  return {
    issuers: issuers.map(({ issuer, audiences, jwksUri }) => ({ issuer, audiences, jwksUri })),
    ownJwks: { keys: ownKeys(env) },
    publishableKey: env.SUPABASE_PUBLISHABLE_KEY,
    secretKey: env.SUPABASE_SECRET_KEY,
  }
}
