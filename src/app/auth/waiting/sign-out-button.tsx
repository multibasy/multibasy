'use client'

import { signOut } from 'next-auth/react'

export function SignOutButton() {
  return (
    <button
      onClick={() => void signOut({ redirectTo: '/auth/login' })}
      className="mt-6 rounded-md border border-border px-4 py-2 text-sm text-foreground hover:bg-accent"
    >
      Sign out
    </button>
  )
}
