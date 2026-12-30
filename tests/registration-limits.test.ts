import { describe, expect, it } from 'vitest'
import {
  decideRegistrationAttempt,
  networkOf,
  DEFAULT_REGISTRATION_LIMITS,
  type RegistrationLimits,
} from '@/lib/registration-limits'

const limits: RegistrationLimits = { perAddressPerDay: 3, perNetworkPerDay: 10, perDay: 100 }

describe('networkOf', () => {
  it('groups an IPv4 address by its /24', () => {
    expect(networkOf('203.0.113.42')).toBe('203.0.113.0/24')
    expect(networkOf('203.0.113.255')).toBe('203.0.113.0/24')
  })

  it('groups a fully written IPv6 address by its /64', () => {
    expect(networkOf('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe('2001:0db8:0000:0000::/64')
  })

  it('expands "::" compression before grouping, so the common short form still groups correctly', () => {
    expect(networkOf('2001:db8::1')).toBe('2001:0db8:0000:0000::/64')
    expect(networkOf('2001:db8::2')).toBe('2001:0db8:0000:0000::/64') // same /64 as the address above
    expect(networkOf('2001:db8:1::1')).not.toBe(networkOf('2001:db8:2::1')) // different /64
  })

  it('returns null for an address it cannot place, rather than guess', () => {
    expect(networkOf('unknown')).toBeNull()
    expect(networkOf('::ffff:192.0.2.1')).toBeNull() // IPv4-mapped form, not a plain IPv6 address
    expect(networkOf('not-an-address')).toBeNull()
  })

  it('returns null for a malformed address with more than one "::"', () => {
    expect(networkOf('2001::db8::1')).toBeNull()
  })
})

describe('decideRegistrationAttempt', () => {
  it('allows an attempt under every limit', () => {
    expect(decideRegistrationAttempt({ byAddress: 0, byNetwork: 0, total: 0 }, limits)).toEqual({ ok: true })
  })

  it('refuses once the address limit is reached, checked before the others', () => {
    expect(decideRegistrationAttempt({ byAddress: 3, byNetwork: 0, total: 0 }, limits)).toEqual({ ok: false, reason: 'address' })
  })

  it('refuses once the network limit is reached, with the address limit still free', () => {
    expect(decideRegistrationAttempt({ byAddress: 1, byNetwork: 10, total: 0 }, limits)).toEqual({ ok: false, reason: 'network' })
  })

  it('refuses once the whole-panel daily ceiling is reached', () => {
    expect(decideRegistrationAttempt({ byAddress: 1, byNetwork: 1, total: 100 }, limits)).toEqual({ ok: false, reason: 'total' })
  })

  it('has sensible defaults', () => {
    expect(DEFAULT_REGISTRATION_LIMITS).toEqual({ perAddressPerDay: 3, perNetworkPerDay: 10, perDay: 100 })
  })
})
