/**
 * Registration rate limits (specs/018): per address, per network, and a ceiling of new accounts a
 * day. Guards the email self-signup path (signup.ts) against one person or one network making an
 * unbounded number of accounts - each of which, on `db.webboxes.ai`, is itself an invitation to
 * create databases. Never the only guard: the address still has to be proven by opening the
 * confirmation mail, as today - these limits only bound how many unconfirmed attempts one source
 * may make in a day.
 *
 * Pure: no database, no clock of its own, same split as idle-reaper.ts and auto-sleep.ts. The
 * wiring (counting past attempts, in registration-limits-runtime.ts) is the only part that touches
 * the database.
 */

export const DEFAULT_PER_ADDRESS_PER_DAY = 3
export const DEFAULT_PER_NETWORK_PER_DAY = 10
export const DEFAULT_PER_DAY = 100

export interface RegistrationLimits {
  perAddressPerDay: number
  perNetworkPerDay: number
  perDay: number
}

export const DEFAULT_REGISTRATION_LIMITS: RegistrationLimits = {
  perAddressPerDay: DEFAULT_PER_ADDRESS_PER_DAY,
  perNetworkPerDay: DEFAULT_PER_NETWORK_PER_DAY,
  perDay: DEFAULT_PER_DAY,
}

/**
 * Expands "::" into explicit zero groups, so an address that uses the compression (the normal way
 * to write one, and especially common right after a short prefix, e.g. "2001:db8::1") still groups
 * correctly with its neighbours. Returns null for anything not shaped like a plain IPv6 address
 * (an IPv4-mapped form such as "::ffff:192.0.2.1" included) rather than guess.
 */
function expandIPv6Groups(address: string): string[] | null {
  const lower = address.toLowerCase()
  if ((lower.match(/::/g) ?? []).length > 1) return null // malformed: "::" may appear at most once
  if (lower.includes('::')) {
    const [left, right] = lower.split('::')
    const leftGroups = left ? left.split(':') : []
    const rightGroups = right ? right.split(':') : []
    const missing = 8 - (leftGroups.length + rightGroups.length)
    if (missing < 0 || leftGroups.some((g) => !/^[0-9a-f]{1,4}$/.test(g)) || rightGroups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
    return [...leftGroups, ...Array<string>(missing).fill('0'), ...rightGroups]
  }
  const groups = lower.split(':')
  return groups.length === 8 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? groups : null
}

/**
 * Groups an address with its near neighbours, the way one person or one host behind a NAT or a
 * rented block of addresses actually appears: the first three octets of an IPv4 address (its
 * usual /24), or the first four groups of an IPv6 address (its usual /64).
 *
 * Deliberately simple rather than a full IP library: a sensible default grouping, not a security
 * boundary on its own (the per-address limit is that). An address this cannot place - not shaped
 * like a plain IPv4 or IPv6 address, including the literal "unknown" caller-address.ts falls back
 * to when nothing was forwarded - has no network of its own, so it is only ever limited per
 * address.
 */
export function networkOf(address: string): string | null {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`

  if (address.includes(':')) {
    const groups = expandIPv6Groups(address)
    if (groups) return `${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}::/64`
  }

  return null
}

export interface RegistrationAttemptCounts {
  byAddress: number
  byNetwork: number
  total: number
}

export type RegistrationLimitRefusal = { ok: false; reason: 'address' | 'network' | 'total' }

/** Whether one more attempt from this address is allowed right now, given today's counts so far. */
export function decideRegistrationAttempt(
  counts: RegistrationAttemptCounts,
  limits: RegistrationLimits
): { ok: true } | RegistrationLimitRefusal {
  if (counts.byAddress >= limits.perAddressPerDay) return { ok: false, reason: 'address' }
  if (counts.byNetwork >= limits.perNetworkPerDay) return { ok: false, reason: 'network' }
  if (counts.total >= limits.perDay) return { ok: false, reason: 'total' }
  return { ok: true }
}
