import { NextRequest, NextResponse } from 'next/server'

import { DEFAULT_DAYS, MAX_DAYS, mintAccessToken } from '@/lib/access-tokens'
import { loadOrgAccess, recordAudit } from '@/lib/access'
import { getSession, unauthorized } from '@/lib/api-auth'
import { prisma } from '@/lib/db'

/**
 * A person's own access tokens. A browser session only: a token can neither make, list nor revoke
 * tokens.
 */
export async function GET(request: NextRequest) {
  const session = await getSession(request)
  if (!session) return unauthorized()
  const userId = session.user.id
  const tokens = await prisma.accessToken.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, name: true, prefix: true, access: true, organizationId: true, projectId: true, createdAt: true, lastUsedAt: true, expiresAt: true, revokedAt: true },
  })
  // What a token can be made for: the person's organizations and their projects.
  const all = await prisma.organization.findMany({
    select: { id: true, name: true, projects: { where: { engine: 'supabase', status: { not: 'deleted' } }, select: { id: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const organizations: typeof all = []
  for (const organization of all) {
    if (await loadOrgAccess(userId, organization.id)) organizations.push(organization)
  }
  return NextResponse.json({ tokens, organizations })
}

export async function POST(request: NextRequest) {
  const session = await getSession(request)
  if (!session) return unauthorized()
  const body = (await request.json().catch(() => ({}))) as { name?: unknown; access?: unknown; organizationId?: unknown; projectId?: unknown; expiresInDays?: unknown }

  const name = String(body.name ?? '').trim().slice(0, 80)
  if (!name) return NextResponse.json({ error: 'Give the token a name' }, { status: 400 })
  const access = body.access ?? 'read'
  if (access !== 'read' && access !== 'full') return NextResponse.json({ error: 'Access is "read" or "full"' }, { status: 400 })
  const days = body.expiresInDays === undefined ? DEFAULT_DAYS : Number(body.expiresInDays)
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    return NextResponse.json({ error: `A token ends after 1 to ${MAX_DAYS} days` }, { status: 400 })
  }
  const organizationId = String(body.organizationId ?? '')
  if (!organizationId || !(await loadOrgAccess(session.user.id, organizationId))) {
    return NextResponse.json({ error: 'Choose one of your organizations' }, { status: 400 })
  }
  const projectId = body.projectId ? String(body.projectId) : null
  if (projectId && !(await prisma.project.findFirst({ where: { id: projectId, organizationId }, select: { id: true } }))) {
    return NextResponse.json({ error: 'That project is not in this organization' }, { status: 400 })
  }

  const { token, tokenHash, prefix } = mintAccessToken()
  const record = await prisma.accessToken.create({
    data: { name, access, organizationId, projectId, tokenHash, prefix, userId: session.user.id, expiresAt: new Date(Date.now() + days * 86_400_000) },
    select: { id: true, name: true, prefix: true, access: true, organizationId: true, projectId: true, createdAt: true, expiresAt: true },
  })
  await recordAudit({
    action: 'access_token.created',
    organizationId,
    actorId: session.user.id,
    actorEmail: session.user.email,
    targetType: 'access_token',
    targetId: record.id,
    metadata: { name, access, days, ...(projectId ? { projectId } : {}) },
  })
  return NextResponse.json({ ...record, token }, { status: 201 })
}
