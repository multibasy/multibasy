import { describe, expect, it } from 'vitest'

import { publishedPortOf, tenantSlot } from '@/lib/tenant-gateway'

describe('the port the panel waits on', () => {
  it('is the published one of the listener, for every slot', () => {
    for (let slot = 0; slot < 20; slot++) expect(publishedPortOf(tenantSlot(slot).listenerPort)).toBe(tenantSlot(slot).publishedPort)
  })
})
