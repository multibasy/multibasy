import { createHash, randomBytes } from 'node:crypto'

import { hashPassword, verifyPassword } from './auth'
import { prisma } from './db'
import { panelMailConfigured, sendSignupMail } from './panel-mail'
import { readRegistration, signupIdentifier, takeOverUnproven } from './registration'
import { reserveSignup } from './signup-limits'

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

/**
 * The same answer whether or not the address has an account: the form must not tell. So every limit
 * is checked, and counted, before the account is looked up.
 */
export async function startEmailSignup(input: {
  email: string
  password: string
  name: string | null
  origin: string
  /** The visitor's address, as the router in front saw it. */
  address: string
}): Promise<'sent' | 'busy' | { retryAt: Date }> {
  const signups = { identifier: { startsWith: 'signup:' } }
  if ((await prisma.verificationToken.count({ where: { ...signups, expires: { gt: new Date(Date.now() + DAY - 60 * 60 * 1000) } } })) >= MAILS_PER_HOUR) {
    return 'busy'
  }
  const place = await reserveSignup(input.address)
  if (!place.ok) return { retryAt: place.retryAt }

  const existing = await prisma.user.findUnique({ where: { email: input.email } })
  if (existing && existing.approval !== 'unconfirmed') return 'sent'

  // One mail per address in ten minutes.
  if (existing && (await prisma.verificationToken.count({
    where: { identifier: signupIdentifier(existing.id), expires: { gt: new Date(Date.now() + DAY - 10 * 60 * 1000) } },
  }))) return 'sent'

  const data = { password: await hashPassword(input.password), name: input.name }
  const user = existing
    ? await prisma.user.update({ where: { id: existing.id }, data })
    : await prisma.user.create({ data: { ...data, email: input.email, role: 'member', approval: 'unconfirmed' } })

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
