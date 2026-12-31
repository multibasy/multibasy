'use client'

import { useCallback, useEffect, useState } from 'react'

interface Data {
  memoryFloorGb: number
  diskFloorGb: number
  freeMemoryGb: number
  freeDiskGb: number
  notSeparated?: string[]
  networkHelp?: string
}

const FIELDS = [
  { id: 'memoryFloorGb', free: 'freeMemoryGb', label: 'Memory, GiB' },
  { id: 'diskFloorGb', free: 'freeDiskGb', label: 'Disk, GiB' },
] as const

export function CapacitySettings() {
  const [data, setData] = useState<Data | null>(null)
  const [floors, setFloors] = useState({ memoryFloorGb: '', diskFloorGb: '' })
  const [message, setMessage] = useState('')

  const load = useCallback(async () => {
    const res = await fetch('/api/admin/capacity')
    if (!res.ok) return
    const next = (await res.json()) as Data
    setData(next)
    setFloors({ memoryFloorGb: String(next.memoryFloorGb), diskFloorGb: String(next.diskFloorGb) })
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const save = async () => {
    setMessage('')
    // An emptied field is not zero.
    const number = (text: string) => (text.trim() === '' ? null : Number(text))
    const res = await fetch('/api/admin/capacity', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ memoryFloorGb: number(floors.memoryFloorGb), diskFloorGb: number(floors.diskFloorGb) }),
    })
    setMessage(res.ok ? 'Saved.' : ((await res.json().catch(() => null))?.error ?? 'That did not work.'))
    if (res.ok) await load()
  }

  if (!data) return null

  return (
    <section className="rounded-lg border border-border bg-surface p-5">
      <h2 className="text-sm font-semibold text-foreground">Room that must stay free</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Below this no database is created or woken, for anyone. Running ones are not touched.
      </p>
      {data.notSeparated?.length ? (
        <p role="alert" className="mt-3 text-xs text-destructive">
          These projects are NOT yet on their own private network: {data.notSeparated.join(', ')}. The panel log says why for each.
          If there was no free network: {data.networkHelp}
        </p>
      ) : null}
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-6">
        {FIELDS.map((field) => (
          <label key={field.id} className="flex items-center gap-2 text-sm text-foreground">
            <span className="w-24 sm:w-auto">{field.label}</span>
            <input
              type="number"
              min={0}
              step="any"
              value={floors[field.id]}
              onChange={(e) => setFloors({ ...floors, [field.id]: e.target.value })}
              className="w-24 rounded-md border border-input bg-background px-2 py-1"
            />
            <span className="text-xs text-muted-foreground">{Math.floor(data[field.free])} free now</span>
          </label>
        ))}
      </div>
      <div className="mt-4 flex items-center gap-3">
        <button onClick={() => void save()} className="rounded-md bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground">
          Save
        </button>
        <span className="text-xs text-muted-foreground" role="status">{message}</span>
      </div>
    </section>
  )
}
