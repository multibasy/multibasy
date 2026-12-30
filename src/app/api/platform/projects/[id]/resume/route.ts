import { isPersonalToken } from '@/lib/access-tokens'
import { pocketbaseCall } from '@/lib/platform-token'
import { NextRequest, NextResponse } from 'next/server'
import { apiTokenErrorResponse, requirePlatformAccess } from '@/lib/api-tokens'
import { prisma } from '@/lib/db'
import { startProject } from '@/lib/engines/lifecycle'

/** Token twin of the session route: resume a project (slug or id), data and volumes untouched. */
export async function POST(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  if (isPersonalToken(request)) {
    return pocketbaseCall(request, (await ctx.params).id, '/api/platform/projects/{id}/resume', 'project:deploy', async (project) => {
      const result = await startProject(project.id)
      return result.success ? { success: true, status: 'active' } : Response.json({ error: result.error }, { status: 500 })
    })
  }
  try {
    const actor = await requirePlatformAccess(request, 'admin')
    const { id } = await ctx.params
    const project = await prisma.project.findFirst({ where: { OR: [{ slug: id }, { id }] } })
    if (!project) return NextResponse.json({ error: 'No such project' }, { status: 404 })

    const result = await startProject(project.id)
    if (!result.success) return NextResponse.json({ error: result.error }, { status: 500 })

    await prisma.auditLog
      .create({
        data: {
          action: 'platform.project.resume',
          targetType: 'project',
          targetId: project.id,
          actorId: actor.userId,
          actorEmail: actor.email,
          metadata: { slug: project.slug, via: actor.kind },
        },
      })
      .catch(() => undefined)
    return NextResponse.json({ success: true, status: 'active' })
  } catch (error) {
    return apiTokenErrorResponse(error)
  }
}
