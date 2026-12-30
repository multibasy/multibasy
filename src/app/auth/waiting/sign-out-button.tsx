'use client'

import { useEffect } from 'react'
import { signOut } from 'next-auth/react'

export function WaitingActions({ waiting }: { waiting: boolean }) {
  // Reading the session asks the database again, so an approval shows up without signing in anew.
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => {
      void fetch('/api/auth/session')
        .then((res) => res.json())
        .then((session) => {
          if (session?.user?.id) window.location.assign('/organizations')
        })
        .catch(() => undefined)
    }, 30_000)
    return () => clearInterval(timer)
  }, [waiting])

  return (
    <button
      onClick={() => void signOut({ redirectTo: '/auth/login' })}
      className="mt-6 rounded-md border border-border px-4 py-2 text-sm text-foreground hover:bg-accent"
    >
      Sign out
    </button>
  )
}
