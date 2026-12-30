import { createWith, requestedEngine } from '@/lib/engines/requests'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { createProject } from '@/lib/project'
import { startDeploy } from '@/lib/deploy-jobs'
import { databasePasswordError } from '@/lib/new-project-options'
import {
  listAccessibleOrganizationIds,
  recordAudit,
  requireOrgPermission,
} from '@/lib/access'
import { getSession, unauthorized } from '@/lib/api-auth'
import { liveStates } from '@/lib/engines/live'
import { previewActiveSlot } from '@/lib/account-capacity'
import { previewCapacity } from '@/lib/server-capacity'

/**
 * Projects.
 *
 * Both verbs are scoped to what the caller may actually see or do: the list is
 * filtered to their organizations, and creating one requires `project:create`
 * on the target organization rather than merely being signed in.
 */

export async function GET(request: NextRequest) {
  try {
    const session = await getSession(request)
    if (!session) return unauthorized()

    const organizationIds = await listAccessibleOrganizationIds(session.user.id)

    const projects = await prisma.project.findMany({
      where: {
        OR: [
          // Projects without an organization belong to their creator.
          { ownerId: session.user.id },
          ...(organizationIds.length > 0 ? [{ organizationId: { in: organizationIds } }] : []),
        ],
      },
      // Deliberately not including envVars: this list must never carry secrets.
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        region: true,
        engine: true,
        status: true,
        domain: true,
        domainVerified: true,
        studioDomain: true,
        studioDomainVerified: true,
        organizationId: true,
        ownerId: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    })

    const runtime = await liveStates(projects)
    return NextResponse.json({
      projects: projects.map((p) => ({ ...p, runtime: runtime ? runtime[p.slug] : null })),
    })
  } catch (error) {
    console.error('List projects error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession(request)
  if (!session) return unauthorized()

  // The account's total-slot limit is checked inside createProject/engine.create (where the row
  // is made), and the active-slot limit plus the full-server guard inside deployProject/engine's
  // start (where containers actually start) — the same single entry point every other way in
  // uses, so this route does not re-check either.
  return create(request, session)
}

async function create(request: NextRequest, session: NonNullable<Awaited<ReturnType<typeof getSession>>>) {
  try {

    const { name, description = '', organizationId, region, databasePassword, security, engine: engineId, deploy } = await request.json()

    if (!name) {
      return NextResponse.json({ error: 'Project name is required' }, { status: 400 })
    }

    // Creating inside an organization requires the permission there; a project
    // created outside any organization is only ever the creator's own.
    if (organizationId) {
      const auth = await requireOrgPermission(request, organizationId, 'project:create')
      if (auth.response) return auth.response
    }

    const engine = requestedEngine(engineId)
    if (engine === undefined) return NextResponse.json({ error: 'That kind of project cannot be created here' }, { status: 400 })

    // Advisory only (see previewActiveSlot/previewCapacity): so a full server, or an account
    // already at its limit, does not leave a dead, undeployed row behind. The real, authoritative
    // check is inside createProject/engine.create and deployProject/engine's start.
    if (engine || deploy) {
      const activePreview = await previewActiveSlot(session.user.id)
      if (!activePreview.ok) return NextResponse.json({ error: activePreview.error }, { status: activePreview.status })
      const capacityPreview = await previewCapacity(engine?.id ?? 'supabase')
      if (!capacityPreview.ok) return NextResponse.json({ error: capacityPreview.error }, { status: capacityPreview.status })
    }

    if (engine) {
      const made = await createWith(engine, { name: String(name).trim(), ownerId: session.user.id, organizationId: organizationId ?? null, description })
      await recordAudit({
        action: 'project.create',
        organizationId: organizationId ?? null,
        actorId: session.user.id,
        actorEmail: session.user.email,
        targetType: 'project',
        targetId: made.project.id,
        metadata: { name, engine: engine.id },
      })
      return NextResponse.json(made)
    }

    const result = await createProject(name, session.user.id, description, {
      organizationId,
      region,
      databasePassword,
      security,
    })

    if (!result.success) {
      const badInput = databasePassword ? databasePasswordError(databasePassword) : null
      const status = (result as { status?: 403 | 503 | 409 }).status ?? (badInput ? 400 : 500)
      return NextResponse.json({ error: result.error }, { status })
    }

    await recordAudit({
      action: 'project.create',
      organizationId: organizationId ?? null,
      actorId: session.user.id,
      actorEmail: session.user.email,
      targetType: 'project',
      targetId: (result.project as { id?: string } | undefined)?.id ?? null,
      metadata: { name, region: region ?? null },
    })

    // The panel's New project asks for this; a caller that configures first deploys afterwards.
    const made = (result.project as { id: string; status?: string } | undefined)
    if (deploy && made) {
      // The project exists by now: a start that cannot be begun is shown on its page, not as
      // a failed creation.
      await startDeploy(made.id).catch((error) => console.error('Could not start the new project:', error))
      return NextResponse.json({ ...result, project: { ...made, status: 'provisioning' } })
    }

    return NextResponse.json(result)
  } catch (error) {
    console.error('Create project error:', error)
    // Engines throw messages a person can act on.
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Internal server error' }, { status: 500 })
  }
}
