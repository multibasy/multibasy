import { createHash, randomBytes } from 'node:crypto'

import { recordAudit } from './access'
import { hashPassword, verifyPassword } from './auth'
import { prisma } from './db'
import { panelMailConfigured, sendSignupMail } from './panel-mail'
import { readRegistration, readRegistrationLimits, signupIdentifier, takeOverUnproven } from './registration'
import { decideRegistrationAttempt, networkOf } from './registration-limits'

/**
 * Registering with an address and a password, without an invitation. The account does nothing until
 * the link we mail is opened and the same password is given there: the link alone would let somebody
 * confirm a password another person chose for their address.
 */
const DAY = 24 * 60 * 60 * 1000
/** Across the whole panel, so the form cannot be used to send mail without end. */
const MAILS_PER_HOUR = 20

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export async function emailSignupOffered(): Promise<boolean> {
  return panelMailConfigured() && (await readRegistration()).mode !== 'invited'
}

// specs/018: a ceiling on *new accounts*, never on checking an address that already has one -
// the "one mail per address in ten minutes" rule above already bounds that, and does not need a
// new account row to do it. One audit-log entry per new self-registered account, carrying the
// address and its network so the next attempt can be counted against them without a schema
// change - no column of the account's own records where it was registered from.
const SIGNUP_ACTION = 'registration.signup'

async function countRegistrationAttempts(address: string, network: string | null, since: Date) {
  const base = { action: SIGNUP_ACTION, createdAt: { gte: since } }
  const [byAddress, byNetwork, total] = await Promise.all([
    prisma.auditLog.count({ where: { ...base, targetId: address } }),
    network ? prisma.auditLog.count({ where: { ...base, metadata: { path: ['network'], equals: network } } }) : Promise.resolve(0),
    prisma.auditLog.count({ where: base }),
  ])
  return { byAddress, byNetwork, total }
}

/** The same answer whether or not the address has an account: the form must not tell. */
export async function startEmailSignup(
  input: { email: string; password: string; name: string | null; origin: string; address: string }
): Promise<'sent' | 'busy' | 'limited'> {
  const existing = await prisma.user.findUnique({ where: { email: input.email } })
  if (existing && existing.approval !== 'unconfirmed') return 'sent'

  const signups = { identifier: { startsWith: 'signup:' } }
  if ((await prisma.verificationToken.count({ where: { ...signups, expires: { gt: new Date(Date.now() + DAY - 60 * 60 * 1000) } } })) >= MAILS_PER_HOUR) {
    return 'busy'
  }
  // One mail per address in ten minutes.
  if (existing && (await prisma.verificationToken.count({
    where: { identifier: signupIdentifier(existing.id), expires: { gt: new Date(Date.now() + DAY - 10 * 60 * 1000) } },
  }))) return 'sent'

  const network = networkOf(input.address)
  if (!existing) {
    const counts = await countRegistrationAttempts(input.address, network, new Date(Date.now() - DAY))
    const limits = await readRegistrationLimits()
    if (!decideRegistrationAttempt(counts, limits).ok) return 'limited'
  }

  const data = { password: await hashPassword(input.password), name: input.name }
  const user = existing
    ? await prisma.user.update({ where: { id: existing.id }, data })
    : await prisma.user.create({ data: { ...data, email: input.email, role: 'member', approval: 'unconfirmed' } })

  if (!existing) {
    await recordAudit({ action: SIGNUP_ACTION, targetType: 'address', targetId: input.address, metadata: { network, userId: user.id } })
  }

  const token = randomBytes(32).toString('base64url')
  await prisma.verificationToken.deleteMany({ where: { identifier: signupIdentifier(user.id) } })
  await prisma.verificationToken.create({
    data: { identifier: signupIdentifier(user.id), token: hashToken(token), expires: new Date(Date.now() + DAY) },
  })
  await sendSignupMail({ to: user.email, confirmUrl: `${input.origin}/auth/confirm?token=${token}` })
  return 'sent'
}

/** True when the link and the password belong together; the account then starts. */
export async function confirmEmailSignup(token: string, password: string): Promise<boolean> {
  const row = await prisma.verificationToken.findFirst({
    where: { token: hashToken(token), identifier: { startsWith: 'signup:' }, expires: { gt: new Date() } },
  })
  if (!row) return false
  const userId = row.identifier.slice('signup:'.length)
  const user = await prisma.user.findUnique({ where: { id: userId } })
  if (!user?.password || user.approval !== 'unconfirmed' || !(await verifyPassword(password, user.password))) return false
  // Registration may have been closed since the mail went out.
  if ((await readRegistration()).mode === 'invited') return false
  await takeOverUnproven(userId, true)
  return true
}
