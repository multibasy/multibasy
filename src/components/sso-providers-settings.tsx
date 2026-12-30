'use client'

import { useCallback, useEffect, useState } from 'react'

import { CopyField } from '@/components/copy-field'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface Provider {
  id: string
  entityId: string
  domains: string[]
}

/** The company identity providers (SAML) people of the project may sign in through. */
export function SsoProvidersSettings({ projectId, apiUrl }: { projectId: string; apiUrl?: string }) {
  const [state, setState] = useState<{ enabled: boolean; providers: Provider[] } | null>(null)
  const [metadata, setMetadata] = useState('')
  const [domains, setDomains] = useState('')
  const [mapping, setMapping] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const path = `/api/projects/${projectId}/auth/sso-providers`
  const base = (apiUrl ?? '').replace(/\/+$/, '')

  const load = useCallback(async () => {
    const response = await fetch(path)
    const data = await response.json().catch(() => ({}))
    // Nothing to show to a role that may not read keys.
    if (response.status === 403) return
    if (!response.ok) return setError(data.error ?? `Could not load (${response.status})`)
    setState(data)
  }, [path])

  useEffect(() => {
    void load()
  }, [load])

  async function send(url: string, init: RequestInit): Promise<boolean> {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(url, init)
      const data = await response.json()
      if (!response.ok) {
        setError(data.error ?? `Failed (${response.status})`)
        return false
      }
      await load()
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function add() {
    const isXml = metadata.trim().startsWith('<')
    const ok = await send(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [isXml ? 'metadataXml' : 'metadataUrl']: metadata, domains: domains.split(/[\s,]+/).filter(Boolean), attributeMapping: mapping }),
    })
    if (ok) {
      setMetadata('')
      setDomains('')
      setMapping('')
    }
  }

  const remove = (provider: Provider) => {
    if (confirm(`Remove "${provider.entityId}"? Its users can no longer sign in through it.`)) {
      void send(`${path}?provider=${provider.id}`, { method: 'DELETE' })
    }
  }

  if (!state && !error) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>SSO providers (SAML)</CardTitle>
        <CardDescription>
          {state && !state.enabled
            ? 'SAML is off. Turn it on under Sign-in settings, group "SAML SSO".'
            : 'Apps sign people in with signInWithSSO({ domain }).'}
        </CardDescription>
      </CardHeader>
      {(state?.enabled || error) && (
        <CardContent className="space-y-4">
          {error && <p className="text-sm text-red-500">{error}</p>}
          {state?.enabled && base && (
            <div className="space-y-1">
              <Label>Give your identity provider this metadata address</Label>
              <CopyField label="Metadata address" value={`${base}/auth/v1/sso/saml/metadata`} />
            </div>
          )}
          {state?.providers.map((provider) => (
            <div key={provider.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
              <div>
                <p className="font-medium">{provider.entityId}</p>
                <p className="text-xs text-muted-foreground">{provider.domains.join(', ')}</p>
                <p className="font-mono text-xs text-muted-foreground">{provider.id}</p>
              </div>
              <Button variant="outline" disabled={busy} onClick={() => remove(provider)}>Remove</Button>
            </div>
          ))}
          {state?.enabled && (
            <div className="space-y-2">
              <Label htmlFor="sso-metadata">New provider: metadata address (https) or the metadata XML</Label>
              <textarea id="sso-metadata" rows={3} className="w-full rounded-md border bg-transparent px-3 py-2 text-sm" value={metadata} onChange={(e) => setMetadata(e.target.value)} />
              <Label htmlFor="sso-domains">E-mail domains</Label>
              <Input id="sso-domains" placeholder="example.com" value={domains} onChange={(e) => setDomains(e.target.value)} />
              <Label htmlFor="sso-mapping">Attribute mapping (JSON, optional)</Label>
              <Input id="sso-mapping" placeholder='{"keys":{"email":{"name":"mail"}}}' value={mapping} onChange={(e) => setMapping(e.target.value)} />
              <Button disabled={busy || !metadata.trim()} onClick={() => void add()}>Add provider</Button>
            </div>
          )}
        </CardContent>
      )}
    </Card>
  )
}
