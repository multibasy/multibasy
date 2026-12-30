import { v1 } from '@/lib/v1'
import { applyMigration, listMigrations } from '@/lib/v1-sql'

export const dynamic = 'force-dynamic'

export const GET = v1<{ ref: string }>('/v1/projects/{ref}/database/migrations', async (actor, request, { ref }) => listMigrations(actor, ref, request.signal))

export const POST = v1<{ ref: string }>('/v1/projects/{ref}/database/migrations', async (actor, request, { ref }) =>
  applyMigration(actor, ref, await request.json().catch(() => null), request.signal)
)
