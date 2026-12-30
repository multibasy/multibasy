/** The SAML identity providers of a project. */
import { AuthAdminError, authAdmin, authAnswer, checkedId } from '@/lib/auth-admin'

export interface SsoProvider {
  id: string
  entityId: string
  domains: string[]
}

interface Raw {
  id: string
  saml?: { entity_id?: string }
  domains?: Array<{ domain: string }>
}

const shown = (raw: Raw): SsoProvider => ({ id: raw.id, entityId: raw.saml?.entity_id ?? '', domains: (raw.domains ?? []).map((d) => d.domain) })

/** `enabled: false` while SAML is off for the project. */
export async function listSsoProviders(projectId: string): Promise<{ enabled: boolean; providers: SsoProvider[] }> {
  const response = await authAdmin(projectId, 'sso/providers')
  if (response.status === 404) return { enabled: false, providers: [] }
  const data = await authAnswer(response, 'No such provider')
  return { enabled: true, providers: (data.items ?? []).map(shown) }
}

export async function addSsoProvider(projectId: string, sent: unknown): Promise<SsoProvider> {
  const { metadataUrl, metadataXml, domains, attributeMapping } = (sent ?? {}) as Record<string, unknown>
  const url = typeof metadataUrl === 'string' ? metadataUrl.trim() : ''
  const xml = typeof metadataXml === 'string' ? metadataXml.trim() : ''
  if (!url === !xml) throw new AuthAdminError('Give the metadata address or the metadata itself, one of the two', 400)
  if (url && !/^https:\/\/\S+$/.test(url)) throw new AuthAdminError('The metadata address must be an https:// address', 400)
  if (!Array.isArray(domains) || domains.some((d) => typeof d !== 'string' || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(d))) {
    throw new AuthAdminError('Give the e-mail domains, such as example.com', 400)
  }
  let mapping: unknown
  if (typeof attributeMapping === 'string' && attributeMapping.trim()) {
    try {
      mapping = JSON.parse(attributeMapping)
    } catch {
      throw new AuthAdminError('The attribute mapping is not JSON', 400)
    }
  }
  return shown(
    await authAnswer(
      await authAdmin(projectId, 'sso/providers', {
        method: 'POST',
        body: JSON.stringify({ type: 'saml', ...(url ? { metadata_url: url } : { metadata_xml: xml }), domains, ...(mapping ? { attribute_mapping: mapping } : {}) }),
      }),
      'No such provider'
    )
  )
}

export async function removeSsoProvider(projectId: string, providerId: string): Promise<void> {
  const response = await authAdmin(projectId, `sso/providers/${checkedId(providerId, 'No such provider')}`, { method: 'DELETE' })
  if (!response.ok) await authAnswer(response, 'No such provider')
}
