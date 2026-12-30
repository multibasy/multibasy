'use client'

import { useEffect, useState } from 'react'
import { Loader2, AlertTriangle } from 'lucide-react'
import type { ProjectAddress } from '@/lib/project-address'

/** Asks until the address has a valid certificate; null while the first answer is on its way. */
export function useProjectAddress(projectId: string | null): ProjectAddress | null {
  const [address, setAddress] = useState<ProjectAddress | null>(null)

  useEffect(() => {
    setAddress(null)
    if (!projectId) return
    let timer: ReturnType<typeof setTimeout>
    let cancelled = false
    async function ask() {
      const next: ProjectAddress | null = await fetch(`/api/projects/${projectId}/address`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
      if (cancelled) return
      if (next) setAddress(next)
      if (!next?.ready) timer = setTimeout(ask, next?.failing ? 60_000 : 8_000)
    }
    void ask()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [projectId])

  return address
}

export function AddressNotice({ address }: { address: ProjectAddress | null }) {
  if (!address || address.ready) return null
  return (
    <div
      role="status"
      className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-300"
    >
      {address.failing ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />}
      <span>
        {address.failing
          ? `${address.host} still has no valid certificate, so browsers will warn about it. The project runs and its data is safe. The certificate is retried by the server; if this stays for hours, tell the platform administrator.`
          : `Address is being prepared: ${address.host} is getting its certificate. This usually takes under a minute.`}
      </span>
    </div>
  )
}
