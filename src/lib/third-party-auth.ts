/**
 * Outside token issuers of a project (Clerk, Firebase, Auth0, Cognito, WorkOS or any OIDC issuer).
 *
 * The gateway decides which tokens pass (see gateway-third-party); REST and Storage only get the
 * keys to verify them. So the gateway is changed first and confirmed before the services get a key,
 * and when the last issuer goes, the keys go first.
 *
 * Confirmed is not enough for the first issuer. Envoy keeps connections that were open before on
 * the old, unchecked configuration until it has drained them (ten minutes by default), and Traefik
 * reuses such connections. So the services wait for Envoy to report that none is left.
 */
import { randomUUID } from 'node:crypto'

import { prisma } from '@/lib/db'
import { THIRD_PARTY_GUARD } from '@/lib/gateway-third-party'
import { withProjectLock } from '@/lib/project-lock'
import { applySettings } from '@/lib/settings-apply'
import { gatewayDrained, gatewayListenerHas, syncSharedGateway } from '@/lib/tenant-gateway-apply'
import { ownKeys, storedIssuers, type StoredIssuer } from '@/lib/third-party-gateway-input'

export class ThirdPartyError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message)
  }
}

export const THIRD_PARTY_TYPES = ['firebase', 'clerk', 'auth0', 'cognito', 'workos', 'custom'] as const
type Type = (typeof THIRD_PARTY_TYPES)[number]

// A name, not an IP address: the last part is letters.
const HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i

/** An https address with a real host name and nothing a configuration file could read as more. */
function httpsAddress(value: string, what: string): string {
  let url: URL | null = null
  try {
    url = new URL(value)
  } catch {}
  if (!url || url.protocol !== 'https:' || !HOST.test(url.hostname) || url.username || url.password || url.search || url.hash || /[$\s"'\\{}]/.test(value)) {
    throw new ThirdPartyError(`${what} must be an https:// address`)
  }
  return value
}

/** What a preset needs, turned into issuer, audiences and where its keys are (empty: ask the issuer). */
export function issuerFrom(sent: unknown): { type: Type; issuer: string; audiences: string[]; jwksUri: string } {
  const body = (sent ?? {}) as Record<string, unknown>
  const text = (name: string) => (typeof body[name] === 'string' ? (body[name] as string).trim() : '')
  const type = text('type') as Type
  const audiences = text('audience').split(/[\s,]+/).filter(Boolean)
  // They go into the project's .env and the gateway's configuration.
  if (audiences.length > 10 || audiences.some((audience) => audience.length > 256 || !SAFE.test(audience))) {
    throw new ThirdPartyError('At most 10 audiences of 256 characters, without quotes, $, backslash or control characters')
  }
  const need = (value: string, pattern: RegExp, what: string) => {
    if (!pattern.test(value)) throw new ThirdPartyError(`Give the ${what}`)
    return value
  }
  const audienceNeeded = () => {
    if (audiences.length === 0) throw new ThirdPartyError('Give the audience (the value of "aud" in your tokens)')
  }
  switch (type) {
    case 'firebase': {
      const id = need(text('projectId'), /^[a-z0-9-]{4,40}$/, 'Firebase project ID')
      return {
        type,
        issuer: `https://securetoken.google.com/${id}`,
        audiences: [id],
        jwksUri: 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
      }
    }
    case 'clerk': {
      const domain = need(text('domain').replace(/^https:\/\//, '').replace(/\/$/, ''), HOST, 'Clerk domain')
      return { type, issuer: `https://${domain}`, audiences, jwksUri: `https://${domain}/.well-known/jwks.json` }
    }
    case 'auth0': {
      const domain = need(text('domain').replace(/^https:\/\//, '').replace(/\/$/, ''), HOST, 'Auth0 tenant domain')
      audienceNeeded()
      return { type, issuer: `https://${domain}/`, audiences, jwksUri: `https://${domain}/.well-known/jwks.json` }
    }
    case 'cognito': {
      const pool = need(text('userPoolId'), /^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/, 'Cognito user pool ID, such as eu-west-1_AbCd1234')
      audienceNeeded()
      const issuer = `https://cognito-idp.${pool.split('_')[0]}.amazonaws.com/${pool}`
      return { type, issuer, audiences, jwksUri: `${issuer}/.well-known/jwks.json` }
    }
    case 'workos': {
      const client = need(text('clientId'), /^client_[A-Za-z0-9]+$/, 'WorkOS client ID')
      return {
        type,
        issuer: `https://api.workos.com/user_management/${client}`,
        audiences,
        jwksUri: `https://api.workos.com/sso/jwks/${client}`,
      }
    }
    case 'custom':
      audienceNeeded()
      return { type, issuer: httpsAddress(text('issuer'), 'The issuer'), audiences, jwksUri: '' }
    default:
      throw new ThirdPartyError('Choose a provider')
  }
}

/** Nothing an .env file or a compose file could read as more than text. */
const SAFE = /^[^"'`$\\\x00-\x1f\x7f]*$/
const MAX_BYTES = 256 * 1024
const MAX_KEYS = 20

/** The body, read only up to the limit: the panel is shared and the sender is not ours. */
async function capped(response: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    size += part.value.length
    if (size > MAX_BYTES) {
      await reader!.cancel().catch(() => undefined)
      throw new ThirdPartyError('The issuer\'s answer is larger than 256 KB')
    }
    chunks.push(part.value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function json(url: string): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) })
    if (response.ok) return JSON.parse(await capped(response)) as Record<string, unknown>
  } catch (error) {
    if (error instanceof ThirdPartyError) throw error
  }
  throw new ThirdPartyError('The issuer could not be read. Check the address and that its certificate is valid')
}

/** RSA and EC verification keys only: a shared secret from outside, or a private half, is never taken. */
export function publicKeys(set: unknown): Array<Record<string, unknown>> {
  const keys = (set as { keys?: unknown })?.keys
  if (!Array.isArray(keys)) return []
  return keys
    .filter((key): key is Record<string, unknown> => key?.kty === 'RSA' || key?.kty === 'EC')
    .map(({ kty, kid, alg, use, n, e, crv, x, y }) => JSON.parse(JSON.stringify({ kty, kid, alg, use, n, e, crv, x, y })) as Record<string, unknown>)
    .filter((key) => Object.values(key).every((value) => typeof value === 'string' && value.length <= 2048 && SAFE.test(value)))
}

export async function fetchKeys(jwksUri: string) {
  const set = await json(jwksUri)
  if (Array.isArray(set.keys) && set.keys.length > MAX_KEYS) throw new ThirdPartyError(`The issuer publishes more than ${MAX_KEYS} keys`)
  const keys = publicKeys(set)
  if (keys.length === 0) throw new ThirdPartyError('The issuer publishes no RSA or EC key')
  return keys
}

async function projectFor(projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { slug: true, envVars: { select: { key: true, value: true } } },
  })
  if (!project) throw new ThirdPartyError('No such project', 404)
  return { slug: project.slug, env: Object.fromEntries(project.envVars.map((v) => [v.key, v.value])) }
}

const save = (projectId: string, issuers: StoredIssuer[]) =>
  prisma.projectEnvVar.upsert({
    where: { projectId_key: { projectId, key: 'THIRD_PARTY_AUTH' } },
    update: { value: JSON.stringify(issuers) },
    create: { projectId, key: 'THIRD_PARTY_AUTH', value: JSON.stringify(issuers) },
  })

/** REST and Storage read the combined set where there is one; nothing else does. */
export function wireThirdPartyKeys(compose: string): string {
  let out = compose.replace(/^([ \t]*PGRST_JWT_SECRET:[ \t]*)\$\{JWT_JWKS:-\$\{JWT_SECRET\}\}[ \t]*$/m, '$1${THIRD_PARTY_JWKS:-${JWT_JWKS:-${JWT_SECRET}}}')
  if (!/PGRST_JWT_SECRET:.*THIRD_PARTY_JWKS/.test(out)) throw new ThirdPartyError('This project\'s compose file does not give PostgREST a key set', 409)
  if (/^  storage:[ \t]*$/m.test(out) && !/^[ \t]*JWT_JWKS:.*THIRD_PARTY_JWKS/m.test(out)) {
    out = out.replace(/^([ \t]*)#?[ \t]*JWT_JWKS:[ \t]*\$\{JWT_JWKS.*$/m, (_line, indent) => `${indent}JWT_JWKS: \${THIRD_PARTY_JWKS:-\${JWT_JWKS:-}}`)
    if (!/^[ \t]*JWT_JWKS:.*THIRD_PARTY_JWKS/m.test(out)) throw new ThirdPartyError('This project\'s compose file has no place for Storage\'s key set', 409)
  }
  return out
}

/** Bring the gateway, then REST and Storage, in line with the list. */
async function apply(projectId: string, issuers: StoredIssuer[], refresh = false) {
  const { slug, env } = await projectFor(projectId)
  const keys = issuers.length
    ? JSON.stringify({ keys: [...ownKeys(env), ...issuers.flatMap((issuer) => issuer.keys)] })
    : ''
  const gateway = async () => {
    await save(projectId, issuers)
    await syncSharedGateway()
    const wanted = issuers.length ? [THIRD_PARTY_GUARD, ...issuers.map((i) => i.issuer)] : []
    if (!(await gatewayListenerHas(slug, wanted))) throw new ThirdPartyError('The gateway did not take the change, so nothing was opened', 409)
  }
  const services = async () => {
    if (keys === (env.THIRD_PARTY_JWKS ?? '')) return
    // Only the first keys: every later configuration being drained has the check already.
    if (keys && !env.THIRD_PARTY_JWKS && !(await gatewayDrained())) return
    await applySettings(projectId, slug, { THIRD_PARTY_JWKS: keys }, ['rest', 'storage'], issuers.length ? wireThirdPartyKeys : (c) => c)
  }
  if (issuers.length === 0) {
    await services()
    await gateway()
    return
  }
  const before = storedIssuers(env)
  // A refresh that finds the same keys and the check in place touches nothing: a sync rewrites
  // the gateway for every project.
  if (refresh) {
    const same = JSON.stringify(issuers) === JSON.stringify(before) && (!env.THIRD_PARTY_JWKS || env.THIRD_PARTY_JWKS === keys)
    if (same && (await gatewayListenerHas(slug, [THIRD_PARTY_GUARD, ...issuers.map((i) => i.issuer)], 0))) return services()
  }
  try {
    await gateway()
    await services()
  } catch (error) {
    await save(projectId, before)
    await syncSharedGateway().catch(() => undefined)
    throw error
  }
}

export interface IssuerShown {
  id: string
  type: string
  issuer: string
  audiences: string[]
}

const shown = ({ id, type, issuer, audiences }: StoredIssuer): IssuerShown => ({ id, type, issuer, audiences })

/** Tries again until the services hold the keys; the timer below does the same after a restart. */
function finishWhenDrained(projectId: string, tries = 80) {
  setTimeout(() => {
    void (async () => {
      await refreshIssuers(projectId)
      const { env } = await projectFor(projectId)
      if (tries > 1 && !env.THIRD_PARTY_JWKS && storedIssuers(env).length) finishWhenDrained(projectId, tries - 1)
    })().catch((error) => console.error(`Issuer keys of ${projectId}:`, error instanceof Error ? error.message : error))
  }, 15_000).unref()
}

/** `active: false` while REST and Storage still wait for the keys. */
export async function listIssuers(projectId: string): Promise<{ issuers: IssuerShown[]; active: boolean }> {
  const { env } = await projectFor(projectId)
  return { issuers: storedIssuers(env).map(shown), active: Boolean(env.THIRD_PARTY_JWKS) }
}

export async function addIssuer(projectId: string, sent: unknown): Promise<IssuerShown> {
  const wanted = issuerFrom(sent)
  const added = await withProjectLock(projectId, async () => {
    const { env } = await projectFor(projectId)
    const issuers = storedIssuers(env)
    if (issuers.length >= 5) throw new ThirdPartyError('A project takes at most five issuers')
    // The gateway picks by issuer, so two of the same would leave one that never matches.
    if (issuers.some((i) => i.issuer === wanted.issuer)) throw new ThirdPartyError('This issuer is already listed. One entry takes several audiences')
    let jwksUri = wanted.jwksUri
    if (!jwksUri) {
      const found = await json(`${wanted.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`)
      if (found.issuer !== wanted.issuer) throw new ThirdPartyError('The issuer names itself differently in its configuration. Copy "iss" from a token exactly')
      jwksUri = httpsAddress(String(found.jwks_uri ?? ''), 'The issuer\'s key address')
    }
    const added: StoredIssuer = { id: randomUUID(), ...wanted, jwksUri, keys: await fetchKeys(jwksUri) }
    await apply(projectId, [...issuers, added])
    return shown(added)
  })
  // Outside the lock: a timer started inside it would count as holding it.
  if (!(await projectFor(projectId)).env.THIRD_PARTY_JWKS) finishWhenDrained(projectId)
  return added
}

export function removeIssuer(projectId: string, id: string): Promise<void> {
  return withProjectLock(projectId, async () => {
    const issuers = storedIssuers((await projectFor(projectId)).env)
    if (!issuers.some((i) => i.id === id)) throw new ThirdPartyError('No such issuer', 404)
    await apply(projectId, issuers.filter((i) => i.id !== id))
  })
}

/**
 * Fetch every issuer's keys again and apply what changed, the project's own included. An issuer
 * that cannot be read keeps its last keys.
 */
export function refreshIssuers(projectId: string): Promise<void> {
  return withProjectLock(projectId, async () => {
    const issuers = storedIssuers((await projectFor(projectId)).env)
    if (issuers.length === 0) return
    const fresh = await Promise.all(issuers.map(async (i) => ({ ...i, keys: await fetchKeys(i.jwksUri).catch(() => i.keys) })))
    await apply(projectId, fresh, true)
  })
}

/** Every project with an issuer, one after another; a round that is still running is not joined. */
export async function refreshAll(): Promise<void> {
  const shared = globalThis as unknown as { smbtIssuerRound?: boolean }
  if (shared.smbtIssuerRound) return
  shared.smbtIssuerRound = true
  try {
    const rows = await prisma.projectEnvVar.findMany({ where: { key: 'THIRD_PARTY_AUTH', value: { not: '[]' } }, select: { projectId: true } })
    for (const { projectId } of rows) {
      await refreshIssuers(projectId).catch((error) => console.error(`Issuer keys of ${projectId} were not refreshed:`, error instanceof Error ? error.message : error))
    }
  } finally {
    shared.smbtIssuerRound = false
  }
}

const REFRESH_MS = 5 * 60_000

/** Issuers rotate their keys; REST and Storage do not fetch them, so the panel does. */
export function startIssuerRefreshOnce(): void {
  const shared = globalThis as unknown as { smbtIssuerRefresh?: NodeJS.Timeout }
  if (shared.smbtIssuerRefresh) return
  shared.smbtIssuerRefresh = setInterval(() => {
    void refreshAll().catch((error) => console.error('Issuer key refresh:', error))
  }, REFRESH_MS)
  shared.smbtIssuerRefresh.unref()
}
