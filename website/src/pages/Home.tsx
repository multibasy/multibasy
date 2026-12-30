import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { ArchDiagram } from '../components/ArchDiagram'
import { PARITY_URL, REPO_URL, WEBBOXES_URL } from '../lib/site'

const SUPABASE_POINTS = [
  'An isolated Supabase stack per project: its own Postgres, Auth, REST API, Storage, Realtime and Studio.',
  'Own containers and database for every project, with automatic HTTPS through Traefik.',
  'Backups, restore and point-in-time recovery.',
  'Organizations, members, roles and access tokens.',
]

const POCKETBASE_POINTS = [
  'One small PocketBase container per project, with its own volume, memory and CPU cap.',
  'Starts on request, sleeps when idle and wakes on the next request.',
  'Admin page and API for each project.',
  'Backups and restore from the same panel.',
]

const WORKS_TODAY = [
  'Organizations, members, roles, custom roles and access tokens.',
  'Email and password sign-in, magic link and OTP, social and OAuth/OIDC providers in the panel, TOTP MFA, per-project SMTP.',
  'REST API, API keys, Storage buckets with image transformations, Realtime changes, broadcast and presence.',
  'Database extensions, pg_cron, database webhooks, Vault and migrations with the Supabase CLI.',
  'Backups: daily, now, download, restore and import; point-in-time recovery.',
]

const NOT_YET = [
  'Partly there: Edge Functions, logs explorer, usage reports, pause and resume, the shared pooler, resumable uploads, audit log, MCP server, key rotation and signing keys.',
  'Not there yet: passkeys, SAML SSO, an OAuth 2.1 server, third-party auth, branching, read replicas, a direct Postgres port from outside, a Management API, S3 protocol, and multiple regions.',
  'The PocketBase engine is still in development; the Supabase engine works today.',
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
  useEffect(() => {
    document.title = 'MultiBasy - One self-hosted platform for Supabase and PocketBase projects'
  }, [])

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
              <Link to="/docs/introduction" className="btn btn-secondary w-full sm:w-auto">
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
            <p className="mt-4 text-sm text-dim">
              In development: the Supabase engine works today; the PocketBase engine is being built.
            </p>
          </div>

          <div className="mx-auto mt-12 max-w-5xl sm:mt-16">
            <div className="screenshot-frame">
              <div className="flex items-center gap-2 border-b border-line bg-surface-800 px-4 py-3">
                <span className="h-3 w-3 rounded-full bg-brand-red/80" aria-hidden="true" />
                <span className="h-3 w-3 rounded-full bg-brand-amber/80" aria-hidden="true" />
                <span className="h-3 w-3 rounded-full bg-brand-green/80" aria-hidden="true" />
                <span className="ml-3 text-xs font-medium text-dim">MultiBasy panel · create a project</span>
              </div>
              <img
                src="/screenshots/panel-create.png"
                alt="MultiBasy panel showing the Create a new project dialog with Supabase and PocketBase choices"
                width={1360}
                height={900}
                className="block h-auto w-full"
              />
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
                <span className="chip chip-accent">In development</span>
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

      <section id="install" className="border-y border-line bg-surface-950/60">
        <div className="shell scroll-mt-20 py-20">
          <div className="mx-auto grid max-w-5xl gap-8 lg:grid-cols-[1fr_1.1fr] lg:items-center">
            <div>
              <h2 className="font-display text-3xl font-extrabold tracking-tight text-ink sm:text-4xl">
                Install
              </h2>
              <p className="mt-4 text-base leading-relaxed text-muted">
                Clone the repository and run the launcher on a machine with Docker. It starts a Postgres for the panel and the panel itself, then prints the URL.
              </p>
              <div className="mt-6 flex flex-col gap-3 sm:flex-row">
                <Link to="/docs/installation" className="btn btn-secondary">
                  Installation guide
                </Link>
                <a href={REPO_URL} target="_blank" rel="noreferrer" className="btn btn-secondary">
                  Source on GitHub
                </a>
              </div>
            </div>

            <div className="overflow-hidden rounded-2xl border border-line bg-[var(--code-bg)] text-left shadow-lg">
              <div className="flex items-center justify-between border-b border-line px-4 py-3">
                <span className="text-xs font-medium text-dim">terminal</span>
                <span className="text-[11px] text-dim">Docker required</span>
              </div>
              <pre className="overflow-x-auto p-5 font-mono text-[13px] leading-relaxed text-[var(--code-ink)]">
                <span className="text-brand-400">$</span> git clone https://github.com/multibasy/multibasy.git
                {'\n'}
                <span className="text-brand-400">$</span> cd multibasy
                {'\n'}
                <span className="text-brand-400">$</span> ./scripts/smt up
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
              An honest snapshot from the project's parity list, tested on a self-hosted deployment.
            </p>
          </div>

          <div className="mx-auto mt-12 grid max-w-5xl gap-5 md:grid-cols-2">
            <div className="card p-6 sm:p-7">
              <h3 className="flex items-center gap-2 font-display text-lg font-bold text-ink">
                <span className="h-2.5 w-2.5 rounded-full bg-brand-green" aria-hidden="true" />
                Works today (Supabase engine)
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
              <a
                href={PARITY_URL}
                target="_blank"
                rel="noreferrer"
                className="mt-5 inline-flex text-sm font-medium text-brand-400 underline underline-offset-4 hover:text-brand-300"
              >
                Full feature and gap list on GitHub
              </a>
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
              Open source, MIT licensed, made by WebBoxes
            </h2>
            <p className="mx-auto mt-4 max-w-2xl text-base leading-relaxed text-muted">
              Reuse it, self-host it, read the code and tell us what is missing. MultiBasy is made by{' '}
              <a
                href={WEBBOXES_URL}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-brand-400 underline underline-offset-4 hover:text-brand-300"
              >
                WebBoxes
              </a>
              .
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
    </>
  )
}
