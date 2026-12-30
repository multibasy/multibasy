import { tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'

export const dynamic = 'force-dynamic'

/** The CLI looks here when a database connection fails. Nothing is banned: there is no public port. */
export const POST = v1<{ ref: string }>(
  '/v1/projects/{ref}/network-bans/retrieve',
  async (actor, _request, { ref }) => {
    await tokenProject(actor, ref, 'project:read')
    return { banned_ipv4_addresses: [] }
  },
  { changes: false }
)
