import { describe, expect, it } from 'vitest'

import { isDormantOnPurpose } from '@/lib/project-status'

describe('isDormantOnPurpose', () => {
  it('is true for paused and asleep, false for everything else', () => {
    expect(isDormantOnPurpose('paused')).toBe(true)
    expect(isDormantOnPurpose('asleep')).toBe(true)
    for (const status of ['active', 'stopped', 'failed', 'provisioning']) {
      expect(isDormantOnPurpose(status)).toBe(false)
    }
  })
})
