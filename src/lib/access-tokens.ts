/**
 * Personal access tokens for the Management API (/v1).
 *
 *  - `sbp_` and 40 hex characters, the one form the official CLI accepts. Shown once; only the
 *    SHA-256 is stored.
 *  - Read from the `Authorization` header only, never from an address. Never written to a log.
 *  - Limited to one organization, or one project of it, and to a fixed list of permissions.
 *  - No frozen rights: the person, their membership and the project's organization are read again
 *    at every call, and the token can only do what both it and the person may.
 */
import { createHash, randomBytes } from 'node:crypto'

import { loadOrgAccess } from './access'
import { hasPermission, type Permission } from './authz'
import { prisma } from './db'

export const ACCESS_TOKEN_PATTERN = /^sbp_[a-f0-9]{40}$/
export const PER_MINUTE = 120
export const DEFAULT_DAYS = 30
export const MAX_DAYS = 365

export type TokenAccess = 'read' | 'full'

/**
 * The most a token may ever ask for. Nothing here makes tokens, deletes a project or an
 * organization, or touches members. `db:sql` on a read token is served by the database's read-only
 * role (lib/readonly-sql.ts).
 */
export const TOKEN_PERMISSIONS: Record<TokenAccess, readonly Permission[]> = {
  read: ['org:read', 'project:read', 'analytics:read', 'db:sql', 'backup:read'],
  full: ['org:read', 'project:read', 'analytics:read', 'db:sql', 'backup:read', 'backup:create', 'project:create', 'project:update', 'project:deploy', 'env:read', 'env:write'],
}

export function mintAccessToken(): { token: string; tokenHash: string; prefix: string } {
  const token = `sbp_${randomBytes(20).toString('hex')}`
  return { token, tokenHash: hashAccessToken(token), prefix: `${token.slice(0, 8)}…` }
}

export const hashAccessToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export class TokenError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The token that was refused, when it is one of ours: its refusals are logged. */
    readonly known?: TokenActor
  ) {
    super(message)
    this.name = 'TokenError'
  }
}

export interface TokenActor {
  tokenId: string
  tokenName: string
  access: TokenAccess
  userId: string
  email: string
  organizationId: string
  projectId: string | null
  /** When the calling token itself expires, or null for a token with no end. */
  expiresAt?: Date | null
}

// --- Rate limit: in memory, one panel process. -------------------------------

const windows = new Map<string, number[]>()

function recent(key: string, now: number): number[] {
  const list = (windows.get(key) ?? []).filter((at) => now - at < 60_000)
  if (list.length === 0) windows.delete(key)
  else windows.set(key, list)
  return list
}

function count(key: string, now: number): void {
  windows.set(key, [...recent(key, now), now])
  if (windows.size > 10_000) for (const other of [...windows.keys()]) recent(other, now)
}

export const resetRateLimits = (): void => windows.clear()

/** Whether the request carries a personal access token, whatever it is worth. */
export const isPersonalToken = (request: Request): boolean => /^Bearer\s+sbp_/i.test(request.headers.get('authorization')?.trim() ?? '')

/** The caller's address as the router in front saw it: the last entry is the one it added itself. */
export function callerAddress(request: Pick<Request, 'headers'>): string {
  return request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown'
}

// --- Who is calling ----------------------------------------------------------

const REFUSED = 'Unauthorized'

/**
 * The actor behind the `Authorization` header, or a `TokenError`. A failed attempt counts against
 * its address; past the limit that address is not listened to for a minute.
 */
export async function resolveAccessToken(request: Request, now = Date.now()): Promise<TokenActor> {
  const address = `address:${callerAddress(request)}`
  if (recent(address, now).length >= PER_MINUTE) throw new TokenError('Too many requests', 429)
  const fail = (message = REFUSED, status = 401): never => {
    count(address, now)
    throw new TokenError(message, status)
  }

  const presented = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization')?.trim() ?? '')?.[1]
  if (!presented || !ACCESS_TOKEN_PATTERN.test(presented)) return fail()
  const record = await prisma.accessToken.findUnique({ where: { tokenHash: hashAccessToken(presented) } })
  if (!record) return fail()
  const user = await prisma.user.findUnique({ where: { id: record.userId } })
  const known: TokenActor = {
    tokenId: record.id,
    tokenName: record.name,
    access: record.access === 'full' ? 'full' : 'read',
    userId: record.userId,
    email: user?.email ?? '',
    organizationId: record.organizationId,
    projectId: record.projectId,
    expiresAt: record.expiresAt ?? null,
  }
  const refuse = (message: string, status = 401): never => {
    count(address, now)
    throw new TokenError(message, status, known)
  }
  if (record.revokedAt) return refuse('This token has been revoked')
  if (record.expiresAt && record.expiresAt.getTime() <= now) return refuse('This token has expired')
  if (!user || user.disabled || user.approval !== 'approved') return refuse('The account of this token cannot use it', 403)
  if (!(await loadOrgAccess(user.id, record.organizationId))) return refuse('The account of this token is no longer in its organization', 403)

  const key = `token:${record.id}`
  if (recent(key, now).length >= PER_MINUTE) throw new TokenError('Too many requests', 429, known)
  count(key, now)
  await prisma.accessToken.update({ where: { id: record.id }, data: { lastUsedAt: new Date(now) } }).catch(() => undefined)
  return known
}

// --- What they may do --------------------------------------------------------

/** Whether the token and, at this moment, its person both hold the permission in its organization. */
export async function tokenAllows(actor: TokenActor, permission: Permission): Promise<boolean> {
  if (!TOKEN_PERMISSIONS[actor.access].includes(permission)) return false
  const access = await loadOrgAccess(actor.userId, actor.organizationId)
  return Boolean(access && hasPermission(access.permissions, permission))
}

/**
 * The project behind a ref, if this token reaches it. A project outside the token's reach (another
 * organization, another project, moved away) is "not found", so refs cannot be probed.
 */
export async function tokenProject(actor: TokenActor, ref: string, permission: Permission) {
  const row = await prisma.projectRef.findUnique({ where: { ref } })
  const project = row
    ? await prisma.project.findFirst({
        // PocketBase projects are not part of /v1.
        where: { id: row.projectId, organizationId: actor.organizationId, engine: 'supabase', status: { not: 'deleted' } },
        include: { envVars: true },
      })
    : null
  return reached(actor, project, permission)
}

/** A project by id or slug, of the given engine, if this token reaches it. For `/api/platform`. */
export async function tokenEngineProject(actor: TokenActor, idOrSlug: string, engine: string, permission: Permission) {
  const project = await prisma.project.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }], organizationId: actor.organizationId, engine, status: { not: 'deleted' } },
    include: { envVars: true },
  })
  return reached(actor, project, permission)
}

async function reached<T extends { id: string }>(actor: TokenActor, project: T | null, permission: Permission): Promise<T> {
  if (!project || (actor.projectId && actor.projectId !== project.id)) throw new TokenError('Project not found', 404)
  if (!(await tokenAllows(actor, permission))) throw new TokenError(`This token may not do that (${permission})`, 403)
  return project
}

// --- The activity log --------------------------------------------------------

const hourly = new Map<string, Promise<void>>()

/**
 * What was asked, never what was sent. A call that changes something and a refusal are a row each.
 * Successful reads, and "too many requests", are one row for each token, route and project in an
 * hour, with their count: an agent that polls would otherwise bury everything else.
 */
export async function recordTokenUse(
  actor: TokenActor,
  entry: { method: string; route: string; project?: string; status: number; changes: boolean }
): Promise<void> {
  const { changes, ...asked } = entry
  const row = {
    action: 'access_token.used',
    organizationId: actor.organizationId,
    actorId: actor.userId,
    actorEmail: actor.email,
    targetType: 'access_token',
    targetId: actor.tokenId,
  }
  const metadata = { name: actor.tokenName, access: actor.access, ...asked }
  const summed = entry.status === 429 || (entry.status < 400 && !changes)
  if (!summed) {
    await prisma.auditLog.create({ data: { ...row, metadata } }).catch(() => undefined)
    return
  }
  const hour = new Date().toISOString().slice(0, 13)
  const id = `tok-${createHash('sha256').update([actor.tokenId, entry.method, entry.route, entry.project ?? '', entry.status, hour].join('|')).digest('hex').slice(0, 32)}`
  // One after another for the same row, so that no count is lost.
  const next = (hourly.get(id) ?? Promise.resolve()).then(async () => {
    const found = await prisma.auditLog.findUnique({ where: { id }, select: { metadata: true } })
    const calls = Number((found?.metadata as { calls?: number } | null)?.calls ?? 0) + 1
    if (found) await prisma.auditLog.update({ where: { id }, data: { metadata: { ...metadata, calls } } })
    else await prisma.auditLog.create({ data: { id, ...row, metadata: { ...metadata, calls } } })
  })
  const settled = next.catch(() => undefined)
  hourly.set(id, settled)
  await settled
  if (hourly.get(id) === settled) hourly.delete(id)
}
