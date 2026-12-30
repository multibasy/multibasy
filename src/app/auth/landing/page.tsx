import { redirect } from 'next/navigation'
import { getSessionUser } from '@/lib/auth'
import { requestedPath } from '@/lib/landing'
import { defaultLandingOf } from '@/lib/landing-user'

export const dynamic = 'force-dynamic'

/**
 * Where a provider's sign-in comes back to. The provider is left before the account is known, so
 * the destination cannot be chosen on the sign-in form as it is for a password.
 */
export default async function LandingPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const next = requestedPath((await searchParams).next)
  const user = await getSessionUser()
  if (!user) redirect(next ? `/auth/login?next=${encodeURIComponent(next)}` : '/auth/login')
  redirect(next ?? (await defaultLandingOf(user.id)).destination)
}
