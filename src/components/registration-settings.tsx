'use client'

import { useCallback, useEffect, useState } from 'react'

type Mode = 'invited' | 'approval' | 'open'

interface Limits {
  perAddress: number
  perNetwork: number
  perDay: number
}

const ACCOUNT_FIELDS: Array<{ id: 'activeLimit' | 'totalLimit'; label: string }> = [
  { id: 'activeLimit', label: 'Active at once' },
  { id: 'totalLimit', label: 'In all, sleeping included' },
]

const LIMIT_FIELDS: Array<{ id: keyof Limits; label: string }> = [
  { id: 'perAddress', label: 'From one address' },
  { id: 'perNetwork', label: 'From one network' },
  { id: 'perDay', label: 'In all' },
]

interface Data {
  mode: Mode
  account: { activeLimit: number; totalLimit: number }
  autoSleepDays: number
  providers: string[]
  emailSignup: boolean
  limits: Limits
  lastDay: { accepted: number; refused: number }
  waiting: Array<{ id: string; email: string; name: string | null; approval: string; createdAt: string }>
}

const MODES: Array<{ id: Mode; title: string; note: string }> = [
  { id: 'invited', title: 'Invited only', note: 'Strangers are refused.' },
  { id: 'approval', title: 'Anyone, after approval', note: 'An account waits, with no access, until you approve it here.' },
  {
    id: 'open',
    title: 'Anyone',
    note: 'No waiting. Projects run on this server: keep outside users away until its firewall rules are in place.',
  },
]

export function RegistrationSettings() {
  const [data, setData] = useState<Data | null>(null)
  const [mode, setMode] = useState<Mode>('invited')
  const [account, setAccount] = useState({ activeLimit: 0, totalLimit: 0 })
  const [autoSleepDays, setAutoSleepDays] = useState(2)
  const [message, setMessage] = useState('')
  const [limits, setLimits] = useState<Limits>({ perAddress: 0, perNetwork: 0, perDay: 0 })

  const load = useCallback(async () => {
    const res = await fetch('/api/admin/registration')
    if (!res.ok) return
    const next = (await res.json()) as Data
    setData(next)
    setMode(next.mode)
    setAccount(next.account)
    setAutoSleepDays(next.autoSleepDays)
    setLimits(next.limits)
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const send = async (url: string, method: string, body: object, done: string) => {
    setMessage('')
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    setMessage(res.ok ? done : ((await res.json().catch(() => null))?.error ?? 'That did not work.'))
    await load()
  }

  if (!data) return null

  return (
    <section className="rounded-lg border border-border bg-surface p-5">
      <h2 className="text-sm font-semibold text-foreground">Who may register</h2>
      <div className="mt-3 space-y-2">
        {MODES.map((m) => (
          <label key={m.id} className="flex cursor-pointer items-start gap-2.5 text-sm">
            <input type="radio" name="registration" checked={mode === m.id} onChange={() => setMode(m.id)} className="mt-1" />
            <span>
              <span className="text-foreground">{m.title}</span>
              <span className="block text-xs text-muted-foreground">{m.note}</span>
            </span>
          </label>
        ))}
      </div>
      <fieldset className="mt-4">
        <legend className="text-sm text-foreground">Databases of each self-registered account</legend>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-4">
          {ACCOUNT_FIELDS.map((field) => (
            <label key={field.id} className="flex items-center justify-between gap-2 text-sm text-foreground sm:justify-start">
              {field.label}
              <input
                type="number"
                min={0}
                max={1000}
                value={account[field.id]}
                onChange={(e) => setAccount({ ...account, [field.id]: Number(e.target.value) })}
                className="w-24 rounded-md border border-input bg-background px-2 py-1"
              />
            </label>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Invited accounts and yours have no limit.</p>
        <label className="mt-3 flex items-center justify-between gap-2 text-sm text-foreground sm:justify-start">
          Asleep after unused for
          <input
            type="number"
            min={1}
            max={365}
            value={autoSleepDays}
            onChange={(e) => setAutoSleepDays(Number(e.target.value))}
            className="w-24 rounded-md border border-input bg-background px-2 py-1"
          />
          days
        </label>
        <p className="mt-2 text-xs text-muted-foreground">
          For now this only ever puts a PocketBase database to sleep - Supabase databases are not affected yet. A
          database with no outside request and nobody working on it in the panel or Studio for this long gives its
          slot back; the next request wakes it. A project with its own cron jobs or schedule is never put to sleep
          this way. Turning off &quot;Sleep when idle&quot; on a project also keeps it out of this - including a
          PocketBase hook with its own cron this panel cannot see.
        </p>
      </fieldset>
      {mode !== 'invited' && (
        <fieldset className="mt-4">
          <legend className="text-sm text-foreground">New accounts without an invitation, in 24 hours</legend>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-4">
            {LIMIT_FIELDS.map((field) => (
              <label key={field.id} className="flex items-center justify-between gap-2 text-sm text-foreground sm:justify-start">
                {field.label}
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={limits[field.id]}
                  onChange={(e) => setLimits({ ...limits, [field.id]: Number(e.target.value) })}
                  className="w-24 rounded-md border border-input bg-background px-2 py-1"
                />
              </label>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Last 24 hours: {data.lastDay.accepted} counted, {data.lastDay.refused} refused.
          </p>
        </fieldset>
      )}
      {mode !== 'invited' && data.providers.length === 0 && !data.emailSignup && (
        <p className="mt-3 text-xs text-amber-700 dark:text-amber-400">
          No stranger can register yet: this panel has no Google or GitHub keys and cannot send mail.
        </p>
      )}
      <div className="mt-4 flex items-center gap-3">
        <button
          onClick={() => void send('/api/admin/registration', 'PUT', { mode, account, autoSleepDays, limits }, 'Saved.')}
          className="rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground"
        >
          Save
        </button>
        <span className="text-xs text-muted-foreground" role="status">{message}</span>
      </div>

      {data.waiting.length > 0 && (
        <>
          <h3 className="mt-6 text-sm font-semibold text-foreground">Waiting accounts</h3>
          <ul className="mt-2 divide-y divide-border">
            {data.waiting.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="text-foreground">
                  {u.email}
                  {u.name ? <span className="text-muted-foreground"> · {u.name}</span> : null}
                  {u.approval === 'declined' ? <span className="text-muted-foreground"> · declined</span> : null}
                </span>
                <span className="flex gap-2">
                  <button
                    onClick={() => void send(`/api/admin/accounts/${u.id}`, 'POST', { action: 'approve' }, 'Approved.')}
                    className="rounded-md border border-border px-2.5 py-1 text-xs"
                  >
                    Approve
                  </button>
                  {u.approval === 'pending' && (
                    <button
                      onClick={() => void send(`/api/admin/accounts/${u.id}`, 'POST', { action: 'decline' }, 'Declined.')}
                      className="rounded-md border border-border px-2.5 py-1 text-xs"
                    >
                      Decline
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
