import { v1 } from '@/lib/v1'
import { functionBody } from '@/lib/v1-functions'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string; name: string }>('/v1/projects/{ref}/functions/{name}/body', async (actor, _request, { ref, name }) => functionBody(actor, ref, name))
