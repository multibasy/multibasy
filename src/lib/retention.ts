/**
 * How long finished records are kept. One pass a day deletes what is older.
 *
 * Invitations go a while after they were accepted or ran out, sign-up confirmation tokens a while
 * after they expired, audit entries after a number of months. 0 means never delete.
 */
import { prisma } from './db'
import { purgeSignupRecords } from './signup-limits'

export interface Retention {
  recordDays: number
  auditMonths: number
}

export const DEFAULT_RETENTION_RULES: Retention = { recordDays: 30, auditMonths: 12 }
export const RETENTION_LIMITS: Retention = { recordDays: 3650, auditMonths: 120 }

const SETTINGS_KEY = 'retention'
const LAST_RUN_KEY = 'retentionLastRun'
const DAY = 24 * 60 * 60 * 1000

export function validRetention(value: unknown): Retention | null {
  const given = (value ?? {}) as Record<string, unknown>
  const whole = (n: unknown, max: number) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max ? n : null)
  const recordDays = whole(given.recordDays, RETENTION_LIMITS.recordDays)
  const auditMonths = whole(given.auditMonths, RETENTION_LIMITS.auditMonths)
  return recordDays === null || auditMonths === null ? null : { recordDays, auditMonths }
}

async function setting(key: string): Promise<string | null> {
  return (await prisma.panelSettings.findUnique({ where: { key } }))?.value ?? null
}

async function store(key: string, value: string): Promise<void> {
  await prisma.panelSettings.upsert({ where: { key }, create: { key, value }, update: { value } })
}

/**
 * The rules in force. The defaults are for "nothing stored" only: a read that fails, or a stored
 * value that makes no sense, throws, so that nothing is deleted by a rule nobody chose.
 */
export async function readRetention(): Promise<Retention> {
  const stored = await setting(SETTINGS_KEY)
  if (stored === null) return DEFAULT_RETENTION_RULES
  let value: unknown = null
  try {
    value = JSON.parse(stored)
  } catch {
    // Refused below.
  }
  const rules = validRetention(value)
  if (!rules) throw new Error('The stored retention rules cannot be read; nothing is deleted until they are saved again.')
  return rules
}

export const writeRetention = (rules: Retention) => store(SETTINGS_KEY, JSON.stringify(rules))

export function monthsBefore(now: Date, months: number): Date {
  const then = new Date(now)
  then.setUTCDate(1)
  then.setUTCMonth(then.getUTCMonth() - months)
  // The same day of that month, or its last one: 31 March less one month is the end of February.
  const lastDay = new Date(Date.UTC(then.getUTCFullYear(), then.getUTCMonth() + 1, 0)).getUTCDate()
  then.setUTCDate(Math.min(now.getUTCDate(), lastDay))
  return then
}

export async function deleteOldRecords(rules: Retention, now = new Date()) {
  const removed = { invitations: 0, tokens: 0, auditEntries: 0 }
  if (rules.recordDays > 0) {
    const before = new Date(now.getTime() - rules.recordDays * DAY)
    removed.invitations = (
      await prisma.invitation.deleteMany({
        where: { OR: [{ expiresAt: { lt: before } }, { status: 'accepted', acceptedAt: { lt: before } }] },
      })
    ).count
    removed.tokens = (await prisma.verificationToken.deleteMany({ where: { expires: { lt: before } } })).count
  }
  if (rules.auditMonths > 0) {
    removed.auditEntries = (await prisma.auditLog.deleteMany({ where: { createdAt: { lt: monthsBefore(now, rules.auditMonths) } } })).count
  }
  return removed
}

/**
 * The daily pass. Asked often, it works at most once a day, also across restarts. The first one
 * waits a day, so that the panel owner can choose other rules before anything is deleted.
 */
export async function retentionPassIfDue(now = new Date()) {
  const last = Date.parse((await setting(LAST_RUN_KEY)) ?? '')
  if (Number.isNaN(last)) {
    await store(LAST_RUN_KEY, now.toISOString())
    return null
  }
  if (now.getTime() - last < DAY) return null
  const removed = await deleteOldRecords(await readRetention(), now)
  await store(LAST_RUN_KEY, now.toISOString())
  return removed
}

let started = false

export function startRetentionOnce(): void {
  if (started) return
  started = true
  const pass = () =>
    // Sign-up limit records are only for 24 hours, whether or not anybody else signs up.
    purgeSignupRecords()
      .catch((error) => console.error(`[retention] sign-up records: ${error instanceof Error ? error.message : error}`))
      .then(() => retentionPassIfDue())
      .then((removed) => {
        if (removed && Object.values(removed).some(Boolean)) console.log('[retention] removed', removed)
      })
      .catch((error) => console.error(`[retention] ${error instanceof Error ? error.message : error}`))
  setTimeout(pass, 60 * 1000).unref()
  setInterval(pass, 60 * 60 * 1000).unref()
}
