import { Link } from 'react-router-dom'
import { BrandMark } from './BrandMark'
import { LICENSE_URL, REPO_URL, WEBBOXES_URL } from '../lib/site'

const COLUMNS: { title: string; links: { label: string; to?: string; href?: string }[] }[] = [
  {
    title: 'Product',
    links: [
      { label: 'Home', to: '/' },
      { label: 'Engines', to: '/#engines' },
      { label: 'How it works', to: '/#how-it-works' },
      { label: 'See it', to: '/#see-it' },
      { label: 'Install', to: '/#install' },
    ],
  },
  {
    title: 'Guides',
    links: [
      { label: 'Overview', to: '/docs/overview' },
      { label: 'Self-hosting', to: '/docs/self-hosting' },
      { label: 'Supabase engine', to: '/docs/supabase-engine' },
      { label: 'PocketBase engine', to: '/docs/pocketbase-engine' },
    ],
  },
  {
    title: 'Project',
    links: [
      { label: 'GitHub', href: REPO_URL },
      { label: 'License (MIT)', href: LICENSE_URL },
      { label: 'Feature list', to: '/docs/parity-gap' },
      { label: 'Contributing', to: '/docs/contributing' },
      { label: 'Security', to: '/docs/security' },
    ],
  },
]

export function Footer() {
  return (
    <footer className="border-t border-line bg-surface-950">
      <div className="shell py-16">
        <div className="grid gap-12 md:grid-cols-[1.4fr_repeat(3,1fr)]">
          <div>
            <div className="flex items-center gap-2.5">
              <BrandMark />
              <span className="font-display text-[1.1rem] font-extrabold tracking-tight text-ink">
                MultiBasy
              </span>
            </div>
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-muted">
              One self-hosted platform for many isolated projects: Supabase for
              large projects and PocketBase for small ones.
            </p>
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-muted">
              MultiBasy is made by{' '}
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
          </div>

          {COLUMNS.map((col) => (
            <div key={col.title}>
              <h3 className="text-sm font-semibold text-ink">{col.title}</h3>
              <ul className="mt-4 space-y-3">
                {col.links.map((l) => (
                  <li key={l.label}>
                    {l.href ? (
                      <a
                        href={l.href}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sm text-muted transition-colors hover:text-ink"
                      >
                        {l.label}
                      </a>
                    ) : (
                      <Link
                        to={l.to!}
                        className="text-sm text-muted transition-colors hover:text-ink"
                      >
                        {l.label}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-14 border-t border-line pt-8">
          <p className="text-sm leading-relaxed text-dim">
            MultiBasy is an independent project. It is not affiliated with or
            endorsed by Supabase or PocketBase.
          </p>
          <div className="mt-4 flex flex-col items-start justify-between gap-3 text-sm text-dim sm:flex-row sm:items-center">
            <p>© {new Date().getFullYear()} MultiBasy · MIT licensed</p>
          </div>
        </div>
      </div>
    </footer>
  )
}
