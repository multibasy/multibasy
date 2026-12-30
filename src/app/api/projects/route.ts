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
import { withProjectLock } from '@/lib/project-lock'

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

  const account = await prisma.user.findUnique({ where: { id: session.user.id }, select: { projectLimit: true } })
  const limit = account?.projectLimit
  if (limit === null || limit === undefined) return create(request, session)

  // One at a time for this account, so two clicks cannot both fit under the limit.
  return withProjectLock(`limit:${session.user.id}`, async () => {
    if ((await prisma.project.count({ where: { ownerId: session.user.id } })) >= limit) {
      return NextResponse.json({ error: `Your account can have ${limit} projects. Ask the panel owner for more.` }, { status: 403 })
    }
    return create(request, session)
  })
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
      return NextResponse.json({ error: result.error }, { status: badInput ? 400 : 500 })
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
