import { v1 } from '@/lib/v1'
import { runSql } from '@/lib/v1-sql'

export const dynamic = 'force-dynamic'

export const POST = v1<{ ref: string }>(
  '/v1/projects/{ref}/database/query',
  async (actor, request, { ref }) => runSql(actor, ref, await request.json().catch(() => null), request.signal),
  // A read token can only have read; a full one may have changed something.
  { changes: (actor) => actor.access === 'full' }
)
