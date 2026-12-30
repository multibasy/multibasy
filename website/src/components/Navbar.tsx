import { useState } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { Logo } from './Logo'
import { ThemeToggle } from './ThemeToggle'
import { REPO_URL, WEBBOXES_URL } from '../lib/site'

const LINKS = [
  { to: '/', label: 'Home', end: true },
  { to: '/#engines', label: 'Engines', end: false },
  { to: '/#how-it-works', label: 'How it works', end: false },
  { to: '/docs/introduction', label: 'Docs', end: false },
]

export function Navbar() {
  const [open, setOpen] = useState(false)

  return (
    <header className="sticky top-0 z-50 border-b border-line bg-surface-900/85 backdrop-blur-xl">
      <div className="shell flex h-16 items-center justify-between gap-3">
        <Logo />

        <nav className="hidden items-center gap-1 md:flex" aria-label="Main">
          {LINKS.map((l) => (
            <NavLink
              key={l.label}
              to={l.to}
              end={l.end}
              className={({ isActive }) =>
                `rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive && l.end ? 'text-ink' : 'text-muted hover:text-ink'
                }`
              }
            >
              {l.label}
            </NavLink>
          ))}
          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg px-3 py-2 text-sm font-medium text-muted transition-colors hover:text-ink"
          >
            GitHub
          </a>
        </nav>

        <div className="flex items-center gap-2 md:gap-3">
          <a
            href={WEBBOXES_URL}
            target="_blank"
            rel="noreferrer"
            className="hidden text-xs font-medium text-dim transition-colors hover:text-ink lg:inline-flex"
          >
            Made by WebBoxes
          </a>
          <ThemeToggle />
          <Link to="/#install" className="btn btn-primary hidden !px-4 !py-2 md:inline-flex">
            Get started
          </Link>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-line text-muted md:hidden"
            aria-label="Toggle menu"
            aria-expanded={open}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              {open ? (
                <path d="M6 6l12 12M18 6L6 18" />
              ) : (
                <path d="M4 7h16M4 12h16M4 17h16" />
              )}
            </svg>
          </button>
        </div>
      </div>

      {open && (
        <nav className="shell flex flex-col gap-1 border-t border-line py-3 md:hidden" aria-label="Mobile">
          {LINKS.map((l) => (
            <NavLink
              key={l.label}
              to={l.to}
              end={l.end}
              onClick={() => setOpen(false)}
              className={({ isActive }) =>
                `rounded-lg px-3 py-2.5 text-sm font-medium ${
                  isActive && l.end ? 'text-ink' : 'text-muted'
                }`
              }
            >
              {l.label}
            </NavLink>
          ))}
          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg px-3 py-2.5 text-sm font-medium text-muted"
          >
            GitHub
          </a>
          <a
            href={WEBBOXES_URL}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg px-3 py-2.5 text-sm font-medium text-muted"
          >
            Made by WebBoxes
          </a>
          <Link
            to="/#install"
            onClick={() => setOpen(false)}
            className="btn btn-primary mt-2"
          >
            Get started
          </Link>
        </nav>
      )}
    </header>
  )
}
