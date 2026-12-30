'use client'

import { useEffect, useState } from 'react'

const FIELDS = [
  { key: 'recordDays', label: 'Finished invitations and expired confirmation links, days' },
  { key: 'auditMonths', label: 'Audit log entries, months' },
] as const

export function RetentionSettings() {
  const [rules, setRules] = useState<{ recordDays: number; auditMonths: number } | null>(null)
  const [message, setMessage] = useState('')

  useEffect(() => {
    void fetch('/api/admin/retention')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        setRules(data)
        if (data?.unreadable) setMessage('The stored setting cannot be read and nothing is being deleted. Save to set it again.')
      })
      .catch(() => undefined)
  }, [])

  if (!rules) return null

  const save = async () => {
    setMessage('')
    const res = await fetch('/api/admin/retention', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rules) })
    setMessage(res.ok ? 'Saved.' : ((await res.json().catch(() => null))?.error ?? 'That did not work.'))
  }

  return (
    <section className="rounded-lg border border-border bg-surface p-5">
      <h2 className="text-sm font-semibold text-foreground">How long records are kept</h2>
      <p className="mt-1 text-xs text-muted-foreground">Older ones are deleted once a day. 0 keeps everything. Backups made earlier still hold them until they expire.</p>
      <div className="mt-3 space-y-2">
        {FIELDS.map((field) => (
          <label key={field.key} className="flex items-center justify-between gap-4 text-sm">
            <span>{field.label}</span>
            <input
              type="number"
              min={0}
              value={rules[field.key]}
              onChange={(event) => setRules({ ...rules, [field.key]: Number(event.target.value) })}
              className="w-24 rounded-md border border-input bg-background px-2 py-1 text-sm"
            />
          </label>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button type="button" onClick={() => void save()} className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent">
          Save
        </button>
        <span className="text-xs text-muted-foreground" role="status">{message}</span>
      </div>
    </section>
  )
}
