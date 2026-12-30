import type { ReactNode } from 'react'

function Node({
  title,
  subtitle,
  accent = false,
  children,
}: {
  title: string
  subtitle?: string
  accent?: boolean
  children?: ReactNode
}) {
  return (
    <div
      className={`rounded-xl border px-4 py-3 ${
        accent ? 'border-brand-400/45 bg-brand-400/5' : 'border-line bg-surface-850'
      }`}
    >
      <div className={`font-display text-sm font-bold ${accent ? 'text-brand-400' : 'text-ink'}`}>{title}</div>
      {subtitle && <div className="mt-1 text-xs leading-relaxed text-muted">{subtitle}</div>}
      {children}
    </div>
  )
}

function Arrow({ label }: { label?: string }) {
  return (
    <div className="flex flex-col items-center py-0.5" aria-hidden={label ? undefined : true}>
      <svg width="16" height="22" viewBox="0 0 16 22" fill="none" aria-hidden="true">
        <path d="M8 0v18M3 13l5 5 5-5" stroke="var(--brand-400)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {label && <span className="mt-0.5 text-[11px] text-dim">{label}</span>}
    </div>
  )
}

const SUPABASE_PARTS = ['Postgres', 'Auth', 'REST', 'Storage', 'Realtime', 'Studio']
const POCKETBASE_PARTS = ['One small container', 'Own volume', 'Sleeps when idle', 'Wakes on request']

export function ArchDiagram() {
  return (
    <div className="mx-auto w-full max-w-4xl rounded-2xl border border-line bg-surface-900 p-4 sm:p-7">
      <div className="mx-auto max-w-md">
        <Node title="Browser and apps" subtitle="your users, scripts and services" />
      </div>
      <Arrow label="HTTPS" />
      <div className="mx-auto max-w-xl">
        <Node title="Traefik" subtitle="routes each project hostname to its own project" accent />
      </div>
      <Arrow />
      <div className="grid gap-3 md:grid-cols-2">
        <Node title="MultiBasy panel" subtitle="organizations, members, projects, tokens and backups" accent />
        <Node title="Control Postgres" subtitle="the panel's own metadata, separate from project data" />
      </div>
      <Arrow label="one isolated project per hostname" />
      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-xl border border-brand-400/40 bg-brand-400/5 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-display text-base font-bold text-ink">Supabase project</h3>
            <span className="chip">large projects</span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Its own isolated Supabase stack, one per project:
          </p>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {SUPABASE_PARTS.map((part) => (
              <span key={part} className="rounded-md border border-line bg-surface-850 px-2 py-1 text-[11px] font-medium text-ink">
                {part}
              </span>
            ))}
          </div>
        </div>
        <div className="rounded-xl border border-line bg-surface-850 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-display text-base font-bold text-ink">PocketBase project</h3>
            <span className="chip">small projects</span>
            <span className="chip chip-accent">in development</span>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            One small container per project, with its own volume and limits:
          </p>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {POCKETBASE_PARTS.map((part) => (
              <span key={part} className="rounded-md border border-line bg-surface-900 px-2 py-1 text-[11px] font-medium text-ink">
                {part}
              </span>
            ))}
          </div>
        </div>
      </div>
      <p className="mt-4 text-center text-xs leading-relaxed text-dim">
        The panel keeps organizations, members and backups for both engines in one place. Project data stays inside each project.
      </p>
    </div>
  )
}
