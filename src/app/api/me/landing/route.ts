import { NextResponse } from 'next/server'

import { getSessionUser } from '@/lib/auth'
import { requestedPath } from '@/lib/landing'
import { defaultLandingOf } from '@/lib/landing-user'

export const dynamic = 'force-dynamic'

/**
 * Where this session should land after signing in.
 *
 * The role is re-read from `users.role` rather than taken from the session token: a token carries
 * the role it was minted with, so a demotion would otherwise leave someone landing on the system
 * view until their token expired.
 *
 * `next` may be supplied to ask the same question the sign-in form is about to ask — an explicit
 * destination always wins — so the client does not have to reimplement the safety check.
 */
export async function GET(request: Request) {
  const user = await getSessionUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const account = await defaultLandingOf(user.id)
  const next = new URL(request.url).searchParams.get('next')
  const destination = requestedPath(next) ?? account.destination

  return NextResponse.json({ destination, systemAdmin: account.systemAdmin })
}
