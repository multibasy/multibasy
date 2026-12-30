import { tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'
import { envOf, storageConfig } from '@/lib/v1-project'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/config/storage', async (actor, _request, { ref }) =>
  storageConfig(envOf(await tokenProject(actor, ref, 'project:read')))
)
