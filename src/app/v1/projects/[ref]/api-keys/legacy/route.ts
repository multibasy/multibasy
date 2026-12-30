import { tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/api-keys/legacy', async (actor, _request, { ref }) => {
  await tokenProject(actor, ref, 'project:read')
  return { enabled: true }
})
