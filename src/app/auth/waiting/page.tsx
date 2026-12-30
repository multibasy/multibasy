import { redirect } from 'next/navigation'

import { auth } from '@/auth'
import { BrandLogo } from '@/components/brand'
import { WaitingActions } from './sign-out-button'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Waiting for approval' }

export default async function WaitingPage() {
  const session = await auth()
  if (!session?.user) redirect('/auth/login')
  if (!session.user.waiting) redirect('/organizations')
  const declined = session.user.waiting === 'declined'

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center">
      <BrandLogo />
      <h1 className="mt-8 text-2xl font-semibold text-foreground">
        {declined ? 'Your account was not approved' : 'Your account is waiting for approval'}
      </h1>
      <p className="mt-2 max-w-sm text-sm text-muted-foreground">
        {declined
          ? 'Ask the owner of this panel if you think this is a mistake.'
          : 'The owner of this panel has to approve it. This page moves on by itself once they do.'}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">{session.user.email}</p>
      <WaitingActions waiting={!declined} />
    </div>
  )
}
