import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArchDiagram } from '../components/ArchDiagram'
import { REPO_URL, WEBBOXES_URL } from '../lib/site'

const SUPABASE_POINTS = [
  'An isolated Supabase stack per project: its own Postgres, Auth, REST API, Storage, Realtime and Studio.',
  'Own containers, database and address for every project.',
  'Backups, restore and point-in-time recovery.',
  'Organizations, members, roles and access tokens.',
]

const POCKETBASE_POINTS = [
  'One small PocketBase container per project, with its own volume, memory and CPU limit.',
  'Create it, open the admin page, back it up, restore it and pause it from the panel: walked on our own panel.',
  'Sleeps when idle and wakes on the next request.',
  'Backups and restore; a copy is taken every day.',
]

const WORKS_TODAY = [
  'Both engines: create a project, open its admin, take and restore backups, pause and resume; daily backups.',
  'Panel: organizations, members, roles, custom roles and access tokens; sign in with Google (real Google keys: being tested) and a choice of who may register.',
  'Supabase engine: email and password, magic links and OTP, OAuth/OIDC providers, TOTP MFA, per-project SMTP.',
  'Supabase engine: REST API, API keys, Storage buckets with image transformations, Realtime changes, broadcast and presence.',
  'Supabase engine: database extensions, pg_cron, database webhooks, Vault, migrations with the Supabase CLI, backups and point-in-time recovery.',
]

const NOT_YET = [
  'Partly there: Edge Functions, logs explorer, usage reports, pause and resume, the shared pooler, resumable uploads, audit log, MCP server, key rotation and signing keys.',
  'Not there yet: passkeys, SAML SSO, an OAuth 2.1 server, third-party auth, branching, read replicas, a direct Postgres port from outside, a Management API, S3 protocol, and multiple regions.',
  'PocketBase is new: a custom domain is not proven yet. One PocketBase version (0.44.0) is offered, with no upgrade button in the panel.',
]

const INSTALL_FACTS: { label: string; value: string }[] = [
  { label: 'Needs', value: 'Linux, Docker (installed by the script if missing), ports 80 and 443 free.' },
  { label: 'Tested on', value: 'Ubuntu 24.04, 4 CPUs, 4 GB RAM.' },
  { label: 'Install time', value: 'About 4 minutes, plus under a minute if Docker is missing.' },
  { label: 'Memory', value: '1.5 GB with one project of each kind.' },
  { label: 'Disk', value: '14 GB including the system, with one project of each kind.' },
]


type Shot = { src: string; title: string; sentence: string; alt: string; width: number; height: number }

const SHOTS: Shot[] = [
  {
    src: '/screenshots/supabase-project.png',
    title: 'Supabase project page',
    sentence: 'The Supabase project page: API address, keys and a link to Studio.',
    alt: 'The page of the Supabase project demo app: status active, its API address, hidden keys and a link to Studio',
    width: 1360,
    height: 900,
  },
  {
    src: '/screenshots/supabase-studio.png',
    title: 'Supabase Studio',
    sentence: 'Supabase Studio table editor, served for each Supabase project.',
    alt: "Supabase Studio's table editor of a Supabase project, showing a products table with four sample rows",
    width: 1360,
    height: 900,
  },
  {
    src: '/screenshots/pocketbase-admin.png',
    title: 'PocketBase admin',
    sentence: "PocketBase's own admin page, opened from the project page.",
    alt: "PocketBase's own admin page showing a products collection with four sample records",
    width: 1280,
    height: 800,
  },
  {
    src: '/screenshots/pocketbase-backups.png',
    title: 'Backups',
    sentence: 'Backups of a project, with Download, Restore and Delete.',
    alt: 'The Backups page of the project with one backup listed and buttons to download, restore and delete it',
    width: 1280,
    height: 800,
  },
]

function Check() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="mt-0.5 shrink-0">
      <circle cx="12" cy="12" r="10" fill="url(#mb-check-grad)" opacity="0.18" />
      <path d="M7.5 12.5l3 3 6-7" stroke="var(--brand-400)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <defs>
        <linearGradient id="mb-check-grad" x1="2" y1="2" x2="22" y2="22">
          <stop stopColor="#3B7BFF" />
          <stop offset="1" stopColor="#22C7C9" />
        </linearGradient>
      </defs>
    </svg>
  )
}

export function Home() {
  const [shot, setShot] = useState<Shot | null>(null)

  useEffect(() => {
    document.title = 'MultiBasy - One self-hosted platform for Supabase and PocketBase projects'
  }, [])

  useEffect(() => {
    if (!shot) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShot(null)
    }
    document.addEventListener('keydown', onKey)
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previous
    }
  }, [shot])

  return (
    <>
      <section className="relative overflow-hidden">
        <div className="hero-glow pointer-events-none absolute inset-0 -z-10" aria-hidden="true" />
        <div className="shell pt-16 pb-16 sm:pt-24 sm:pb-20">
          <div className="mx-auto max-w-3xl text-center">
            <div className="flex flex-wrap items-center justify-center gap-2">
              <span className="chip">Open source · MIT</span>
              <span className="chip chip-accent">In development</span>
              <a
                href={WEBBOXES_URL}
                target="_blank"
                rel="noreferrer"
                className="chip transition-colors hover:text-ink"
              >
                Made by WebBoxes ↗
              </a>
            </div>

            <h1 className="mt-6 font-display text-4xl font-extrabold leading-[1.06] tracking-tight text-ink sm:text-6xl">
              One server.
              <br />
              <span className="brand-text">Two database engines.</span>
            </h1>
            <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-muted sm:text-lg">
              MultiBasy is a self-hosted platform that runs many isolated projects on one server: Supabase for large projects and PocketBase for small ones.
            </p>

            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Link to="/#install" className="btn btn-primary w-full sm:w-auto">
                Get started
              </Link>
              <Link to="/docs/overview" className="btn btn-secondary w-full sm:w-auto">
                Read the docs
              </Link>
              <a
                href={REPO_URL}
                target="_blank"
                rel="noreferrer"
                className="btn btn-secondary w-full sm:w-auto"
              >
                GitHub
              </a>
            </div>
            <p className="mx-auto mt-4 max-w-2xl text-sm leading-relaxed text-dim">
              In development: the Supabase engine works today; PocketBase is new. Not proven yet: a custom domain; one PocketBase version is offered.
            </p>
          </div>

          <div className="mx-auto mt-12 w-full max-w-[600px] sm:mt-16">
            <div className="screenshot-frame">
              <div className="flex items-center gap-2 border-b border-line bg-surface-800 px-4 py-3">
                <span className="h-3 w-3 rounded-full bg-brand-red/80" aria-hidden="true" />
                <span className="h-3 w-3 rounded-full bg-brand-amber/80" aria-hidden="true" />
                <span className="h-3 w-3 rounded-full bg-brand-green/80" aria-hidden="true" />
                <span className="theme-dark-only ml-3 text-xs font-medium text-dim">MultiBasy panel · create a project</span>
                <span className="theme-light-only ml-3 text-xs font-medium text-dim">Supabase Studio · table editor</span>
              </div>
              <div className="hero-shot-dark">
                <img
                  src="/screenshots/hero-create.png"
                  alt="The New project dialog with two kinds of project, Supabase and PocketBase, PocketBase selected and the name demo shop typed"
                  width={1200}
                  height={800}
                />
              </div>
              <div className="hero-shot-light">
                <picture>
                  <source media="(max-width: 639px)" srcSet="/screenshots/studio-phone.png" />
                  <img
                    src="/screenshots/supabase-studio.png"
                    alt="Supabase Studio's table editor of a Supabase project, showing a products table with four sample rows"
                    width={1360}
                    height={900}
                  />
                </picture>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="engines" className="border-y border-line bg-surface-950/60">
        <div className="shell scroll-mt-20 py-20">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="font-display text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
              Two engines, one panel
            </h2>
            <p className="mt-4 text-base leading-relaxed text-muted sm:text-lg">
              Pick the engine when you create a project. Both live in the same organization, under the same members, roles and backups.
            </p>
          </div>

          <div className="mt-12 grid gap-5 md:grid-cols-2">
            <div className="card card-hover p-6 sm:p-7">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full border border-brand-400/40 bg-brand-400/10 px-2.5 py-1 text-xs font-semibold text-brand-400">
                  Large projects
                </span>
                <span className="rounded-full border border-line bg-surface-850 px-2.5 py-1 text-xs font-medium text-muted">
                  Works today
                </span>
              </div>
              <h3 className="mt-4 font-display text-2xl font-bold text-ink">Supabase</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                A full Supabase stack for each project that needs a database, auth, APIs, storage and realtime.
              </p>
              <ul className="mt-5 space-y-3">
                {SUPABASE_POINTS.map((point) => (
                  <li key={point} className="flex gap-2.5 text-sm leading-relaxed text-muted">
                    <Check />
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="card card-hover p-6 sm:p-7">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full border border-brand-cyan/40 bg-brand-cyan/10 px-2.5 py-1 text-xs font-semibold text-ink">
                  Small projects
                </span>
                <span className="chip chip-accent">New</span>
              </div>
              <h3 className="mt-4 font-display text-2xl font-bold text-ink">PocketBase</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted">
                A small, fast backend for projects that need less: one container, ready in seconds, asleep when idle.
              </p>
              <ul className="mt-5 space-y-3">
                {POCKETBASE_POINTS.map((point) => (
                  <li key={point} className="flex gap-2.5 text-sm leading-relaxed text-muted">
                    <Check />
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-5 rounded-lg border border-line bg-surface-850 px-4 py-3 text-xs leading-relaxed text-muted">
                Not proven yet: a custom domain. One PocketBase version is offered (0.44.0), with no upgrade button in the panel.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section id="how-it-works">
        <div className="shell scroll-mt-20 py-20">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="font-display text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
              How it works
            </h2>
            <p className="mt-4 text-base leading-relaxed text-muted sm:text-lg">
              One panel and one control database in front, one isolated project behind each hostname.
            </p>
          </div>
          <div className="mt-10 sm:mt-12">
            <ArchDiagram />
          </div>
        </div>
      </section>


      <section id="see-it" className="border-y border-line bg-surface-950/60">
        <div className="shell scroll-mt-20 py-20">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="font-display text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
              See it
            </h2>
            <p className="mt-4 text-base leading-relaxed text-muted sm:text-lg">
              Real screens from a local panel with sample data. Select a picture to enlarge it.
            </p>
          </div>
          <div className="mt-10 grid gap-5 sm:mt-12 sm:grid-cols-2">
            {SHOTS.map((item) => (
              <figure key={item.src} className="card overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShot(item)}
                  className="block w-full cursor-zoom-in text-left"
                  aria-label={`Enlarge picture: ${item.title}`}
                >
                  <img
                    src={item.src}
                    alt={item.alt}
                    width={item.width}
                    height={item.height}
                    className="block h-auto w-full"
                  />
                </button>
                <figcaption className="border-t border-line p-4 sm:p-5">
                  <div className="font-display text-base font-bold text-ink">{item.title}</div>
                  <p className="mt-1 text-sm leading-relaxed text-muted">{item.sentence}</p>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      </section>

      <section id="install" className="border-y border-line bg-surface-950/60">
        <div className="shell scroll-mt-20 py-20">
          <div className="mx-auto grid max-w-5xl gap-8 lg:grid-cols-[1fr_1.1fr] lg:items-start">
            <div>
              <h2 className="font-display text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
                Install
              </h2>
              <p className="mt-4 text-base leading-relaxed text-muted">
                On a fresh Linux server with ports 80 and 443 free, run the installer. It installs Docker if it is missing, builds the panel from your clone, generates its secrets and prints the address. Open it and register: the first account is the administrator.
              </p>
              <dl className="mt-6 grid gap-3 sm:grid-cols-2">
                {INSTALL_FACTS.map((fact) => (
                  <div key={fact.label} className="rounded-xl border border-line bg-surface-850 px-4 py-3">
                    <dt className="text-xs font-semibold uppercase tracking-wider text-dim">{fact.label}</dt>
                    <dd className="mt-1 text-sm leading-relaxed text-ink">{fact.value}</dd>
                  </div>
                ))}
              </dl>
              <div className="mt-6 flex flex-col gap-3 sm:flex-row">
                <Link to="/docs/self-hosting" className="btn btn-secondary">
                  Self-hosting guide
                </Link>
                <a href={REPO_URL} target="_blank" rel="noreferrer" className="btn btn-secondary">
                  Source on GitHub
                </a>
              </div>
            </div>

            <div className="overflow-hidden rounded-2xl border border-line bg-[var(--code-bg)] text-left shadow-lg">
              <div className="flex items-center justify-between border-b border-line px-4 py-3">
                <span className="text-xs font-medium text-dim">terminal</span>
                <span className="text-[11px] text-dim">Ubuntu 24.04 · 4 CPUs · 4 GB RAM tested</span>
              </div>
              <pre className="overflow-x-auto p-5 font-mono text-[13px] leading-relaxed text-[var(--code-ink)]">
                <span className="text-brand-400">$</span> git clone https://github.com/multibasy/multibasy.git
                {'\n'}
                <span className="text-brand-400">$</span> sudo multibasy/install.sh
              </pre>
            </div>
          </div>
        </div>
      </section>

      <section id="status">
        <div className="shell scroll-mt-20 py-20">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="font-display text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
              What works today, and what does not yet
            </h2>
            <p className="mt-4 text-base leading-relaxed text-muted sm:text-lg">
              From the project's feature list.
            </p>
          </div>

          <div className="mx-auto mt-12 grid max-w-5xl gap-5 md:grid-cols-2">
            <div className="card p-6 sm:p-7">
              <h3 className="flex items-center gap-2 font-display text-lg font-bold text-ink">
                <span className="h-2.5 w-2.5 rounded-full bg-brand-green" aria-hidden="true" />
                Works today
              </h3>
              <ul className="mt-4 space-y-3">
                {WORKS_TODAY.map((item) => (
                  <li key={item} className="flex gap-2.5 text-sm leading-relaxed text-muted">
                    <Check />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="card p-6 sm:p-7">
              <h3 className="flex items-center gap-2 font-display text-lg font-bold text-ink">
                <span className="h-2.5 w-2.5 rounded-full bg-brand-amber" aria-hidden="true" />
                Partly there or not yet
              </h3>
              <ul className="mt-4 space-y-3">
                {NOT_YET.map((item) => (
                  <li key={item} className="flex gap-2.5 text-sm leading-relaxed text-muted">
                    <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-brand-amber" aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
              <Link
                to="/docs/parity-gap"
                className="mt-5 inline-flex text-sm font-medium text-brand-400 underline underline-offset-4 hover:text-brand-300"
              >
                Full feature and gap list
              </Link>
            </div>
          </div>
        </div>
      </section>

      <section className="shell pb-20">
        <div className="card relative overflow-hidden p-8 text-center sm:p-12">
          <div className="hero-glow pointer-events-none absolute inset-0 opacity-70" aria-hidden="true" />
          <div className="relative">
            <div className="mx-auto mb-5 flex h-1.5 w-24 rounded-full brand-stripe" aria-hidden="true" />
            <h2 className="font-display text-2xl font-extrabold tracking-tight text-ink sm:text-3xl">
              Open source, MIT licensed. Made by WebBoxes.
            </h2>
            <p className="mx-auto mt-4 max-w-2xl text-base leading-relaxed text-muted">
              Reuse it, self-host it, read the code and tell us what is missing.
            </p>
            <div className="mt-7 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <a href={REPO_URL} target="_blank" rel="noreferrer" className="btn btn-primary w-full sm:w-auto">
                View on GitHub
              </a>
              <a href={WEBBOXES_URL} target="_blank" rel="noreferrer" className="btn btn-secondary w-full sm:w-auto">
                Visit WebBoxes
              </a>
            </div>
            <p className="mx-auto mt-6 max-w-xl text-xs leading-relaxed text-dim">
              MultiBasy is an independent project. It is not affiliated with or endorsed by Supabase or PocketBase.
            </p>
          </div>
        </div>
      </section>

      {shot && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`${shot.title} enlarged`}
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-3 sm:p-8"
          onClick={() => setShot(null)}
        >
          <div className="relative max-h-full max-w-full" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              autoFocus
              onClick={() => setShot(null)}
              aria-label="Close enlarged picture"
              className="absolute right-3 top-3 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-black/70 text-xl text-white hover:bg-black"
            >
              ×
            </button>
            <img
              src={shot.src}
              alt={shot.alt}
              className="max-h-[86vh] w-auto max-w-[94vw] rounded-xl border border-white/15 object-contain"
            />
            <p className="mx-auto mt-3 max-w-2xl text-center text-sm leading-relaxed text-white/90">
              {shot.title}: {shot.sentence}
            </p>
          </div>
        </div>
      )}
    </>
  )
}
