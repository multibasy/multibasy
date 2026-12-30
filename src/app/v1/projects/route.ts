import { TokenError, tokenAllows } from '@/lib/access-tokens'
import { prisma } from '@/lib/db'
import { ensureRefs } from '@/lib/project-refs'
import { v1 } from '@/lib/v1'
import { projectShape } from '@/lib/v1-shapes'

export const dynamic = 'force-dynamic'

export const GET = v1('/v1/projects', async (actor) => {
  if (!(await tokenAllows(actor, 'project:read'))) throw new TokenError('This token may not do that (project:read)', 403)
  const organization = await prisma.organization.findUnique({ where: { id: actor.organizationId }, select: { id: true, slug: true } })
  if (!organization) return []
  const projects = await prisma.project.findMany({
    // PocketBase projects have no database, keys or functions: they are not part of this API.
    where: { organizationId: actor.organizationId, engine: 'supabase', status: { not: 'deleted' }, ...(actor.projectId ? { id: actor.projectId } : {}) },
    include: { envVars: true },
    orderBy: { createdAt: 'asc' },
  })
  const refs = await ensureRefs()
  return Promise.all(projects.map((project) => projectShape(project, refs.get(project.id)!, organization)))
})
