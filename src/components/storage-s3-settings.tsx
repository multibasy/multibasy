'use client'

import { useCallback, useEffect, useState } from 'react'

import { CopyField } from '@/components/copy-field'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface State {
  storage: boolean
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  fileSizeLimitMb: number
}

/** S3 access to the project's Storage, and the largest upload it takes. */
export function StorageS3Settings({ projectId }: { projectId: string }) {
  const [state, setState] = useState<State | null>(null)
  const [limit, setLimit] = useState('')
  const [revealed, setRevealed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const path = `/api/projects/${projectId}/storage/s3`

  const show = useCallback((data: State) => {
    setState(data)
    setLimit(String(data.fileSizeLimitMb))
  }, [])

  const load = useCallback(
    async (reveal: boolean) => {
      const response = await fetch(reveal ? `${path}?reveal=1` : path)
      const data = await response.json().catch(() => ({}))
      // Nothing to show to a role that may not read keys.
      if (response.status === 403) return
      if (!response.ok) return setMessage({ ok: false, text: data.error ?? `Could not load (${response.status})` })
      show(data)
      setRevealed(reveal)
    },
    [path, show]
  )

  useEffect(() => {
    void load(false)
  }, [load])

  async function send(init: RequestInit, done: string) {
    setBusy(true)
    setMessage(null)
    try {
      const response = await fetch(path, init)
      const data = await response.json()
      if (!response.ok) return setMessage({ ok: false, text: data.error ?? `Failed (${response.status})` })
      show(data)
      setRevealed(false)
      setMessage({ ok: true, text: done })
    } catch (error) {
      setMessage({ ok: false, text: error instanceof Error ? error.message : 'Failed' })
    } finally {
      setBusy(false)
    }
  }

  // Both of these cut off every client that has the present pair.
  const replace = () => {
    if (confirm('Make a new S3 key pair? Connected clients stop working until they get the new one.')) {
      void send({ method: 'POST' }, 'New key pair made. The old one no longer works.')
    }
  }
  const remove = () => {
    if (confirm('Remove the S3 key pair? Connected clients stop working.')) {
      void send({ method: 'DELETE' }, 'The key pair no longer works.')
    }
  }

  if (!state && !message) return null
  if (state && !state.storage) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Storage: S3 access and upload size</CardTitle>
          <CardDescription>This project does not run Storage. Turn it on under Services first.</CardDescription>
        </CardHeader>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Storage: S3 access and upload size</CardTitle>
        <CardDescription>
          Any S3 client can use this project&apos;s Storage with these values. The key pair passes all row
          rules, so keep it on servers. A change restarts Storage for a few seconds.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {message && <div className={`rounded px-3 py-2 text-sm ${message.ok ? 'text-green-500' : 'text-red-500'}`}>{message.text}</div>}
        {state && !state.accessKeyId && (
          <Button disabled={busy} onClick={() => void send({ method: 'POST' }, 'S3 access is on.')}>
            {busy ? 'Restarting Storage…' : 'Turn on S3 access'}
          </Button>
        )}
        {state?.accessKeyId && (
          <>
            {[
              ['Endpoint', state.endpoint],
              ['Region', state.region],
              ['Access key ID', state.accessKeyId],
              ['Secret access key', state.secretAccessKey],
            ].map(([label, value]) => (
              <div key={label} className="space-y-1">
                <Label>{label}</Label>
                {label === 'Secret access key' && !revealed ? (
                  <p className="font-mono text-sm text-muted-foreground">{value} (Reveal to copy)</p>
                ) : (
                  <CopyField label={label} value={value} />
                )}
              </div>
            ))}
            <div className="flex gap-2">
              <Button variant="outline" disabled={busy} onClick={() => void load(!revealed)}>
                {revealed ? 'Hide' : 'Reveal'}
              </Button>
              <Button variant="outline" disabled={busy} onClick={replace}>
                Replace
              </Button>
              <Button variant="outline" disabled={busy} onClick={remove}>
                Remove
              </Button>
            </div>
          </>
        )}
        {state && (
          <div className="space-y-1">
            <Label htmlFor="upload-limit">Largest upload, MB</Label>
            <div className="flex gap-2">
              <Input id="upload-limit" type="number" min={1} className="w-32" value={limit} onChange={(event) => setLimit(event.target.value)} />
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void send(
                    { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileSizeLimitMb: Number(limit) }) },
                    'Upload limit saved.'
                  )
                }
              >
                Save
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              A higher limit is also a question of disk: all projects share this server&apos;s disk, and there is no
              storage quota per project.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
