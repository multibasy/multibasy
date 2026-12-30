import { describe, expect, it } from 'vitest'
import { privacyUrl } from '@/lib/privacy'

describe('privacyUrl', () => {
  it('is nothing unless set to a web address', () => {
    expect(privacyUrl({})).toBeNull()
    expect(privacyUrl({ PRIVACY_URL: '  ' })).toBeNull()
    expect(privacyUrl({ PRIVACY_URL: 'javascript:alert(1)' })).toBeNull()
    expect(privacyUrl({ PRIVACY_URL: ' https://example.com/privacy ' })).toBe('https://example.com/privacy')
  })
})
