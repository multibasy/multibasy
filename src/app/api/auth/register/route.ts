import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { callerAddress } from '@/lib/access-tokens'
import { hashPassword } from '@/lib/auth'
import { findByToken, isRedeemable, normalizeEmail } from '@/lib/invitations'
import { MIN_PASSWORD_LENGTH } from '@/lib/password-reset'
import { accountStart } from '@/lib/registration'
import { emailSignupOffered, startEmailSignup } from '@/lib/signup'
import { signupRefusal } from '@/lib/signup-wait'

/**
 * Registration.
 *
 * The very first account bootstraps the panel and becomes its owner.
 * After that, registration is **invite-only**: the token of a pending, unexpired
 * invitation, together with the address it was sent to, is the ticket in. Knowing
 * an invited address is not enough.
 */
export async function POST(request: NextRequest) {
  try {
    const { email, password, name, invite } = await request.json()

    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 })
    }

    const normalizedEmail = normalizeEmail(String(email))
    const userCount = await prisma.user.count()

    if (userCount > 0) {
      const invitation = typeof invite === 'string' ? await findByToken(invite) : null
      // One answer for every failure, so it says nothing about who has been invited.
      if (!invitation || !isRedeemable(invitation) || normalizeEmail(invitation.email) !== normalizedEmail) {
        if (!invite && (await emailSignupOffered())) {
          if (String(password).length < MIN_PASSWORD_LENGTH) {
            return NextResponse.json({ error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` }, { status: 400 })
          }
          const origin = (process.env.AUTH_URL || request.nextUrl.origin).replace(/\/+$/, '')
          const sent = await startEmailSignup({ email: normalizedEmail, password: String(password), name: name || null, origin, address: callerAddress(request) })
          if (typeof sent === 'object') {
            const seconds = Math.max(1, Math.ceil((sent.retryAt.getTime() - Date.now()) / 1000))
            return NextResponse.json({ error: signupRefusal(seconds / 60) }, { status: 429, headers: { 'retry-after': String(seconds) } })
          }
          return sent === 'busy'
            ? NextResponse.json({ error: 'Too many registrations just now. Try again later.' }, { status: 429 })
            : NextResponse.json({ confirm: true }, { status: 202 })
        }
        return NextResponse.json(
          {
            error: 'Registration is invite-only.',
            hint: 'Open the invitation link you were sent and use the address it was sent to.',
          },
          { status: 403 }
        )
      }
    }

    const existingUser = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    })
    // Somebody typed this address before and never proved it; the invited person takes it.
    if (existingUser?.approval === 'unconfirmed') {
      await prisma.user.delete({ where: { id: existingUser.id } })
    } else if (existingUser) {
      return NextResponse.json({ error: 'User already exists' }, { status: 400 })
    }

    const hashedPassword = await hashPassword(password)

    // Only the bootstrapping account is a global owner; everyone else joins
    // through an organization membership.
    const user = await prisma.user.create({
      data: {
        email: normalizedEmail,
        password: hashedPassword,
        name: name || null,
        role: userCount === 0 ? 'owner' : 'member',
        emailVerified: new Date(),
        ...(userCount === 0 ? {} : await accountStart(normalizedEmail)),
      },
    })

    return NextResponse.json({
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
    })
  } catch (error) {
    console.error('Register error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
