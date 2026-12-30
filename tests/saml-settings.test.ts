import { createPrivateKey } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/tenant-storage', () => ({ storageTarget: vi.fn(async () => ({ apiUrl: 'http://api.test', key: 'k' })) }))
vi.mock('@/lib/db', () => ({ prisma: {} }))

import { newSamlKey } from '@/lib/auth-settings'
import { withSamlUrl } from '@/lib/auth-settings-fields'
import { addSsoProvider, removeSsoProvider } from '@/lib/sso-providers'

describe('SAML', () => {
  it('makes a PKCS#1 RSA 2048 key in base64, a new one each time', () => {
    const key = newSamlKey()
    const parsed = createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs1' })
    expect(parsed.asymmetricKeyDetails).toMatchObject({ modulusLength: 2048, publicExponent: BigInt(65537) })
    expect(newSamlKey()).not.toBe(key)
  })

  it('puts the SAML addresses under /auth/v1, once', () => {
    const changed = withSamlUrl('      GOTRUE_SAML_ENABLED: ${GOTRUE_SAML_ENABLED}\n')
    expect(changed).toContain('\n      GOTRUE_SAML_EXTERNAL_URL: ${API_EXTERNAL_URL}/auth/v1\n')
    expect(withSamlUrl(changed)).toBe(changed)
  })

  it('refuses a bad provider before anything is asked of the auth service', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const body of [null, {}, { metadataXml: '<x/>', metadataUrl: 'https://a.test', domains: [] }, { metadataUrl: 'http://a.test', domains: [] }, { metadataXml: '<x/>', domains: ['not a domain'] }, { metadataXml: '<x/>', domains: [], attributeMapping: '{' }]) {
      await expect(addSsoProvider('p', body)).rejects.toMatchObject({ status: 400 })
    }
    await expect(removeSsoProvider('p', '../users')).rejects.toMatchObject({ status: 404 })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
