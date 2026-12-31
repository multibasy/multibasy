'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Github, LayoutGrid, List, Plus, Search, Users } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Field, Select } from '@/components/form-controls'
import { OrgSidebar } from '@/components/org-sidebar'
import { AddressNotice, useProjectAddress } from '@/components/project-address'

export type ProjectRow = { id: string; name: string; region: string; status: string; createdAt: string }

function statusLabel(status: string) {
  if (status === 'paused') return 'Project is paused'
  if (status === 'provisioning') return 'Provisioning'
  if (status === 'failed') return 'Deploy failed'
  if (status === 'stopped') return 'Stopped'
  if (status === 'missing') return 'Containers missing'
  if (status === 'down') return 'Not running'
  if (status === 'degraded') return 'Degraded'
  // RESTING (specs/018): an active database whose container the proxy's own idle reap stopped
  // for now. It still holds its account slot and wakes on the next request; "Asleep" alone would
  // read as off, so it says it is still active.
  if (status === 'sleeping') return 'Active, resting'
  // ASLEEP (specs/018): gave its slot back; only a panel-mediated wake can bring it up again.
  if (status === 'asleep') return 'Asleep'
  if (status === 'active') return 'Active'
  return status
}

export function OrgProjects({
  org,
  memberCount,
  initial,
  permissions,
  engines,
  defaultEngineId,
}: {
  org: { id: string; name: string }
  memberCount: number
  initial: ProjectRow[]
  permissions: string[]
  engines: Array<{ id: string; label: string; description: string; database: boolean }>
  /** specs/018, item 4: which engine the dialog opens on - PocketBase for a self-registered account. */
  defaultEngineId?: string
}) {
  const router = useRouter()
  const [projects, setProjects] = useState<ProjectRow[]>(initial)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [sort, setSort] = useState<'name' | 'created'>('created')
  const [view, setView] = useState<'grid' | 'list'>('grid')
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [security, setSecurity] = useState({ dataApi: true, exposeNewTables: true, autoRls: false })
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [engineId, setEngineId] = useState(defaultEngineId ?? engines[0]?.id ?? 'supabase')
  const database = engines.find((engine) => engine.id === engineId)?.database ?? true
  // Shown once after creating, and gone when the dialog is closed.
  const [created, setCreated] = useState<{ id: string; name: string; credentials: Array<{ label: string; value: string }> } | null>(null)

  const address = useProjectAddress(created?.id ?? null)

  const statuses = useMemo(
    () => Array.from(new Set(projects.map((project) => project.status))).sort(),
    [projects],
  )

  const filtered = useMemo(() => {
    const rows = projects.filter(
      (project) =>
        project.name.toLowerCase().includes(query.toLowerCase()) &&
        (statusFilter === '' || project.status === statusFilter),
    )
    return rows.sort((left, right) =>
      sort === 'name'
        ? left.name.localeCompare(right.name)
        : right.createdAt.localeCompare(left.createdAt),
    )
  }, [projects, query, statusFilter, sort])

  /**
   * The answer can be lost or be an error although the project was made (a proxy's timeout, a
   * later step failing). Look for it before telling somebody it failed.
   */
  async function findMade(wanted: string): Promise<string | null> {
    const known = new Set(projects.map((project) => project.id))
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch('/api/projects').catch(() => null)
      const list = res?.ok ? ((await res.json().catch(() => null))?.projects ?? []) : []
      const made = (list as Array<{ id: string; name: string; organizationId: string | null }>).find(
        (project) => project.name === wanted && project.organizationId === org.id && !known.has(project.id),
      )
      if (made) return made.id
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    return null
  }

  async function create() {
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          description: '',
          organizationId: org.id,
          engine: engineId,
          ...(database ? { databasePassword: password || undefined, security, deploy: true } : {}),
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data) {
        const made = res.ok || res.status >= 500 ? await findMade(name.trim()) : null
        if (made) router.push(`/project/${made}`)
        else setError(data?.error || 'Failed to create project')
        return
      }
      setProjects((prev) => [
        {
          id: data.project.id,
          name: data.project.name,
          region: data.project.region ?? '',
          status: data.project.status ?? 'provisioning',
          createdAt: data.project.createdAt ?? new Date().toISOString(),
        },
        ...prev,
      ])
      setName('')
      setPassword('')
      setOpen(false)
      if (data.credentials?.length) setCreated({ id: data.project.id, name: data.project.name, credentials: data.credentials })
      // A database project takes minutes to start: its own page shows how far it is.
      if (database) router.push(`/project/${data.project.id}`)
      else router.refresh()
    } catch {
      const made = await findMade(name.trim())
      if (made) router.push(`/project/${made}`)
      else setError('Failed to create project')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex">
      <OrgSidebar orgId={org.id} active="projects" permissions={permissions} />

      <main className="flex-1 px-6 py-10">
        <h1 className="text-2xl font-semibold text-foreground">Projects</h1>

        <div className="mt-8 grid gap-10 lg:grid-cols-[1fr_280px]">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-[220px] flex-1">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search for a project"
                  className="w-full rounded-md border border-input bg-surface py-2 pl-9 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-brand/25"
                />
              </div>
              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value)}
                className="rounded-md border border-input bg-surface px-2.5 py-2 text-sm text-foreground outline-none focus:border-brand"
              >
                <option value="">All statuses</option>
                {statuses.map((status) => (
                  <option key={status} value={status}>
                    {statusLabel(status)}
                  </option>
                ))}
              </select>
              <select
                aria-label="Sort projects"
                value={sort}
                onChange={(event) => setSort(event.target.value as 'name' | 'created')}
                className="rounded-md border border-input bg-surface px-2.5 py-2 text-sm text-foreground outline-none focus:border-brand"
              >
                <option value="created">Newest first</option>
                <option value="name">Name A–Z</option>
              </select>
              <div className="flex rounded-md border border-border">
                <button
                  type="button"
                  aria-label="Grid view"
                  aria-pressed={view === 'grid'}
                  onClick={() => setView('grid')}
                  className={`rounded-l-md p-2 ${view === 'grid' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent'}`}
                >
                  <LayoutGrid className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label="List view"
                  aria-pressed={view === 'list'}
                  onClick={() => setView('list')}
                  className={`rounded-r-md border-l border-border p-2 ${view === 'list' ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent'}`}
                >
                  <List className="h-4 w-4" />
                </button>
              </div>
              <button
                onClick={() => setOpen(true)}
                className="inline-flex items-center gap-2 rounded-md bg-brand px-3.5 py-2 text-sm font-medium text-brand-foreground transition-opacity hover:opacity-90"
              >
                <Plus className="h-4 w-4" /> New project
              </button>
            </div>

            {view === 'grid' ? (
            <div className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {filtered.map((p) => (
                <Link
                  key={p.id}
                  href={`/project/${p.id}`}
                  className="rounded-lg border border-border bg-surface p-4 transition-colors hover:border-brand/50 hover:bg-surface-2"
                >
                  <p className="truncate text-sm font-medium text-foreground">{p.name}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Self-hosted
                  </p>
                  <p className="mt-6 flex items-center gap-2 text-xs text-muted-foreground">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        p.status === 'active'
                          ? 'bg-brand'
                          : p.status === 'missing' || p.status === 'down' || p.status === 'failed'
                            ? 'bg-red-500'
                            : p.status === 'provisioning' || p.status === 'degraded'
                            ? 'bg-amber-400'
                            : 'bg-muted-foreground'
                      }`}
                    />
                    {statusLabel(p.status)}
                  </p>
                </Link>
              ))}
              {filtered.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border p-10 text-center text-sm text-muted-foreground sm:col-span-2 xl:col-span-3">
                  {projects.length === 0
                    ? 'No projects yet — create your first one.'
                    : 'No projects found.'}
                </p>
              ) : null}
            </div>
            ) : (
              <div className="mt-6 overflow-hidden rounded-lg border border-border bg-surface">
                <table className="w-full text-left text-sm">
                  <thead className="bg-muted text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5">Project</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filtered.map((p) => (
                      <tr key={p.id}>
                        <td className="px-4 py-3">
                          <Link href={`/project/${p.id}`} className="text-foreground hover:underline">
                            {p.name}
                          </Link>
                          <div className="text-xs text-muted-foreground">
                            Self-hosted
                          </div>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">{statusLabel(p.status)}</td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          {new Date(p.createdAt).toLocaleDateString()}
                        </td>
                      </tr>
                    ))}
                    {filtered.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="px-4 py-10 text-center text-sm text-muted-foreground">
                          {projects.length === 0
                            ? 'No projects yet — create your first one.'
                            : 'No projects match the current filter.'}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <aside>
            <div>
              <p className="text-sm font-medium text-foreground">This organization</p>
              <p className="text-xs text-muted-foreground">Live counts, no quotas: it runs on your own host</p>
            </div>
            <ul className="mt-5 space-y-3">
              {[
                { label: 'Projects', value: String(projects.length) },
                { label: 'Members', value: String(memberCount) },
              ].map((u) => (
                <li key={u.label} className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">{u.label}</span>
                  <span className="text-foreground">{u.value}</span>
                </li>
              ))}
            </ul>
            <Link
              href={`/org/${org.id}/team`}
              className="mt-5 inline-flex items-center gap-2 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
            >
              <Users className="h-3.5 w-3.5" /> Manage members &amp; roles
            </Link>
          </aside>
        </div>
      </main>

      <Dialog open={created !== null} onOpenChange={(next) => !next && setCreated(null)}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{address?.ready ? `${created?.name} is ready` : `${created?.name} is created`}</DialogTitle>
            <DialogDescription>Keep these now. The password is not shown again.</DialogDescription>
          </DialogHeader>
          <AddressNotice address={address} />
          <dl className="space-y-3 py-2">
            {created?.credentials.map((item) => (
              <div key={item.label}>
                <dt className="text-xs font-medium text-muted-foreground">{item.label}</dt>
                <dd className="mt-1 select-all break-all rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs">{item.value}</dd>
              </div>
            ))}
          </dl>
          <DialogFooter>
            <Link href={`/project/${created?.id}`} className="rounded-md bg-brand px-3.5 py-2 text-sm font-medium text-brand-foreground">
              Open project
            </Link>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Create a new project</DialogTitle>
            <DialogDescription>
              {database
                ? 'Your project gets a dedicated instance and a full Postgres database, with an API ready to use.'
                : 'Your project gets its own small instance with a database, sign-in, files and an API.'}
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] space-y-5 overflow-y-auto py-2 pr-1">
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
            <Field label="Organization">
              <div className="flex items-center gap-2 rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground">
                {org.name}
              </div>
            </Field>
            {engines.length > 1 && (
              <Field label="Kind of project">
                <div className="grid gap-2 sm:grid-cols-2">
                  {engines.map((engine) => (
                    <button
                      key={engine.id}
                      type="button"
                      aria-pressed={engine.id === engineId}
                      onClick={() => setEngineId(engine.id)}
                      className={`rounded-md border p-3 text-left ${engine.id === engineId ? 'border-brand bg-brand/10' : 'border-border hover:bg-accent'}`}
                    >
                      <span className="block text-sm font-medium text-foreground">{engine.label}</span>
                      <span className="block text-xs text-muted-foreground">{engine.description}</span>
                    </button>
                  ))}
                </div>
              </Field>
            )}
            <Field label="Project name">
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Project name"
                className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-brand/25"
              />
            </Field>
            {database && (
              <>
            <Field label="Git (optional)" hint="Push schema changes from your repository and we deploy them.">
              <button
                type="button"
                disabled
                title="Not available yet — see the GitHub integration ticket"
                className="inline-flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm text-muted-foreground opacity-60"
              >
                <Github className="h-4 w-4" /> Connect repository
              </button>
            </Field>
            <Field
              label="Database password"
              hint="At least 12 characters: letters, digits and . _ ~ - . Leave empty to generate one."
            >
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Type in a strong password"
                className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-brand/25"
              />
              <button
                type="button"
                onClick={() => {
                  const bytes = crypto.getRandomValues(new Uint8Array(24))
                  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
                  setPassword(Array.from(bytes, (b) => alphabet[b % alphabet.length]).join(''))
                  setShowPassword(true)
                }}
                className="mt-1 text-xs text-brand hover:underline"
              >
                Generate a password
              </button>
              <div className="mt-2 h-1 rounded-full bg-surface-2">
                <div
                  className="h-1 rounded-full bg-brand transition-all"
                  style={{ width: `${Math.min(password.length * 8, 100)}%` }}
                />
              </div>
            </Field>
            <Field label="Security">
              <div className="space-y-3">
                {(
                  [
                    ['dataApi', 'Enable Data API', 'Autogenerate a REST API for your public schema.'],
                    ['exposeNewTables', 'Expose new tables', 'Grants privileges to API roles by default.'],
                    ['autoRls', 'Automatic RLS', 'Enable Row Level Security on every new table.'],
                  ] as const
                ).map(([key, title, body]) => (
                  <label key={key} className="flex gap-2.5 text-sm">
                    <input
                      type="checkbox"
                      checked={security[key]}
                      onChange={(e) => setSecurity((prev) => ({ ...prev, [key]: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 accent-[hsl(var(--brand))]"
                    />
                    <span>
                      <span className="block text-foreground">{title}</span>
                      <span className="block text-xs text-muted-foreground">{body}</span>
                    </span>
                  </label>
                ))}
              </div>
            </Field>
              </>
            )}
          </div>

          <DialogFooter>
            <button
              onClick={() => setOpen(false)}
              className="rounded-md border border-border px-3.5 py-2 text-sm text-foreground transition-colors hover:bg-accent"
            >
              Cancel
            </button>
            <button
              onClick={create}
              disabled={busy}
              className="rounded-md bg-brand px-3.5 py-2 text-sm font-medium text-brand-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {busy ? 'Creating…' : 'Create new project'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
