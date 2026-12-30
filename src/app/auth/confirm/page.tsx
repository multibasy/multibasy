'use client'

import { useState } from 'react'
import { signIn } from 'next-auth/react'
import { BrandLogo } from '@/components/brand'

export default function ConfirmPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    const token = new URLSearchParams(window.location.search).get('token') ?? ''
    const res = await fetch('/api/auth/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, password }),
    })
    if (!res.ok) {
      setError((await res.json().catch(() => null))?.error ?? 'That did not work.')
      setBusy(false)
      return
    }
    await signIn('credentials', { email, password, redirectTo: '/organizations' })
  }

  const field = 'mt-1.5 w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-brand'

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6">
      <BrandLogo />
      <form onSubmit={submit} className="mt-8 w-full max-w-sm space-y-4">
        <h1 className="text-xl font-semibold text-foreground">Confirm your account</h1>
        <p className="text-sm text-muted-foreground">Enter the address and the password you registered with.</p>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <label className="block text-xs font-medium text-foreground">
          Email
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
        </label>
        <label className="block text-xs font-medium text-foreground">
          Password
          <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} className={field} />
        </label>
        <button disabled={busy} className="w-full rounded-md bg-brand py-2.5 text-sm font-medium text-brand-foreground disabled:opacity-60">
          Confirm and sign in
        </button>
      </form>
    </div>
  )
}
