import { v1 } from '@/lib/v1'
import { deploy } from '@/lib/v1-functions'

export const dynamic = 'force-dynamic'

export const POST = v1<{ ref: string }>('/v1/projects/{ref}/functions/deploy', async (actor, request, { ref }) => deploy(actor, ref, request))
