import { createHmac, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'

import { prisma } from './db'
import { withProjectLock } from './project-lock'

/**
 * How many accounts may be made without an invitation (specs/018): per address, per network, and
 * for the whole installation, each over the last 24 hours.
 *
 * The counts are rows in `verification_tokens` that expire after that window, so they survive a
 * restart. An address is kept only as a keyed hash, and only for the window.
 */
export interface SignupLimits {
  perAddress: number
  perNetwork: number
  perDay: number
}

export const DEFAULT_SIGNUP_LIMITS: SignupLimits = { perAddress: 5, perNetwork: 20, perDay: 50 }
export const MAX_SIGNUP_LIMIT = 10_000

const KEYS: Record<keyof SignupLimits, string> = {
  perAddress: 'signupPerAddress',
  perNetwork: 'signupPerNetwork',
  perDay: 'signupPerDay',
}
const WINDOW = 24 * 60 * 60 * 1000
const PREFIX = 'limit:'
const ALL = `${PREFIX}all`
const REFUSED = `${PREFIX}refused`
/** Refused attempts cost nothing to make, so only so many are written down. */
export const MAX_REFUSED_KEPT = 1000

export async function readSignupLimits(): Promise<SignupLimits> {
  const rows = await prisma.panelSettings.findMany({ where: { key: { in: Object.values(KEYS) } } })
  const value = (name: keyof SignupLimits) => {
    const raw = rows.find((row) => row.key === KEYS[name])?.value
    const n = Number(raw)
    return raw && Number.isInteger(n) && n >= 0 ? n : DEFAULT_SIGNUP_LIMITS[name]
  }
  return { perAddress: value('perAddress'), perNetwork: value('perNetwork'), perDay: value('perDay') }
}

export async function writeSignupLimits(next: SignupLimits): Promise<void> {
  for (const name of Object.keys(KEYS) as (keyof SignupLimits)[]) {
    const [key, value] = [KEYS[name], String(next[name])]
    await prisma.panelSettings.upsert({ where: { key }, create: { key, value }, update: { value } })
  }
}

/** The eight groups of an IPv6 address, each as a plain number in hex. */
function groups(address: string): string[] {
  // The URL parser writes every spelling of an address the same way, embedded IPv4 included.
  const written = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const [head, tail] = written.split('::')
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  return tail === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill('0'), ...end]
}

/**
 * What a visitor is counted as. One machine gets a whole IPv6 /64, so that is one "address" and the
 * /48 around it the "network"; for IPv4 they are the address and its /24.
 */
export function clientKeys(raw: string): { address: string; network: string } {
  const address = raw.split('%')[0].replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
  if (isIP(address) === 4) return { address, network: address.split('.').slice(0, 3).join('.') }
  if (isIP(address) === 6) {
    const parts = groups(address)
    return { address: `${parts.slice(0, 4).join(':')}::/64`, network: `${parts.slice(0, 3).join(':')}::/48` }
  }
  return { address: 'unknown', network: 'unknown' }
}

function hidden(value: string): string {
  const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || process.env.SERVICE_PASSWORD_NEXTAUTHSECRET
  if (!secret) throw new Error('No installation secret: set NEXTAUTH_SECRET')
  return createHmac('sha256', secret).update(`signup-limit:${value}`).digest('hex')
}

export async function purgeSignupRecords(now = Date.now()): Promise<void> {
  await prisma.verificationToken.deleteMany({ where: { identifier: { startsWith: PREFIX }, expires: { lte: new Date(now) } } })
}

export type Reservation = { ok: true } | { ok: false; retryAt: Date }

/**
 * Take one of the sign-ups that are left, or say when the next one is. Counting and writing happen
 * under one database lock, so requests arriving together cannot all see the same free place.
 */
export async function reserveSignup(clientAddress: string, now = Date.now()): Promise<Reservation> {
  const who = clientKeys(clientAddress)
  const limits = await readSignupLimits()
  const counters = [
    { identifier: `${PREFIX}address:${hidden(who.address)}`, limit: limits.perAddress },
    { identifier: `${PREFIX}network:${hidden(who.network)}`, limit: limits.perNetwork },
    { identifier: ALL, limit: limits.perDay },
  ]
  const expires = new Date(now + WINDOW)
  const row = (identifier: string) => ({ identifier, token: randomUUID(), expires })

  // The lock in this process first: waiting there holds no database connection.
  return withProjectLock('signup-limits', () =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('signup-limits'))`
      await tx.verificationToken.deleteMany({ where: { identifier: { startsWith: PREFIX }, expires: { lte: new Date(now) } } })
      let retryAt = 0
      for (const { identifier, limit } of counters) {
        const count = await tx.verificationToken.count({ where: { identifier } })
        if (count < limit) continue
        // The place opens when enough of the oldest have run out.
        const next = await tx.verificationToken.findFirst({ where: { identifier }, orderBy: { expires: 'asc' }, skip: count - limit })
        retryAt = Math.max(retryAt, next?.expires.getTime() ?? now + WINDOW)
      }
      if (retryAt) {
        if ((await tx.verificationToken.count({ where: { identifier: REFUSED } })) < MAX_REFUSED_KEPT) {
          await tx.verificationToken.create({ data: row(REFUSED) })
        }
        return { ok: false as const, retryAt: new Date(retryAt) }
      }
      await tx.verificationToken.createMany({ data: counters.map(({ identifier }) => row(identifier)) })
      return { ok: true as const }
    })
  )
}

/** New sign-ups and refused attempts of the last 24 hours, for the panel owner. */
export async function signupStats(now = Date.now()): Promise<{ accepted: number; refused: number }> {
  const count = (identifier: string) => prisma.verificationToken.count({ where: { identifier, expires: { gt: new Date(now) } } })
  return { accepted: await count(ALL), refused: await count(REFUSED) }
}
