import { tokenProject } from '@/lib/access-tokens'
import { prisma } from '@/lib/db'
import { v1 } from '@/lib/v1'
import { projectShape } from '@/lib/v1-shapes'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}', async (actor, _request, { ref }) => {
  const project = await tokenProject(actor, ref, 'project:read')
  const organization = await prisma.organization.findUniqueOrThrow({ where: { id: actor.organizationId }, select: { id: true, slug: true } })
  return projectShape(project, ref, organization)
})
