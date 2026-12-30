import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requirePanelOwner } from '@/lib/access'
import { prisma } from '@/lib/db'
import { giveOwnOrganization } from '@/lib/registration'

/** Approve or decline a waiting account. Panel owner only. */
export async function POST(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const { id } = await ctx.params
  const { action } = await request.json().catch(() => ({}))
  if (action !== 'approve' && action !== 'decline') {
    return NextResponse.json({ error: 'Approve or decline.' }, { status: 400 })
  }

  // Only an account that is waiting or was declined: this is not a way to shut out a working one.
  const changed = await prisma.user.updateMany({
    where: { id, approval: { in: ['pending', 'declined'] } },
    data: { approval: action === 'approve' ? 'approved' : 'declined' },
  })
  if (!changed.count) return NextResponse.json({ error: 'That account is not waiting.' }, { status: 409 })

  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, email: true, name: true } })
  if (action === 'approve' && user) await giveOwnOrganization(user)

  await recordAudit({
    action: `account.${action}`,
    actorId: auth.session.user.id,
    actorEmail: auth.session.user.email,
    targetType: 'user',
    targetId: id,
  })
  return NextResponse.json({ ok: true })
}
