import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { readRegistration } from '@/lib/registration'
import { emailSignupOffered } from '@/lib/signup'

/**
 * GET /api/auth/registration-status
 * Returns whether new user registration is allowed.
 * Registration is only allowed when there are no users in the system.
 */
export async function GET() {
    try {
        const userCount = await prisma.user.count()

        const open = userCount > 0 && (await readRegistration()).mode !== 'invited'

        return NextResponse.json({
            registrationOpen: userCount === 0,
            // Strangers may register: with a provider, and by address when mail can be sent.
            openRegistration: open,
            emailSignup: userCount > 0 && (await emailSignupOffered()),
            message: userCount === 0
                ? 'Welcome! Create your admin account to get started.'
                : 'Open the invitation link you were sent, or ask an organization admin for one.',
        })
    } catch (error) {
        console.error('Registration status check error:', error)
        return NextResponse.json(
            { error: 'Failed to check registration status' },
            { status: 500 }
        )
    }
}
