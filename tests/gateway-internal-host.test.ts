import { describe, expect, it } from 'vitest'

import { tenantInputsFromProjects } from '../src/lib/tenant-gateway-apply'

describe('the listener answers to the name the project calls it by', () => {
  it('gives every tenant its internal host, the one in SUPABASE_URL', () => {
    const { tenants } = tenantInputsFromProjects(
      [{ slug: 'one-1', ref: null, domain: null, env: { GATEWAY_SLOT: '0', ANON_KEY: 'a'.repeat(20), SERVICE_ROLE_KEY: 's'.repeat(20) } }],
      'example.test',
    )
    expect(tenants[0].internalHost).toBe('one-1-gw')
  })
})
