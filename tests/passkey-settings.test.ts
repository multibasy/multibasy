import { describe, expect, it } from 'vitest'

import { combinedError, fieldError, wireAuthSettings } from '@/lib/auth-settings-fields'

describe('passkey settings', () => {
  it('takes a bare domain and origins without a path', () => {
    expect(fieldError('GOTRUE_WEBAUTHN_RP_ID', 'app.example.com')).toBeNull()
    expect(fieldError('GOTRUE_WEBAUTHN_RP_ID', 'https://example.com')).not.toBeNull()
    expect(fieldError('GOTRUE_WEBAUTHN_RP_ORIGINS', 'https://a.example.com, http://localhost:3000')).toBeNull()
    for (const bad of ['http://example.com', 'https://example.com/login', 'https://a.test,*']) {
      expect(fieldError('GOTRUE_WEBAUTHN_RP_ORIGINS', bad), bad).not.toBeNull()
    }
  })

  it('needs all three before passkeys are on, and passes them to the auth service', () => {
    expect(combinedError({ GOTRUE_PASSKEY_ENABLED: 'true' })).toContain('Passkeys need')
    const all = { GOTRUE_PASSKEY_ENABLED: 'true', GOTRUE_WEBAUTHN_RP_DISPLAY_NAME: 'A', GOTRUE_WEBAUTHN_RP_ID: 'a.test', GOTRUE_WEBAUTHN_RP_ORIGINS: 'https://a.test' }
    expect(combinedError(all)).toBeNull()
    const wired = wireAuthSettings('services:\n  auth:\n    environment:\n      A: b\n', all)
    for (const key of Object.keys(all)) expect(wired).toContain(`${key}: \${${key}}`)
  })
})
