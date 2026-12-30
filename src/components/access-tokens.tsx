'use client'

import { useCallback, useEffect, useState } from 'react'

/**
 * Personal access tokens for the official CLI and MCP server: a person's own on the account page,
 * and on an organization's settings the ones that reach it.
 */

interface Token {
  id: string
  name: string
  prefix: string
  access: string
  organizationId?: string
  projectId?: string | null
  owner?: string
  reaches?: string
  lastUsedAt: string | null
  expiresAt: string
  revokedAt?: string | null
}
interface Organization {
  id: string
  name: string
  projects: Array<{ id: string; name: string }>
}

const field = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground'
const button = 'rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50'
const day = (value: string) => new Date(value).toISOString().slice(0, 10)

async function call(url: string, init?: RequestInit) {
  const response = await fetch(url, init)
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error ?? 'That did not work')
  return body
}

function TokenList({ tokens, describe, onRevoke }: { tokens: Token[]; describe: (token: Token) => string; onRevoke: (id: string) => void }) {
  const [asking, setAsking] = useState('')
  if (tokens.length === 0) return <p className="mt-4 text-sm text-muted-foreground">No tokens.</p>
  return (
    <ul className="mt-4 divide-y divide-border rounded-lg border border-border bg-surface">
      {tokens.map((token) => (
        <li key={token.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="min-w-0">
            <p className="text-sm text-foreground">
              {token.name} <span className="font-mono text-xs text-muted-foreground">{token.prefix}</span>
            </p>
            <p className="text-xs text-muted-foreground">
              {token.access === 'full' ? 'Full' : 'Read'} · {describe(token)} · ends {day(token.expiresAt)} ·{' '}
              {token.lastUsedAt ? `last used ${day(token.lastUsedAt)}` : 'never used'}
            </p>
          </div>
          {token.revokedAt ? (
            <span className="text-xs text-muted-foreground">Revoked {day(token.revokedAt)}</span>
          ) : asking === token.id ? (
            <span className="flex gap-2">
              <button type="button" className={`${button} text-destructive`} onClick={() => onRevoke(token.id)}>Revoke now</button>
              <button type="button" className={button} onClick={() => setAsking('')}>Keep</button>
            </span>
          ) : (
            <button type="button" className={button} onClick={() => setAsking(token.id)}>Revoke</button>
          )}
        </li>
      ))}
    </ul>
  )
}

export function PersonalTokens() {
  const [tokens, setTokens] = useState<Token[]>([])
  const [organizations, setOrganizations] = useState<Organization[]>([])
  const [form, setForm] = useState({ name: '', access: 'read', organizationId: '', projectId: '', expiresInDays: '30' })
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const body = await call('/api/access-tokens')
      setTokens(body.tokens)
      setOrganizations(body.organizations)
      setForm((current) => (current.organizationId ? current : { ...current, organizationId: body.organizations[0]?.id ?? '' }))
    } catch (caught) {
      setError((caught as Error).message)
    }
  }, [])
  useEffect(() => void load(), [load])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
      await load()
    } catch (caught) {
      setError((caught as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const create = () =>
    run(async () => {
      const body = await call('/api/access-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, projectId: form.projectId || undefined, expiresInDays: Number(form.expiresInDays) }),
      })
      setSecret(body.token)
      setForm((current) => ({ ...current, name: '' }))
    })

  const organization = organizations.find((o) => o.id === form.organizationId)
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) =>
    setForm((current) => ({ ...current, [key]: event.target.value, ...(key === 'organizationId' ? { projectId: '' } : {}) }))
  const where = (token: Token) => {
    const found = organizations.find((o) => o.id === token.organizationId)
    if (!found) return 'an organization you left'
    return token.projectId ? `${found.name} / ${found.projects.find((p) => p.id === token.projectId)?.name ?? 'a project that left'}` : found.name
  }

  return (
    <section className="mt-12" id="access-tokens">
      <h2 className="text-lg font-medium text-foreground">Access tokens</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        For the official Supabase CLI and MCP server. A token never does more than you may at that moment, and never makes
        tokens, deletes a project or changes members. A read token can still read every row of its projects, the auth
        tables included.
      </p>
      <div className="mt-4 grid gap-3 rounded-lg border border-border bg-surface p-5 sm:grid-cols-2">
        <label className="text-sm">Name<input className={field} value={form.name} onChange={set('name')} placeholder="For example: my laptop" /></label>
        <label className="text-sm">
          Access
          <select className={field} value={form.access} onChange={set('access')}>
            <option value="read">Read: look, and read-only SQL</option>
            <option value="full">Full: change and deploy</option>
          </select>
        </label>
        <label className="text-sm">
          Organization
          <select className={field} value={form.organizationId} onChange={set('organizationId')}>
            {organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </label>
        <label className="text-sm">
          Project
          <select className={field} value={form.projectId} onChange={set('projectId')}>
            <option value="">All its projects</option>
            {organization?.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="text-sm">
          Ends
          <select className={field} value={form.expiresInDays} onChange={set('expiresInDays')}>
            <option value="7">In 7 days</option>
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In a year</option>
          </select>
        </label>
        <div className="flex items-end">
          <button type="button" className={button} disabled={busy || !form.name.trim() || !form.organizationId} onClick={create}>Create access token</button>
        </div>
      </div>
      {secret ? (
        <div className="mt-4 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-4">
          <p className="text-sm text-foreground">Copy it now. It is not shown again.</p>
          <code className="mt-2 block overflow-x-auto font-mono text-xs" data-testid="new-access-token">{secret}</code>
          <button type="button" className={`${button} mt-3`} onClick={() => setSecret('')}>I have stored it</button>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
      <TokenList tokens={tokens} describe={where} onRevoke={(id) => run(async () => void (await call(`/api/access-tokens/${id}`, { method: 'DELETE' })))} />
    </section>
  )
}

export function OrganizationTokens({ orgId }: { orgId: string }) {
  const [tokens, setTokens] = useState<Token[]>([])
  const [error, setError] = useState('')
  const base = `/api/organizations/${orgId}/access-tokens`
  const load = useCallback(async () => {
    try {
      setTokens((await call(base)).tokens)
    } catch (caught) {
      setError((caught as Error).message)
    }
  }, [base])
  useEffect(() => void load(), [load])

  return (
    <section className="mt-12 max-w-3xl" id="organization-access-tokens">
      <h2 className="text-lg font-medium text-foreground">Access tokens that reach this organization</h2>
      <p className="mt-1 text-sm text-muted-foreground">Tokens members made for the CLI or an agent. Revoking one ends its reach at once.</p>
      {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
      <TokenList
        tokens={tokens}
        describe={(token) => `${token.owner} · ${token.reaches}`}
        onRevoke={async (id) => {
          try {
            await call(`${base}/${id}`, { method: 'DELETE' })
            await load()
          } catch (caught) {
            setError((caught as Error).message)
          }
        }}
      />
    </section>
  )
}
