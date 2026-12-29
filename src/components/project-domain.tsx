'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'

/** A project's own domain, for engines that have no configuration page to hold it. */
export function ProjectDomain({ projectId, initial }: { projectId: string; initial: string | null }) {
  const router = useRouter()
  const [domain, setDomain] = useState(initial ?? '')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  async function save() {
    setBusy(true)
    setMessage('')
    try {
      const res = await fetch(`/api/projects/${projectId}/domain`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: domain.trim() || null }),
      })
      const json = await res.json()
      setMessage(json.error ?? json.message ?? 'Saved.')
      if (res.ok) router.refresh()
    } catch {
      setMessage('Could not save the domain.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mt-6 rounded-xl border border-border bg-card px-5 py-4">
      <h2 className="mb-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Custom domain</h2>
      <p className="mb-3 text-xs text-muted-foreground">Point the name at this server first. The generated address keeps working.</p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="api.example.com"
          aria-label="Custom domain"
          className="min-w-[240px] flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-sm"
        />
        <button onClick={() => void save()} disabled={busy} className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50">
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
      {message && <p className="mt-2 text-xs text-muted-foreground">{message}</p>}
    </section>
  )
}
