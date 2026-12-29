import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { hashPassword } from '@/lib/auth'
import { findByToken, isRedeemable, normalizeEmail } from '@/lib/invitations'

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
    if (existingUser) {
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
