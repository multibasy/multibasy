import { isPersonalToken } from '@/lib/access-tokens'
import { pocketbaseList } from '@/lib/platform-token'
import { createWith, requestedEngine } from '@/lib/engines/requests'
import { NextRequest, NextResponse } from 'next/server'

import { apiTokenErrorResponse, requirePlatformAccess } from '@/lib/api-tokens'
import { prisma } from '@/lib/db'
import { createProject } from '@/lib/project'
import { liveStates } from '@/lib/engines/live'
import { previewActiveSlot } from '@/lib/account-capacity'
import { previewCapacity } from '@/lib/server-capacity'

/** Every project on the platform, and creation of one — for a token, not a browser. */
export async function GET(request: NextRequest) {
  if (isPersonalToken(request)) return pocketbaseList(request)
  try {
    await requirePlatformAccess(request, 'read')
    const projects = await prisma.project.findMany({
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, name: true, slug: true, status: true, engine: true, organizationId: true,
        createdAt: true, organization: { select: { name: true, slug: true } },
      },
    })
    const runtime = await liveStates(projects)
    return NextResponse.json({
      projects: projects.map((p) => ({ ...p, runtime: runtime ? runtime[p.slug] : null })),
    })
  } catch (error) {
    return apiTokenErrorResponse(error)
  }
}

export async function POST(request: NextRequest) {
  try {
    const actor = await requirePlatformAccess(request, 'admin')
    const body = (await request.json().catch(() => ({}))) as {
      name?: string
      description?: string
      organizationId?: string
      organization?: string
      region?: string
      databasePassword?: string
      engine?: string
      security?: { dataApi?: boolean; exposeNewTables?: boolean; autoRls?: boolean }
      /** Optional services (e.g. ["storage"]) to keep from the start — see createProject. */
      enabledServices?: string[]
    }

    const name = String(body.name ?? '').trim()
    if (!name) return NextResponse.json({ error: 'name is required' }, { status: 400 })

    // Accept the organization by id or by slug: a script usually knows the name it created.
    let organizationId = body.organizationId ?? null
    if (!organizationId && body.organization) {
      const org = await prisma.organization.findFirst({
        where: { OR: [{ id: body.organization }, { slug: body.organization }] },
      })
      if (!org) return NextResponse.json({ error: 'No such organization' }, { status: 404 })
      organizationId = org.id
    }

    const engine = requestedEngine(body.engine)
    if (engine === undefined) return NextResponse.json({ error: 'That kind of project cannot be created here' }, { status: 400 })
    if (engine) {
      // Advisory only: the real check is inside engine.create's own guardedStart. PocketBase
      // starts its container as part of create, so this is where a full server or an account
      // already at its active limit must be caught, not left as a dead row.
      const activePreview = await previewActiveSlot(actor.userId)
      if (!activePreview.ok) return NextResponse.json({ error: activePreview.error }, { status: activePreview.status })
      const capacityPreview = await previewCapacity(engine.id)
      if (!capacityPreview.ok) return NextResponse.json({ error: capacityPreview.error }, { status: capacityPreview.status })

      const made = await createWith(engine, { name, ownerId: actor.userId, organizationId, description: body.description })
      await prisma.auditLog
        .create({
          data: {
            action: 'platform.project.created', targetType: 'project', targetId: made.project.id,
            actorId: actor.userId, actorEmail: actor.email, metadata: { name, engine: engine.id, via: actor.kind },
          },
        })
        .catch(() => undefined)
      return NextResponse.json({ project: made.project, credentials: made.credentials }, { status: 201 })
    }

    // createProject reports success rather than throwing, so an unusable result is surfaced here
    // instead of half-written rows.
    const created = await createProject(name, actor.userId, body.description, {
      organizationId,
      region: body.region,
      databasePassword: body.databasePassword,
      security: body.security,
      enabledServices: body.enabledServices,
    })
    if (!created?.success || !created.project) {
      const status = (created as { status?: 403 | 503 | 409 } | undefined)?.status ?? 500
      return NextResponse.json(
        { error: status === 500 ? 'Project creation failed' : created?.error, detail: created?.error ?? null },
        { status }
      )
    }
    const project = created.project

    await prisma.auditLog
      .create({
        data: {
          action: 'platform.project.created',
          targetType: 'project',
          targetId: project.id,
          actorId: actor.userId,
          actorEmail: actor.email,
          metadata: { name, slug: project.slug, via: actor.kind },
        },
      })
      .catch(() => undefined)

    return NextResponse.json({ project }, { status: 201 })
  } catch (error) {
    return apiTokenErrorResponse(error)
  }
}
