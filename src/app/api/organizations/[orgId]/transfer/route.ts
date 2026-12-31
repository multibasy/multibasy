import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { recordAudit } from '@/lib/access'
import { getSessionUser } from '@/lib/auth'
import { transferProjectOwner } from '@/lib/account-capacity'
import { syncRoutes } from '@/lib/engines/pocketbase'
import * as pbDocker from '@/lib/engines/pocketbase/docker'
import { can, engineOf } from '@/lib/engines'
import { FORMER_OWNER_ROLE, decideOwnershipTransfer, statusForDecision } from '@/lib/org-lifecycle'

/**
 * Transfer ownership of an organization to another member.
 *
 * Owner-only, and deliberately not gated on a permission: an administrator holds `member:update`
 * and could otherwise hand out ownership, which is exactly what our anti-escalation rule forbids
 * when changing a role. Ownership is a relationship on the organization, not a grantable right.
 *
 * Ownership lives in two places — `Organization.ownerId` and a membership whose role is `owner` — so
 * both move in one transaction. The previous owner keeps administrative access as an `admin`; they
 * are not removed from the organization.
 */
interface RouteContext {
  params: Promise<{ orgId: string }>
}

export async function POST(request: NextRequest, { params }: RouteContext) {
  try {
    const user = await getSessionUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { orgId } = await params
    const body = await request.json().catch(() => ({}))
    const memberId = typeof body?.memberId === 'string' ? body.memberId.trim() : ''

    const organization = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, name: true, ownerId: true },
    })
    if (!organization) {
      return NextResponse.json({ error: 'Organization not found.' }, { status: 404 })
    }

    const target = memberId
      ? await prisma.organizationMember.findFirst({
          where: { id: memberId, organizationId: orgId },
          select: { id: true, userId: true },
        })
      : null

    const decision = decideOwnershipTransfer({
      actorId: user.id,
      ownerId: organization.ownerId,
      targetUserId: target?.userId ?? '',
      isTargetMember: Boolean(target),
    })

    if (!decision.allowed) {
      return NextResponse.json(
        { error: decision.message, code: decision.code },
        { status: statusForDecision(decision.code) }
      )
    }

    // Projects the departing owner personally held, not every project in the org (a member's own
    // project moves with the member, not with the org's ownership) — specs/018. Read before the
    // transaction so the set is fixed before anything else moves.
    const ownedProjects = await prisma.project.findMany({
      where: { organizationId: orgId, ownerId: organization.ownerId },
      select: {
        id: true, slug: true, name: true, engine: true, status: true,
        engineVersion: true, idleMinutes: true, domain: true, organizationId: true, ownerId: true,
      },
    })

    // Both representations of ownership move together, or neither does.
    await prisma.$transaction([
      prisma.organization.update({
        where: { id: orgId },
        data: { ownerId: target!.userId },
      }),
      prisma.organizationMember.update({
        where: { id: target!.id },
        data: { role: 'owner', customRoleId: null },
      }),
      prisma.organizationMember.updateMany({
        where: { organizationId: orgId, userId: user.id },
        data: { role: FORMER_OWNER_ROLE },
      }),
    ])

    // The new owner's active limit decides only whether a project keeps running, never whether
    // the transfer itself goes through — it always lands with the new owner, dormant if there was
    // no room to keep it active. PocketBase can be woken by request later, so it is put straight
    // to `asleep`; Supabase has no such path, so its own stop (below) is what decides its status,
    // landing it on the `paused` it would get from being paused by hand.
    // Each project is handled on its own: one that fails to move must not stop the rest from
    // moving too, or leave the caller guessing which ones did - the organization itself has
    // already moved above regardless, so this loop finishing is never what the transfer's success
    // turns on.
    const sleptProjects: typeof ownedProjects = []
    const failedProjects: typeof ownedProjects = []
    for (const project of ownedProjects) {
      try {
        const sleepable = can(project, 'sleep')
        const { wentDormant } = await transferProjectOwner(project.id, target!.userId, sleepable ? 'asleep' : null)
        if (!wentDormant) continue
        sleptProjects.push(project)
        try {
          // A container briefly unreachable must not be the reason the transfer itself fails - one
          // attempt, best-effort, and move on either way. If this fails for PocketBase, the new
          // owner has one active project too many (specs/018) until auto-sleep's own repair pass
          // finds the row asleep with its container still genuinely running and puts it back to
          // active - simply counted, nothing stopped a second time, no mail, no audit note of its
          // own. Acceptable for a rare Docker error; never retried here.
          if (sleepable) await pbDocker.stopContainer(project.slug)
          else await engineOf(project).stop({ ...project, ownerId: target!.userId })
        } catch (error) {
          console.error('Failed to stop a transferred project that had to go dormant:', project.slug, error)
        }
      } catch (error) {
        console.error('Failed to move a project to its new owner during an ownership transfer:', project.slug, error)
        failedProjects.push(project)
      }
    }
    if (ownedProjects.some((project) => project.engine === 'pocketbase')) await syncRoutes()

    await recordAudit({
      action: 'org.ownership_transfer',
      organizationId: orgId,
      actorId: user.id,
      actorEmail: user.email,
      targetType: 'user',
      targetId: target!.userId,
      metadata: {
        organization: organization.name,
        from: user.email,
        to: target!.userId,
        formerOwnerRole: FORMER_OWNER_ROLE,
        ...(sleptProjects.length ? { sleptProjects: sleptProjects.map((project) => project.name) } : {}),
        ...(failedProjects.length ? { failedProjects: failedProjects.map((project) => project.name) } : {}),
      },
    })

    return NextResponse.json({
      success: true,
      ownerId: target!.userId,
      sleptProjects: sleptProjects.map((project) => project.name),
      failedProjects: failedProjects.map((project) => project.name),
    })
  } catch (error) {
    console.error('Transfer ownership error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
