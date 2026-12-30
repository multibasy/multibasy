'use client'

import { useCallback, useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface Issuer {
  id: string
  type: string
  issuer: string
  audiences: string[]
}

type Field = [name: string, label: string, placeholder: string]

const AUDIENCE: Field = ['audience', 'Audience ("aud" in your tokens)', 'https://api.example.com']
const OPTIONAL_AUDIENCE: Field = ['audience', 'Audience (optional)', '']

const TYPES: Record<string, { name: string; fields: Field[] }> = {
  firebase: { name: 'Firebase', fields: [['projectId', 'Firebase project ID', 'my-app-1234']] },
  clerk: { name: 'Clerk', fields: [['domain', 'Clerk domain', 'example.clerk.accounts.dev'], OPTIONAL_AUDIENCE] },
  auth0: { name: 'Auth0', fields: [['domain', 'Tenant domain', 'example.eu.auth0.com'], AUDIENCE] },
  cognito: { name: 'Amazon Cognito', fields: [['userPoolId', 'User pool ID', 'eu-west-1_AbCd1234'], ['audience', 'App client ID', '']] },
  workos: { name: 'WorkOS', fields: [['clientId', 'Client ID', 'client_...'], OPTIONAL_AUDIENCE] },
  custom: { name: 'Other (OIDC)', fields: [['issuer', 'Issuer ("iss" in your tokens)', 'https://auth.example.com'], AUDIENCE] },
}

/** Outside services whose sign-in tokens the project's REST and Storage accept. */
export function ThirdPartyAuthSettings({ projectId }: { projectId: string }) {
  const [issuers, setIssuers] = useState<Issuer[] | null>(null)
  const [type, setType] = useState('firebase')
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState(true)
  const [error, setError] = useState('')
  const path = `/api/projects/${projectId}/auth/third-party`

  const load = useCallback(async () => {
    const response = await fetch(path)
    const data = await response.json().catch(() => ({}))
    // Nothing to show to a role that may not read keys.
    if (response.status === 403) return
    if (!response.ok) return setError(data.error ?? `Could not load (${response.status})`)
    setIssuers(data.issuers)
    setActive(data.active || data.issuers.length === 0)
  }, [path])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (active) return
    const timer = setInterval(() => void load(), 15_000)
    return () => clearInterval(timer)
  }, [active, load])

  async function send(url: string, init: RequestInit) {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(url, init)
      const data = await response.json()
      if (!response.ok) return setError(data.error ?? `Failed (${response.status})`)
      setValues({})
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed')
    } finally {
      setBusy(false)
    }
  }

  const add = () => send(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...values, type }) })

  const remove = (issuer: Issuer) => {
    if (confirm(`Stop accepting tokens from "${issuer.issuer}"? People signed in through it lose access.`)) {
      void send(`${path}?issuer=${issuer.id}`, { method: 'DELETE' })
    }
  }

  if (!issuers && !error) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>Third-party auth</CardTitle>
        <CardDescription>
          Accept sign-in tokens from another service in REST and Storage. A token needs the claim role = &quot;authenticated&quot; to act as
          a signed-in user. Realtime and Functions do not accept these tokens yet.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <p className="text-sm text-red-500">{error}</p>}
        {!active && (
          <p className="text-sm text-amber-500">
            Starting: connections opened before the change must close first, which takes up to 10 minutes. Outside tokens are refused until then.
          </p>
        )}
        {issuers?.map((issuer) => (
          <div key={issuer.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
            <div>
              <p className="font-medium">{TYPES[issuer.type]?.name ?? issuer.type}</p>
              <p className="text-xs text-muted-foreground">{issuer.issuer}</p>
              <p className="text-xs text-muted-foreground">{issuer.audiences.length ? `audience: ${issuer.audiences.join(', ')}` : 'any audience'}</p>
            </div>
            <Button variant="outline" disabled={busy} onClick={() => remove(issuer)}>Remove</Button>
          </div>
        ))}
        <div className="space-y-2">
          <Label htmlFor="third-party-type">Add a provider</Label>
          <select
            id="third-party-type"
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            value={type}
            onChange={(e) => {
              setType(e.target.value)
              setValues({})
            }}
          >
            {Object.entries(TYPES).map(([key, value]) => (
              <option key={key} value={key}>{value.name}</option>
            ))}
          </select>
          {TYPES[type].fields.map(([name, label, placeholder]) => (
            <div key={name} className="space-y-1">
              <Label htmlFor={`third-party-${name}`}>{label}</Label>
              <Input id={`third-party-${name}`} placeholder={placeholder} value={values[name] ?? ''} onChange={(e) => setValues({ ...values, [name]: e.target.value })} />
            </div>
          ))}
          <Button disabled={busy} onClick={() => void add()}>{busy ? 'Working...' : 'Add provider'}</Button>
        </div>
      </CardContent>
    </Card>
  )
}
