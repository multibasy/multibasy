import { v1 } from '@/lib/v1'

export const dynamic = 'force-dynamic'

export const GET = v1('/v1/profile', async (actor) => ({
  id: actor.userId,
  gotrue_id: actor.userId,
  primary_email: actor.email,
  username: actor.email.split('@')[0],
}))
