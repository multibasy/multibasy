import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { clientKeys } from '@/lib/signup-limits'
import { waitPhrase } from '@/lib/signup-wait'
import { callerAddress } from '@/lib/access-tokens'

const from = (forwarded?: string) =>
  callerAddress({ headers: new Headers(forwarded ? { 'x-forwarded-for': forwarded, 'x-real-ip': '6.6.6.6' } : { 'x-real-ip': '6.6.6.6' }) })

describe('where a visitor comes from', () => {
  // Coolify's Traefik trusts no forwarding header from outside: it appends the address it saw.
  it('takes what the router in front added, never what the visitor wrote before it', () => {
    expect(from('203.0.113.9')).toBe('203.0.113.9')
    expect(from('1.1.1.1, 2.2.2.2, 203.0.113.9')).toBe('203.0.113.9')
  })

  it('counts everybody without an address together, so it is no way around', () => {
    expect(from()).toBe('unknown')
    expect(clientKeys('not an address')).toEqual(clientKeys('unknown'))
  })

  it('counts IPv4 by address and by /24', () => {
    expect(clientKeys('203.0.113.9')).toEqual({ address: '203.0.113.9', network: '203.0.113' })
    expect(clientKeys('::ffff:203.0.113.9')).toEqual(clientKeys('203.0.113.9'))
  })

  it('counts IPv6 by /64 and by /48, however the address is written', () => {
    const one = clientKeys('2001:db8:1:2::1')
    expect(clientKeys('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toEqual(one)
    expect(clientKeys('2001:db8:1:2:abcd::')).toEqual(one)
    const neighbour = clientKeys('2001:db8:1:3::1')
    expect(neighbour.address).not.toBe(one.address)
    expect(neighbour.network).toBe(one.network)
    expect(clientKeys('2001:db8:2:2::1').network).not.toBe(one.network)
  })
})

describe('when to try again', () => {
  it('says minutes under an hour and hours above, rounded up', () => {
    expect(waitPhrase(1)).toBe('in about 1 minute')
    expect(waitPhrase(59)).toBe('in about 59 minutes')
    expect(waitPhrase(60)).toBe('in about 1 hour')
    expect(waitPhrase(61)).toBe('in about 2 hours')
  })
})
