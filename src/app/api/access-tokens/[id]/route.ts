import { NextRequest, NextResponse } from 'next/server'

import { recordAudit } from '@/lib/access'
import { getSession, notFound, unauthorized } from '@/lib/api-auth'
import { prisma } from '@/lib/db'

/** Revoke one of your own tokens. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession(request)
  if (!session) return unauthorized()
  const { id } = await params
  const token = await prisma.accessToken.findFirst({ where: { id, userId: session.user.id } })
  if (!token) return notFound('Token')
  if (!token.revokedAt) {
    await prisma.accessToken.update({ where: { id }, data: { revokedAt: new Date() } })
    await recordAudit({ action: 'access_token.revoked', organizationId: token.organizationId, actorId: session.user.id, actorEmail: session.user.email, targetType: 'access_token', targetId: id, metadata: { name: token.name } })
  }
  return NextResponse.json({ revoked: true })
}
