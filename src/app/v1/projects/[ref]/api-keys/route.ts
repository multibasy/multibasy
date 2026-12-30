import { tokenAllows, tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'
import { apiKeys, envOf } from '@/lib/v1-project'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/api-keys', async (actor, request, { ref }) => {
  const project = await tokenProject(actor, ref, 'project:read')
  const reveal = new URL(request.url).searchParams.get('reveal') === 'true'
  return apiKeys(envOf(project), { secrets: await tokenAllows(actor, 'env:read') }, reveal)
})
