import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/tenant-storage', () => ({ storageTarget: vi.fn(async () => ({ apiUrl: 'http://api.test', key: 'k' })) }))

import { combinedError, fieldError, wireAuthSettings, withAuthIssuer } from '@/lib/auth-settings-fields'
import { createOAuthApp, deleteOAuthApp } from '@/lib/oauth-apps'

const PATH = 'GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH'

describe('OAuth server settings', () => {
  it('takes only a path on the Site URL for the consent page', () => {
    expect(fieldError(PATH, '/oauth/consent')).toBeNull()
    for (const bad of ['oauth/consent', '//evil.test/x', 'https://evil.test', '/a?b=1', '/a b']) {
      expect(fieldError(PATH, bad), bad).not.toBeNull()
    }
  })

  it('needs that path before the server is on, and passes both to the auth service', () => {
    expect(combinedError({ GOTRUE_OAUTH_SERVER_ENABLED: 'true' })).toContain('consent page')
    const changes = { GOTRUE_OAUTH_SERVER_ENABLED: 'true', [PATH]: '/oauth/consent' }
    expect(combinedError(changes)).toBeNull()
    const wired = wireAuthSettings('services:\n  auth:\n    environment:\n      A: b\n', changes)
    expect(wired).toContain('GOTRUE_OAUTH_SERVER_ENABLED: ${GOTRUE_OAUTH_SERVER_ENABLED}')
    expect(wired).toContain(`${PATH}: \${${PATH}}`)
  })

  it('names the auth address as issuer, once, and leaves another value alone', () => {
    const changed = withAuthIssuer('      GOTRUE_JWT_ISSUER: ${API_EXTERNAL_URL}\n')
    expect(changed).toBe('      GOTRUE_JWT_ISSUER: ${API_EXTERNAL_URL}/auth/v1\n')
    expect(withAuthIssuer(changed)).toBe(changed)
    expect(withAuthIssuer('      GOTRUE_JWT_ISSUER: https://x.test\n')).toBe('      GOTRUE_JWT_ISSUER: https://x.test\n')
  })

  it('refuses a bad app before anything is asked of the auth service', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const body of [null, {}, { name: 'a', redirectUris: [], type: 'public' }, { name: 'a', redirectUris: ['https://a.test'], type: 'x' }]) {
      await expect(createOAuthApp('p', body)).rejects.toMatchObject({ status: 400 })
    }
    await expect(deleteOAuthApp('p', '../../users')).rejects.toMatchObject({ status: 404 })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
