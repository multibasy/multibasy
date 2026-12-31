import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requirePanelOwner } from '@/lib/access'
import { prisma } from '@/lib/db'
import { panelMailConfigured } from '@/lib/panel-mail'
import { REGISTRATION_MODES, readRegistration, writeRegistration } from '@/lib/registration'
import { configuredOAuthProviders } from '@/lib/oauth'
import { MAX_SIGNUP_LIMIT, readSignupLimits, signupStats, writeSignupLimits } from '@/lib/signup-limits'

export const dynamic = 'force-dynamic'

/** Who may register, and the accounts waiting for an answer. Panel owner only. */
export async function GET(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const waiting = await prisma.user.findMany({
    where: { approval: { in: ['pending', 'declined'] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, email: true, name: true, approval: true, createdAt: true },
  })
  return NextResponse.json({
    ...(await readRegistration()),
    providers: configuredOAuthProviders(),
    emailSignup: panelMailConfigured(),
    waiting,
    limits: await readSignupLimits(),
    lastDay: await signupStats(),
  })
}

export async function PUT(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const body = await request.json().catch(() => ({}))
  const mode = REGISTRATION_MODES.find((m) => m === body.mode)
  const projectLimit = Number(body.projectLimit)
  if (!mode || !Number.isInteger(projectLimit) || projectLimit < 0 || projectLimit > 100) {
    return NextResponse.json({ error: 'Choose who may register and a project limit from 0 to 100.' }, { status: 400 })
  }
  // Left out, the limits stay as they are.
  const limits = body.limits === undefined ? undefined : {
    perAddress: Number(body.limits?.perAddress),
    perNetwork: Number(body.limits?.perNetwork),
    perDay: Number(body.limits?.perDay),
  }
  if (limits && Object.values(limits).some((n) => !Number.isInteger(n) || n < 0 || n > MAX_SIGNUP_LIMIT)) {
    return NextResponse.json({ error: `Choose sign-up limits from 0 to ${MAX_SIGNUP_LIMIT}.` }, { status: 400 })
  }
  await writeRegistration({ mode, projectLimit })
  if (limits) await writeSignupLimits(limits)
  await recordAudit({
    action: 'panel.registration_set',
    actorId: auth.session.user.id,
    actorEmail: auth.session.user.email,
    targetType: 'panel',
    metadata: { mode, projectLimit, ...limits },
  })
  return NextResponse.json({ ok: true })
}
