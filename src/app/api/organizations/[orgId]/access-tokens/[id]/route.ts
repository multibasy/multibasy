import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requireOrgPermission } from '@/lib/access'
import { notFound } from '@/lib/api-auth'
import { prisma } from '@/lib/db'

/** An administrator ends a token's reach into their organization. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ orgId: string; id: string }> }) {
  const { orgId, id } = await params
  const auth = await requireOrgPermission(request, orgId, 'member:update')
  if (auth.response) return auth.response
  const token = await prisma.accessToken.findFirst({ where: { id, organizationId: orgId } })
  if (!token) return notFound('Token')
  if (!token.revokedAt) {
    await prisma.accessToken.update({ where: { id }, data: { revokedAt: new Date() } })
    await recordAudit({ action: 'access_token.revoked', organizationId: orgId, actorId: auth.session.user.id, actorEmail: auth.session.user.email, targetType: 'access_token', targetId: id, metadata: { name: token.name } })
  }
  return NextResponse.json({ revoked: true })
}
