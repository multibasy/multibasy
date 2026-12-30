'use client'

import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Check, Loader2 } from 'lucide-react'
import type { ProgressStage } from '@/lib/project-progress'

export interface Deployment {
  running: boolean
  error: string | null
  ready: boolean
  percent: number
  stages: ProgressStage[]
}

/** Follows a deploy until the project is ready or has failed. Null while there is nothing to follow. */
export function useDeployment(projectId: string, follow: boolean, onReady: () => void) {
  const [deployment, setDeployment] = useState<Deployment | null>(null)
  const [round, setRound] = useState(0)

  useEffect(() => {
    if (!follow && round === 0) return
    let timer: ReturnType<typeof setTimeout>
    let cancelled = false
    async function ask() {
      const next: Deployment | null = await fetch(`/api/projects/${projectId}/deploy`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
      if (cancelled) return
      if (next) setDeployment(next)
      if (next?.ready) return onReady()
      if (!next || !next.error) timer = setTimeout(ask, 5_000)
    }
    void ask()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // onReady only refreshes the page; a new identity must not restart the polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, follow, round])

  const retry = useCallback(async () => {
    setDeployment(null)
    await fetch(`/api/projects/${projectId}/deploy?background=1`, { method: 'POST' }).catch(() => null)
    setRound((n) => n + 1)
  }, [projectId])

  return { deployment, retry }
}

export function DeployNotice({ deployment, onRetry }: { deployment: Deployment | null; onRetry?: () => void }) {
  if (!deployment || deployment.ready) return null
  if (deployment.error) {
    return (
      <div role="alert" className="mb-4 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
        <p className="flex items-center gap-2 font-medium text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" /> This project could not be started
        </p>
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap text-xs text-muted-foreground">{deployment.error}</pre>
        {onRetry && (
          <button onClick={onRetry} className="mt-2 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-accent">
            Try again
          </button>
        )}
      </div>
    )
  }
  return (
    <div role="status" className="mb-4 rounded-lg border border-sky-500/40 bg-sky-500/10 p-3 text-sm">
      <p className="flex items-center gap-2 text-sky-300">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
        Starting your project ({deployment.percent}%). This takes a few minutes; you can leave this page.
      </p>
      <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
        {deployment.stages.map((stage) => (
          <li key={stage.key} className="flex items-center gap-2">
            {stage.done ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <span className="inline-block h-3.5 w-3.5" />}
            {stage.label}: {stage.detail}
          </li>
        ))}
      </ul>
    </div>
  )
}
