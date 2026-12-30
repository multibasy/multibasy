'use client'

import { useCallback, useEffect, useState } from 'react'

import { CopyField } from '@/components/copy-field'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface App {
  client_id: string
  client_name?: string
  client_type: string
  redirect_uris?: string[]
  registration_type?: string
  client_secret?: string
}

/** The apps registered with the project's OAuth 2.1 server. */
export function OAuthAppsSettings({ projectId }: { projectId: string }) {
  const [state, setState] = useState<{ enabled: boolean; apps: App[] } | null>(null)
  const [name, setName] = useState('')
  const [redirects, setRedirects] = useState('')
  const [isPublic, setPublic] = useState(false)
  const [made, setMade] = useState<App | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const path = `/api/projects/${projectId}/auth/oauth-apps`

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

  async function send(url: string, init: RequestInit): Promise<App | null> {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(url, init)
      const data = await response.json()
      if (!response.ok) {
        setError(data.error ?? `Failed (${response.status})`)
        return null
      }
      await load()
      return data
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed')
      return null
    } finally {
      setBusy(false)
    }
  }

  async function register() {
    const app = await send(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, redirectUris: redirects.split(/\s+/).filter(Boolean), type: isPublic ? 'public' : 'confidential' }),
    })
    if (!app) return
    setMade(app)
    setName('')
    setRedirects('')
  }

  const remove = async (app: App) => {
    if (!confirm(`Delete the app "${app.client_name ?? app.client_id}"? It can no longer sign people in.`)) return
    if (await send(`${path}?client=${app.client_id}`, { method: 'DELETE' })) setMade(null)
  }

  const renew = async (app: App) => {
    if (!confirm(`Make a new secret for "${app.client_name ?? app.client_id}"? The app stops working until it gets the new one.`)) return
    const result = await send(`${path}?secret=${app.client_id}`, { method: 'POST' })
    if (result) setMade(result)
  }

  if (!state && !error) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>OAuth apps</CardTitle>
        <CardDescription>
          {state && !state.enabled
            ? 'The OAuth server is off. Turn it on under Sign-in settings, group "OAuth server".'
            : 'Apps that may sign people in with this project.'}
        </CardDescription>
      </CardHeader>
      {(state?.enabled || error) && (
        <CardContent className="space-y-4">
          {error && <p className="text-sm text-red-500">{error}</p>}
          {made && (
            <div className="space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">{made.client_name}</p>
              <Label>Client ID</Label>
              <CopyField label="Client ID" value={made.client_id} />
              {made.client_secret && (
                <>
                  <Label>Client secret (shown this once)</Label>
                  <CopyField label="Client secret" value={made.client_secret} />
                </>
              )}
            </div>
          )}
          {state?.apps.map((app) => (
            <div key={app.client_id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
              <div>
                <p className="font-medium">
                  {app.client_name ?? 'Unnamed'} <span className="text-xs text-muted-foreground">{app.client_type}{app.registration_type === 'dynamic' ? ', registered itself' : ''}</span>
                </p>
                <p className="font-mono text-xs text-muted-foreground">{app.client_id}</p>
                <p className="text-xs text-muted-foreground">{app.redirect_uris?.join(' ')}</p>
              </div>
              <div className="flex gap-2">
                {app.client_type === 'confidential' && (
                  <Button variant="outline" disabled={busy} onClick={() => void renew(app)}>New secret</Button>
                )}
                <Button variant="outline" disabled={busy} onClick={() => void remove(app)}>Delete</Button>
              </div>
            </div>
          ))}
          {state?.enabled && (
            <div className="space-y-2">
              <Label htmlFor="oauth-app-name">New app: name</Label>
              <Input id="oauth-app-name" value={name} onChange={(e) => setName(e.target.value)} />
              <Label htmlFor="oauth-app-redirects">Redirect addresses, one per line</Label>
              <textarea
                id="oauth-app-redirects"
                rows={2}
                className="w-full rounded-md border bg-transparent px-3 py-2 text-sm"
                value={redirects}
                onChange={(e) => setRedirects(e.target.value)}
              />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={isPublic} onChange={(e) => setPublic(e.target.checked)} />
                Runs in a browser or on a device, so it cannot keep a secret (PKCE only)
              </label>
              <Button disabled={busy || !name.trim() || !redirects.trim()} onClick={() => void register()}>
                Register app
              </Button>
            </div>
          )}
        </CardContent>
      )}
    </Card>
  )
}
