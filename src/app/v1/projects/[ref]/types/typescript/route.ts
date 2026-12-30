import { tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'
import { envOf, typescriptTypes } from '@/lib/v1-project'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/types/typescript', async (actor, request, { ref }) => {
  const project = await tokenProject(actor, ref, 'project:read')
  const included = new URL(request.url).searchParams.get('included_schemas') ?? 'public'
  return typescriptTypes(project.slug, envOf(project), included, request.signal)
})
