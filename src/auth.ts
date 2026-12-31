import NextAuth, { type NextAuthConfig } from 'next-auth'
import Credentials from 'next-auth/providers/credentials'
import Google from 'next-auth/providers/google'
import GitHub from 'next-auth/providers/github'
import { PrismaAdapter } from '@auth/prisma-adapter'
import bcrypt from 'bcryptjs'
import { prisma } from '@/lib/db'
import { evaluateOAuthSignIn, isOAuthProviderConfigured } from '@/lib/oauth'
import { revokeByPanelSession } from '@/lib/studio-session'
import {
  accountStart,
  giveOwnOrganization,
  hasPendingInvitation,
  hasTrustedInvitation,
  readRegistration,
  takeOverUnproven,
  tellOwnerAboutWaiting,
} from '@/lib/registration'
import type { Adapter, AdapterAccount, AdapterUser } from 'next-auth/adapters'
import { SESSION_COOKIE_NAME } from '@/lib/session-cookie'
import { normalizeEmail } from '@/lib/invitations'
import { callerAddress } from '@/lib/access-tokens'
import { reserveSignup } from '@/lib/signup-limits'

/**
 * Auth.js (next-auth v5) — see docs/adr/0001-authjs.md
 *
 * Notes:
 * - Session strategy is **JWT** (signed cookie), which is the only strategy
 *   Auth.js supports together with the Credentials provider.
 * - The session cookie is named `session` (the name the legacy system used) so
 *   the existing middleware, API routes and the Studio gateway keep working
 *   unchanged while the auth engine underneath is replaced.
 * - `trustHost` is required behind Coolify's reverse proxy.
 */
const secret =
  process.env.AUTH_SECRET ||
  process.env.NEXTAUTH_SECRET ||
  process.env.SERVICE_PASSWORD_NEXTAUTHSECRET

// Only advertise GitHub when it is actually configured.
const providers: NextAuthConfig['providers'] = [
  Credentials({
    name: 'Email and password',
    credentials: {
      email: { label: 'Email', type: 'email' },
      password: { label: 'Password', type: 'password' },
    },
    async authorize(credentials) {
      const email = normalizeEmail(String(credentials?.email ?? ''))
      const password = String(credentials?.password ?? '')
      if (!email || !password) return null

      const user = await prisma.user.findUnique({ where: { email } })
      if (!user || !user.password) return null
      // An address somebody only typed gives nothing until the mailed link is opened.
      if (user.disabled || user.approval === 'unconfirmed') return null

      const ok = await bcrypt.compare(password, user.password)
      if (!ok) return null

      return {
        id: user.id,
        email: user.email,
        name: user.name,
        image: user.image,
        role: user.role,
      }
    },
  }),
]

// OAuth providers are only advertised when their credentials are actually
// present, so an unconfigured panel shows no dead buttons.
if (isOAuthProviderConfigured('google')) {
  providers.push(
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
      // Only for test runs against a stand-in; unset means Google.
      ...(process.env.AUTH_GOOGLE_ISSUER ? { issuer: process.env.AUTH_GOOGLE_ISSUER } : {}),
      // One address is one account, however the provider capitalises it.
      profile(profile) {
        return {
          id: profile.sub,
          name: profile.name,
          email: normalizeEmail(profile.email),
          image: profile.picture,
        }
      },
      // Linking an OAuth identity to an existing account by matching email is
      // only enabled because the signIn callback below refuses any address the
      // provider has not verified (and, for providers that report nothing, any
      // address we have not already verified ourselves). Without that gate this
      // flag is an account-takeover vector.
      allowDangerousEmailAccountLinking: true,
    }),
  )
}

if (isOAuthProviderConfigured('github')) {
  providers.push(
    GitHub({
      clientId: process.env.AUTH_GITHUB_ID,
      clientSecret: process.env.AUTH_GITHUB_SECRET,
      allowDangerousEmailAccountLinking: true,
    }),
  )
}

/**
 * A provider sign-in that would make a new account takes a place in the same limit as a sign-up
 * with a password. The first account and invited people are not counted.
 */
async function oauthSignupRefusal(email: string): Promise<string | false | null> {
  if ((await prisma.user.count()) === 0 || (await hasTrustedInvitation(email))) return null
  const { headers } = await import('next/headers')
  const place = await reserveSignup(callerAddress({ headers: await headers() }))
  if (place.ok) return null
  const wait = Math.max(1, Math.ceil((place.retryAt.getTime() - Date.now()) / 60_000))
  return oauthDeniedRedirect('signup_limit', { wait: String(wait) })
}

/**
 * The Prisma adapter, with a new account starting as the registration setting says. Set at
 * creation, so there is no moment in which a stranger's account is approved by default.
 */
export function registrationAdapter(base: Adapter): Adapter {
  const duplicate = (error: unknown) => (error as { code?: string }).code === 'P2002'
  return {
    ...base,
    async createUser(data: AdapterUser) {
      const email = normalizeEmail(data.email)
      try {
        return await base.createUser!({ ...data, email, ...(await accountStart(email)) } as AdapterUser)
      } catch (error) {
        // The same person, twice at once: the other request made the account.
        const existing = duplicate(error) ? await base.getUserByEmail!(email) : null
        if (!existing) throw error
        return existing
      }
    },
    getUserByEmail: (email: string) => base.getUserByEmail!(normalizeEmail(email)),
    async linkAccount(account: AdapterAccount) {
      try {
        await base.linkAccount!(account)
      } catch (error) {
        if (!duplicate(error)) throw error
      }
    },
  }
}

/**
 * Where to send someone the gate refused.
 *
 * Auth.js only lets the callback answer with a URL or a plain false, so the
 * refusal code travels in the query string and the login screen maps it to a
 * sentence. Absolute when we know our own origin, otherwise Auth.js falls back
 * to its generic AccessDenied page.
 */
function oauthDeniedRedirect(code: string, extra: Record<string, string> = {}): string | false {
  const base = (process.env.AUTH_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
  if (!base) return false
  return `${base}/auth/login?${new URLSearchParams({ error: 'oauth_denied', reason: code, ...extra })}`
}

export const authConfig: NextAuthConfig = {
  adapter: registrationAdapter(PrismaAdapter(prisma)),
  secret,
  trustHost: true,
  session: { strategy: 'jwt', maxAge: 24 * 60 * 60 },
  pages: { signIn: '/auth/login' },
  providers,
  cookies: {
    sessionToken: {
      name: SESSION_COOKIE_NAME,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        // Secure is decided per-request via the proxy header; Auth.js only sets
        // the cookie over HTTPS so a plain `http://ip:3000` dev access still works.
        secure: process.env.NODE_ENV === 'production',
        // No `domain`: the panel session stays on the panel host. Studio hosts have their own
        // sign-in, see src/lib/studio-session.ts.
      },
    },
  },
  events: {
    async createUser({ user }) {
      const made = user.id ? await prisma.user.findUnique({ where: { id: user.id }, select: { approval: true } }) : null
      if (made?.approval === 'pending') void tellOwnerAboutWaiting()
    },
    async linkAccount({ user, account }) {
      // The gate let Google in only with a verified address.
      if (account.provider !== 'google' || !user.id) return
      const found = await prisma.user.update({
        where: { id: user.id },
        data: { emailVerified: new Date() },
      })
      if (found.approval === 'approved' && found.projectLimit !== null) await giveOwnOrganization(found)
    },
    signOut(message) {
      const sid = 'token' in message ? message.token?.sid : undefined
      if (typeof sid === 'string') revokeByPanelSession(sid)
    },
  },
  callbacks: {
    /**
     * The invite-only boundary, applied to OAuth.
     *
     * Email/password registration enforces it in its own route, but an OAuth
     * provider does not: with a bare provider configured, the adapter would
     * create an account for any stranger who completes the provider's flow. This
     * is what keeps "sign in with Google" from turning the panel public, and
     * what makes email-matching account linking safe.
     */
    async signIn({ user, account, profile }) {
      const provider = account?.provider ?? ''

      // Credentials sign-ins were already authorised inside their provider.
      if (provider === 'credentials') return true

      const raw = (profile ?? {}) as Record<string, unknown>
      const email = (typeof raw.email === 'string' ? raw.email : user?.email) ?? null

      // Google reports `email_verified`; GitHub does not report it at all, and
      // "not reported" must not be read as "verified".
      const emailVerified =
        typeof raw.email_verified === 'boolean' ? raw.email_verified : null

      const normalized = email ? normalizeEmail(email) : ''

      // After the first link the provider's identity is what counts: a changed address at the
      // provider neither opens another account nor locks this one out.
      const linked = account?.providerAccountId
        ? await prisma.account.findUnique({
            where: { provider_providerAccountId: { provider, providerAccountId: account.providerAccountId } },
            select: { userId: true },
          })
        : null

      const found = linked
        ? await prisma.user.findUnique({ where: { id: linked.userId }, select: { id: true, emailVerified: true, approval: true } })
        : normalized
          ? await prisma.user.findUnique({ where: { email: normalized }, select: { id: true, emailVerified: true, approval: true } })
          : null
      // Somebody typed this address and never proved it: that is not an account of this person.
      const unproven = found?.approval === 'unconfirmed'

      const verdict = evaluateOAuthSignIn({
        provider,
        email,
        emailVerified,
        existingUser: Boolean(found) && !unproven,
        knownAddressVerified: !unproven && Boolean(found?.emailVerified),
        pendingInvitation: normalized.length > 0 && (await hasPendingInvitation(normalized)),
        registration: (await readRegistration()).mode,
      })

      if (verdict.allow && !found) {
        const refused = await oauthSignupRefusal(normalized)
        if (refused !== null) return refused
      }

      if (verdict.allow && unproven) {
        if (emailVerified !== true) return oauthDeniedRedirect('provider_unverified')
        await takeOverUnproven(found.id, false)
      }

      if (verdict.allow) {
        console.log(`[auth] oauth allowed: ${provider} ${normalized} (${verdict.reason})`)
        return true
      }

      console.warn(`[auth] oauth refused: ${provider} ${normalized || '(no email)'} — ${verdict.code}`)
      return oauthDeniedRedirect(verdict.code)
    },
    async jwt({ token, user }) {
      if (user) {
        token.id = (user as { id?: string }).id
        token.role = (user as { role?: string }).role ?? 'member'
      }
      token.sid ??= crypto.randomUUID()
      // Re-check the DB so a disabled account loses access on the next refresh, and a renamed
      // account shows its new name on the next page load instead of at the next sign-in.
      if (token.sub) {
        const dbUser = await prisma.user.findUnique({
          where: { id: token.sub },
          select: { role: true, disabled: true, name: true, email: true, approval: true, emailVerified: true },
        })
        if (!dbUser || dbUser.disabled || dbUser.approval === 'unconfirmed') return null
        // Invited while waiting: the invitation is the approval. A declined account stays declined.
        if (dbUser.approval === 'pending' && dbUser.emailVerified && (await hasTrustedInvitation(dbUser.email))) {
          await prisma.user.update({ where: { id: token.sub }, data: { approval: 'approved' } })
          dbUser.approval = 'approved'
        }
        token.approval = dbUser.approval
        token.role = dbUser.role
        token.name = dbUser.name
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        // Every page, route and Studio asks for the id, so a waiting account is nobody to all of them.
        const waiting = typeof token.approval === 'string' && token.approval !== 'approved'
        session.user.id = waiting ? '' : ((token.id as string) ?? token.sub ?? '')
        session.user.waiting = waiting ? (token.approval as string) : undefined
        session.user.role = (token.role as string) ?? 'member'
        session.user.sessionId = token.sid as string | undefined
      }
      return session
    },
  },
}

export const { handlers, auth, signIn, signOut } = NextAuth(authConfig)
