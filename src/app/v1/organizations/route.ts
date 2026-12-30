import { TokenError, tokenAllows } from '@/lib/access-tokens'
import { prisma } from '@/lib/db'
import { v1 } from '@/lib/v1'

export const dynamic = 'force-dynamic'

export const GET = v1('/v1/organizations', async (actor) => {
  if (!(await tokenAllows(actor, 'org:read'))) throw new TokenError('This token may not do that (org:read)', 403)
  const organization = await prisma.organization.findUnique({ where: { id: actor.organizationId }, select: { id: true, name: true, slug: true } })
  return organization ? [organization] : []
})
