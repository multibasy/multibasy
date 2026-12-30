import { v1 } from '@/lib/v1'
import { functionOne } from '@/lib/v1-functions'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string; name: string }>('/v1/projects/{ref}/functions/{name}', async (actor, _request, { ref, name }) => functionOne(actor, ref, name))
