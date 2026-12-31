import { NextRequest, NextResponse } from 'next/server'

import { recordAudit, requirePanelOwner } from '@/lib/access'
import { prisma } from '@/lib/db'
import { panelMailConfigured } from '@/lib/panel-mail'
import { REGISTRATION_MODES, readRegistration, writeRegistration } from '@/lib/registration'
import { configuredOAuthProviders } from '@/lib/oauth'
import { readAccountLimits, writeAccountLimits } from '@/lib/account-capacity'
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
    account: await readAccountLimits(),
    lastDay: await signupStats(),
  })
}

export async function PUT(request: NextRequest) {
  const auth = await requirePanelOwner(request)
  if (auth.response) return auth.response
  const body = await request.json().catch(() => ({}))
  const mode = REGISTRATION_MODES.find((m) => m === body.mode)
  const projectLimit = body.projectLimit === undefined ? (await readRegistration()).projectLimit : Number(body.projectLimit)
  if (!mode || !Number.isInteger(projectLimit) || projectLimit < 0 || projectLimit > 100) {
    return NextResponse.json({ error: 'Choose who may register.' }, { status: 400 })
  }
  const account = body.account === undefined ? undefined : {
    activeLimit: Number(body.account?.activeLimit),
    totalLimit: Number(body.account?.totalLimit),
  }
  if (account && (Object.values(account).some((n) => !Number.isInteger(n) || n < 0 || n > 1000) || account.activeLimit > account.totalLimit)) {
    return NextResponse.json({ error: 'Choose database limits from 0 to 1000, with no more active than in all.' }, { status: 400 })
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
  if (account) await writeAccountLimits(account)
  await recordAudit({
    action: 'panel.registration_set',
    actorId: auth.session.user.id,
    actorEmail: auth.session.user.email,
    targetType: 'panel',
    metadata: { mode, ...limits, ...account },
  })
  return NextResponse.json({ ok: true })
}
