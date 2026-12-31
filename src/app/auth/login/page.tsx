'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { signIn } from 'next-auth/react'
import Link from 'next/link'
import { BookOpen, Eye, EyeOff, Github } from 'lucide-react'
import { BrandLogo } from '@/components/brand'
import { GoogleButton } from '@/components/google-button'
import { ThemeToggle } from '@/components/theme-toggle'
import { DEFAULT_LANDING, requestedPath } from '@/lib/landing'
import { signupRefusal } from '@/lib/signup-wait'

/**
 * Why an OAuth sign-in was refused, in words the person can act on.
 *
 * The codes come from src/lib/oauth.ts; the server never sends free text.
 */
const OAUTH_DENY_MESSAGES: Record<string, string> = {
  no_email: 'That account did not share an email address, so it cannot be matched to a user.',
  email_unverified:
    "That account's email address is not verified by the provider, so it cannot be used to sign in.",
  invite_only:
    'This panel is invite-only. Ask an administrator to invite this email address first.',
  provider_unverified:
    'That provider does not confirm email verification, and this address is not verified here.',
}

export default function LoginPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const [loading, setLoading] = useState(false)
  const [checking, setChecking] = useState(true)
  const [providers, setProviders] = useState<string[]>([])
  const [oauthError, setOauthError] = useState('')
  const [error, setError] = useState('')
  const [firstRun, setFirstRun] = useState(false)
  const router = useRouter()

  // First run (no users yet) -> send the operator to the setup/register screen.
  useEffect(() => {
    async function checkSetupStatus() {
      try {
        const response = await fetch('/api/auth/registration-status')
        const data = await response.json()
        if (data.registrationOpen) {
          setFirstRun(true)
          router.push('/auth/register')
          return
        }
      } catch {
        // show login anyway
      } finally {
        setChecking(false)
      }
    }
    checkSetupStatus()
  }, [router])

  // A signed-in account that is still waiting has no access anywhere; show it where it stands.
  useEffect(() => {
    void fetch('/api/auth/session')
      .then((res) => res.json())
      .then((session) => {
        if (session?.user?.waiting) router.replace('/auth/waiting')
      })
      .catch(() => undefined)
  }, [router])

  // Strangers may register when the panel owner has opened registration.
  const [openRegistration, setOpenRegistration] = useState(false)
  useEffect(() => {
    void fetch('/api/auth/registration-status')
      .then((res) => res.json())
      .then((data) => setOpenRegistration(Boolean(data.openRegistration)))
      .catch(() => undefined)
  }, [])

  // Which OAuth providers this deployment actually has, and any refusal to explain.
  useEffect(() => {
    let cancelled = false

    void (async () => {
      try {
        const res = await fetch('/api/auth/providers')
        if (res.ok) {
          const data = (await res.json()) as Record<string, unknown>
          if (!cancelled) setProviders(Object.keys(data ?? {}))
        }
      } catch {
        // No providers advertised — the buttons simply do not appear.
      }
    })()

    const params = new URLSearchParams(window.location.search)
    if (params.get('error') === 'oauth_denied') {
      const code = params.get('reason') ?? ''
      const wait = Number(params.get('wait'))
      setOauthError(
        code === 'signup_limit' ? signupRefusal(wait > 0 ? wait : 24 * 60) : (OAUTH_DENY_MESSAGES[code] ?? 'That sign-in was refused.')
      )
    }

    return () => {
      cancelled = true
    }
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError('')
    try {
      const result = await signIn('credentials', { email, password, redirect: false })
      const session = result?.error ? null : await fetch('/api/auth/session').then((res) => res.json()).catch(() => null)
      if (result?.error) {
        setError('Invalid email or password')
      } else if (session?.user?.waiting) {
        router.push('/auth/waiting')
      } else {
        const params = new URLSearchParams(window.location.search)
        const next = params.get('next')
        let destination = requestedPath(next) ?? DEFAULT_LANDING
        if (requestedPath(next) === null) {
          // Which default depends on the account: an ordinary member belongs in their organizations,
          // a platform administrator in the system view. The server decides, because it re-reads the
          // role from the database — and it decides from the session that was just created. If the
          // request fails the member default is the safe answer: it is the page everyone can open.
          try {
            const res = await fetch('/api/me/landing')
            if (res.ok) {
              const body = (await res.json()) as { destination?: string }
              destination = requestedPath(body.destination) ?? DEFAULT_LANDING
            }
          } catch {
            destination = DEFAULT_LANDING
          }
        }
        // An API route (the Studio sign-in) answers with its own document, so load it for real.
        if (destination.startsWith('/api/')) {
          window.location.assign(destination)
          return
        }
        router.push(destination)
        router.refresh()
      }
    } catch {
      setError('An error occurred. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
        Loading…
      </div>
    )
  }

  // Only advertise what this deployment actually has configured, so nobody is
  // offered a button that cannot work.
  const google = providers.includes('google')
  const github = providers.includes('github')
  const hasProvider = google || github
  // A provider comes back to a server page, which picks the destination once the account is known.
  const after = () => {
    const next = requestedPath(new URLSearchParams(window.location.search).get('next'))
    return next ? `/auth/landing?next=${encodeURIComponent(next)}` : '/auth/landing'
  }

  return (
    <div className="grid min-h-screen bg-background lg:grid-cols-2">
      <div className="relative flex flex-col px-6 py-6 sm:px-14">
        <BrandLogo />
        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center">
          <h1 className="text-2xl font-semibold text-foreground">Welcome back</h1>
          <p className="mt-1 text-sm text-muted-foreground">Sign in to your account</p>

          {hasProvider && (
            <>
              <div className="mt-8 space-y-2.5">
                {google && <GoogleButton onClick={() => void signIn('google', { redirectTo: after() })} />}
                {github && (
                  <button
                    type="button"
                    onClick={() => void signIn('github', { redirectTo: after() })}
                    className="flex h-10 w-full items-center justify-center gap-2 rounded-md border border-border bg-surface text-sm text-foreground transition-colors hover:bg-accent"
                  >
                    <Github className="h-4 w-4" /> Continue with GitHub
                  </button>
                )}
              </div>

              {!openRegistration && !firstRun && (
                <p className="mt-2.5 text-center text-xs text-muted-foreground">
                  For existing and invited accounts. New here? You need an invitation first.
                </p>
              )}

              <div className="my-6 flex items-center gap-3 text-xs text-muted-foreground">
                <span className="h-px flex-1 bg-border" /> or{' '}
                <span className="h-px flex-1 bg-border" />
              </div>
            </>
          )}

          <form className={hasProvider ? 'space-y-4' : 'mt-8 space-y-4'} onSubmit={handleSubmit}>
            {oauthError ? (
              <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-sm text-amber-800 dark:text-amber-300">
                {oauthError}
              </p>
            ) : null}
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
            <div>
              <label htmlFor="email" className="text-xs font-medium text-foreground">
                Email
              </label>
              <input
                id="email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="mt-1.5 w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-brand focus:ring-2 focus:ring-brand/25"
              />
            </div>
            <div>
              <div className="flex items-center justify-between">
                <label htmlFor="password" className="text-xs font-medium text-foreground">
                  Password
                </label>
                <Link
                  href="/auth/forgot-password"
                  className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                >
                  Forgot password?
                </Link>
              </div>
              <div className="relative mt-1.5">
                <input
                  id="password"
                  type={show ? 'text' : 'password'}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-md border border-input bg-surface px-3 py-2 pr-10 text-sm text-foreground outline-none focus:border-brand focus:ring-2 focus:ring-brand/25"
                />
                <button
                  type="button"
                  onClick={() => setShow(!show)}
                  aria-label="Toggle password visibility"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-md bg-brand py-2.5 text-sm font-medium text-brand-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {loading ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <p className="mt-6 text-center text-sm text-muted-foreground">
            {firstRun ? (
              <Link href="/auth/register" className="text-foreground underline underline-offset-4">
                Create the first admin
              </Link>
            ) : openRegistration ? (
              <Link href="/auth/register" className="text-foreground underline underline-offset-4">
                Create an account
              </Link>
            ) : (
              'Need an account? Ask an organization admin for an invitation.'
            )}
          </p>
        </div>

        <p className="mx-auto max-w-sm text-center text-xs leading-relaxed text-muted-foreground">
          Each project runs its own isolated stack. An independent project, not affiliated with Supabase or PocketBase.
        </p>
      </div>

      <div className="relative hidden border-l border-border bg-surface lg:flex lg:items-center lg:justify-center">
        <div className="grid-bg absolute inset-0 opacity-40" />
        <div className="absolute right-6 top-6 flex items-center gap-2">
          <ThemeToggle />
          <Link
            href="/docs"
            className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground"
          >
            <BookOpen className="h-3.5 w-3.5" /> Documentation
          </Link>
        </div>
        <p className="relative max-w-sm px-8 text-2xl font-medium leading-snug text-foreground">
          Every project gets its own database, sign-in and file storage, all managed from one panel.
        </p>
      </div>
    </div>
  )
}
