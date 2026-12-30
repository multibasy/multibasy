import { TokenError, tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'

export const dynamic = 'force-dynamic'

const NO_DIRECT_DATABASE =
  'This server has no public database port, so db push, db pull, migration list and migration up do not work: use `supabase db query --linked` or the MCP tools apply_migration and execute_sql instead.'

/** The CLI asks for this just before it connects to Postgres. */
export const POST = v1<{ ref: string }>(
  '/v1/projects/{ref}/cli/login-role',
  async (actor, _request, { ref }) => {
    await tokenProject(actor, ref, 'project:read')
    throw new TokenError(NO_DIRECT_DATABASE, 400)
  },
  { changes: false }
)

export const DELETE = v1<{ ref: string }>('/v1/projects/{ref}/cli/login-role', async (actor, _request, { ref }) => {
  await tokenProject(actor, ref, 'project:read')
  return { message: 'ok' }
}, { changes: false })
