import { v1 } from '@/lib/v1'
import { queryLogs } from '@/lib/v1-logs'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/analytics/endpoints/logs', async (actor, request, { ref }) =>
  queryLogs(actor, ref, new URL(request.url).searchParams)
)
