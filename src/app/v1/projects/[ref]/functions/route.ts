import { v1 } from '@/lib/v1'
import { confirmDeployed, functionList } from '@/lib/v1-functions'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/functions', async (actor, _request, { ref }) => functionList(actor, ref))

export const PUT = v1<{ ref: string }>('/v1/projects/{ref}/functions', async (actor, request, { ref }) =>
  confirmDeployed(actor, ref, await request.json().catch(() => null))
)
