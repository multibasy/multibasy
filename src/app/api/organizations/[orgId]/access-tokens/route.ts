import { NextRequest, NextResponse } from 'next/server'

import { requireOrgPermission } from '@/lib/access'
import { prisma } from '@/lib/db'

/** Every live token that reaches this organization, for the people who administer its members. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params
  const auth = await requireOrgPermission(request, orgId, 'member:update')
  if (auth.response) return auth.response
  const tokens = await prisma.accessToken.findMany({
    where: { organizationId: orgId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, name: true, prefix: true, access: true, userId: true, projectId: true, createdAt: true, lastUsedAt: true, expiresAt: true },
  })
  const [users, projects] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: tokens.map((t) => t.userId) } }, select: { id: true, email: true } }),
    prisma.project.findMany({ where: { organizationId: orgId }, select: { id: true, name: true } }),
  ])
  const email = new Map(users.map((u) => [u.id, u.email]))
  const project = new Map(projects.map((p) => [p.id, p.name]))
  return NextResponse.json({
    tokens: tokens.map(({ userId, projectId, ...token }) => ({
      ...token,
      owner: email.get(userId) ?? 'a removed account',
      reaches: projectId ? (project.get(projectId) ?? 'a project that left') : 'the whole organization',
    })),
  })
}
