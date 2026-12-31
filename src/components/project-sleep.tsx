'use client'

import { useState } from 'react'

const CHOICES = [
  [1, 'after 1 minute'],
  [15, 'after 15 minutes'],
  [60, 'after 1 hour'],
  [240, 'after 4 hours'],
  [0, 'never'],
] as const

/** How long a project may be idle before it is put to sleep; the next request wakes it. */
export function ProjectSleep({ projectId, initial }: { projectId: string; initial: number | null }) {
  const [minutes, setMinutes] = useState(initial ?? 60)
  const [message, setMessage] = useState('')

  async function save(next: number) {
    const before = minutes
    setMinutes(next)
    setMessage('Saving…')
    const res = await fetch(`/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idleMinutes: next }),
    }).catch(() => null)
    if (res?.ok) return setMessage('Saved.')
    setMinutes(before)
    setMessage((await res?.json().catch(() => null))?.error ?? 'Could not save.')
  }

  return (
    <section className="mt-6 rounded-xl border border-border bg-card px-5 py-4">
      <h2 className="mb-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Sleep when idle</h2>
      <p className="mb-3 text-xs text-muted-foreground">
        A sleeping project uses no memory. The next request wakes it. Choosing &quot;never&quot; also keeps it out of
        automatic sleep for being unused for days - useful for a PocketBase hook with its own cron this panel cannot
        see, the same way a schedule in Studio does for the other engine.
      </p>
      <select
        aria-label="Sleep when idle"
        value={minutes}
        onChange={(e) => void save(Number(e.target.value))}
        className="rounded-md border border-border bg-background px-2 py-1.5 text-sm"
      >
        {CHOICES.map(([value, label]) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
      {message && <span className="ml-3 text-xs text-muted-foreground">{message}</span>}
    </section>
  )
}
