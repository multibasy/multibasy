import { tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'

export const dynamic = 'force-dynamic'

/** No database address is public here, so there is no pooler to name. `link` carries on without. */
export const GET = v1<{ ref: string }>('/v1/projects/{ref}/config/database/pooler', async (actor, _request, { ref }) => {
  await tokenProject(actor, ref, 'project:read')
  return []
})
