import { prisma } from './db'
import { panelMailConfigured, sendWaitingAccountsMail } from './panel-mail'
import { DEFAULT_REGISTRATION_LIMITS, type RegistrationLimits } from './registration-limits'
import { slugify } from './slug'
import { revokeByUser } from './studio-session'

/**
 * Who may register (specs/017). One rule in one place, used by Google, GitHub and email alike.
 */
export const REGISTRATION_MODES = ['invited', 'approval', 'open'] as const
export type RegistrationMode = (typeof REGISTRATION_MODES)[number]

export const DEFAULT_PROJECT_LIMIT = 2

export interface Registration {
  mode: RegistrationMode
  projectLimit: number
}

const MODE_KEY = 'registration'
const LIMIT_KEY = 'registrationProjectLimit'

export async function readRegistration(): Promise<Registration> {
  const rows = await prisma.panelSettings.findMany({ where: { key: { in: [MODE_KEY, LIMIT_KEY] } } })
  const value = (key: string) => rows.find((row) => row.key === key)?.value
  const mode = REGISTRATION_MODES.find((m) => m === value(MODE_KEY)) ?? 'invited'
  const limit = Number(value(LIMIT_KEY))
  return { mode, projectLimit: Number.isInteger(limit) && limit >= 0 && value(LIMIT_KEY) ? limit : DEFAULT_PROJECT_LIMIT }
}

export async function writeRegistration(next: Registration): Promise<void> {
  for (const [key, value] of [[MODE_KEY, next.mode], [LIMIT_KEY, String(next.projectLimit)]]) {
    await prisma.panelSettings.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
}

const REGISTRATION_LIMIT_KEYS = {
  perAddressPerDay: 'registrationPerAddressPerDay',
  perNetworkPerDay: 'registrationPerNetworkPerDay',
  perDay: 'registrationPerDay',
} as const

/** Owner settings (specs/018): how many self-registration attempts one address, one network, and the whole panel may make a day. */
export async function readRegistrationLimits(): Promise<RegistrationLimits> {
  const keys = Object.values(REGISTRATION_LIMIT_KEYS)
  const rows = await prisma.panelSettings.findMany({ where: { key: { in: keys } } })
  const value = (key: string) => rows.find((row) => row.key === key)?.value
  const int = (raw: string | undefined, fallback: number) => {
    const n = Number(raw)
    return raw !== undefined && Number.isInteger(n) && n > 0 ? n : fallback
  }
  return {
    perAddressPerDay: int(value(REGISTRATION_LIMIT_KEYS.perAddressPerDay), DEFAULT_REGISTRATION_LIMITS.perAddressPerDay),
    perNetworkPerDay: int(value(REGISTRATION_LIMIT_KEYS.perNetworkPerDay), DEFAULT_REGISTRATION_LIMITS.perNetworkPerDay),
    perDay: int(value(REGISTRATION_LIMIT_KEYS.perDay), DEFAULT_REGISTRATION_LIMITS.perDay),
  }
}

export async function writeRegistrationLimits(next: RegistrationLimits): Promise<void> {
  for (const [key, value] of [
    [REGISTRATION_LIMIT_KEYS.perAddressPerDay, String(next.perAddressPerDay)],
    [REGISTRATION_LIMIT_KEYS.perNetworkPerDay, String(next.perNetworkPerDay)],
    [REGISTRATION_LIMIT_KEYS.perDay, String(next.perDay)],
  ]) {
    await prisma.panelSettings.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
}

export async function hasPendingInvitation(email: string): Promise<boolean> {
  return (
    (await prisma.invitation.count({
      where: { email: email.trim().toLowerCase(), status: 'pending', expiresAt: { gt: new Date() } },
    })) > 0
  )
}

/** An invitation from somebody who is not limited themselves; theirs cannot lift anybody's limit. */
export async function hasTrustedInvitation(email: string): Promise<boolean> {
  const invitations = await prisma.invitation.findMany({
    where: { email: email.trim().toLowerCase(), status: 'pending', expiresAt: { gt: new Date() } },
    select: { invitedById: true },
  })
  if (!invitations.length) return false
  return (
    (await prisma.user.count({
      where: { id: { in: invitations.map((i) => i.invitedById) }, projectLimit: null, approval: 'approved' },
    })) > 0
  )
}

/**
 * What a new account starts as, once its address is proven. An invited person is not held up.
 * In the "invited" mode only an invited person gets this far.
 */
export async function accountStart(email: string): Promise<{ approval: 'approved' | 'pending' | 'declined'; projectLimit: number | null }> {
  if (await hasTrustedInvitation(email)) return { approval: 'approved', projectLimit: null }
  const { mode, projectLimit } = await readRegistration()
  if (mode === 'approval') return { approval: 'pending', projectLimit: null }
  if (mode === 'open') return { approval: 'approved', projectLimit }
  // Invited by somebody who registered themselves: the panel owner decides.
  return { approval: (await hasPendingInvitation(email)) ? 'pending' : 'declined', projectLimit: null }
}

/** An organization named after the person, so "New project" is the next click. Safe to call twice. */
export async function giveOwnOrganization(user: { id: string; email: string; name?: string | null }): Promise<void> {
  if (await prisma.organizationMember.count({ where: { userId: user.id } })) return
  const name = user.name?.trim() || user.email.split('@')[0]
  try {
    await prisma.organization.create({
      data: {
        name,
        // Tied to the account, so two requests at once cannot make two.
        slug: `${slugify(name) || 'org'}-${user.id.slice(0, 8)}`,
        ownerId: user.id,
        members: { create: [{ userId: user.id, role: 'owner' }] },
      },
    })
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2002') throw error
  }
}

/**
 * A provider or our mail has just proven the address of an account somebody typed in. Whatever
 * that first person set up must stop working: the password, and every link and token.
 */
export async function takeOverUnproven(userId: string, keepPassword: boolean): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, approval: true } })
  if (!user || user.approval !== 'unconfirmed') return
  const start = await accountStart(user.email)
  await prisma.$transaction([
    prisma.user.update({
      where: { id: userId },
      data: { ...start, emailVerified: new Date(), ...(keepPassword ? {} : { password: null }) },
    }),
    prisma.passwordResetToken.deleteMany({ where: { userId } }),
    prisma.verificationToken.deleteMany({ where: { identifier: signupIdentifier(userId) } }),
    prisma.apiToken.deleteMany({ where: { createdById: userId } }),
    prisma.session.deleteMany({ where: { userId } }),
  ])
  revokeByUser(userId)
  if (start.approval === 'pending') void tellOwnerAboutWaiting()
  if (start.approval === 'approved' && start.projectLimit !== null) await giveOwnOrganization({ id: userId, email: user.email })
}

const NOTIFIED_KEY = 'registrationNotifiedAt'

/** A mail to the panel owner when somebody waits, at most one an hour. Never blocks a sign-up. */
export async function tellOwnerAboutWaiting(): Promise<void> {
  try {
    if (!panelMailConfigured()) return
    const last = await prisma.panelSettings.findMany({ where: { key: NOTIFIED_KEY } })
    if (last[0] && Date.now() - Date.parse(last[0].value) < 60 * 60 * 1000) return
    const [owner, waiting] = await Promise.all([
      prisma.user.findFirst({ where: { role: 'owner', disabled: false }, orderBy: { createdAt: 'asc' }, select: { email: true } }),
      prisma.user.count({ where: { approval: 'pending' } }),
    ])
    if (!owner || !waiting) return
    const value = new Date().toISOString()
    await prisma.panelSettings.upsert({ where: { key: NOTIFIED_KEY }, create: { key: NOTIFIED_KEY, value }, update: { value } })
    const origin = (process.env.AUTH_URL ?? '').replace(/\/+$/, '')
    await sendWaitingAccountsMail({ to: owner.email, waiting, adminUrl: `${origin}/admin` })
  } catch (error) {
    console.warn('Could not tell the panel owner about a waiting account:', error instanceof Error ? error.message : error)
  }
}

export const signupIdentifier = (userId: string) => `signup:${userId}`
