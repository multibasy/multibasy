/**
 * The apps that may sign people in with a project (its OAuth 2.1 server), managed through the auth
 * service's admin API with the project's service_role key, which stays on the server.
 */
import { storageTarget } from '@/lib/tenant-storage'

export class OAuthAppError extends Error {
  constructor(
    message: string,
    readonly status = 502
  ) {
    super(message)
  }
}

export interface OAuthApp {
  client_id: string
  client_name?: string
  client_type: string
  redirect_uris?: string[]
  registration_type?: string
  /** Only in the answer that made it. */
  client_secret?: string
}

const CLIENT_ID = /^[0-9a-fA-F-]{36}$/

async function call(projectId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const { apiUrl, key } = await storageTarget(projectId)
  try {
    return await fetch(`${apiUrl}/auth/v1/admin/oauth/clients${path}`, {
      ...init,
      headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      redirect: 'manual',
    })
  } catch {
    throw new OAuthAppError('The auth service is unreachable')
  }
}

async function answer(response: Response) {
  const data = await response.json().catch(() => ({}))
  if (response.ok) return data
  // The service's own message says what is wrong with an address; its other errors are not the caller's.
  if (response.status === 400 || response.status === 422) throw new OAuthAppError(String(data.msg ?? data.message ?? 'Refused'), 400)
  if (response.status === 404) throw new OAuthAppError(String(data.msg ?? 'No such app'), 404)
  throw new OAuthAppError(`The auth service answered ${response.status}`)
}

/** `enabled: false` while the project's OAuth server is off. */
export async function listOAuthApps(projectId: string): Promise<{ enabled: boolean; apps: OAuthApp[] }> {
  const response = await call(projectId, '')
  if (response.status === 404) return { enabled: false, apps: [] }
  const data = await answer(response)
  return { enabled: true, apps: data.clients ?? [] }
}

export async function createOAuthApp(projectId: string, sent: unknown): Promise<OAuthApp> {
  const { name, redirectUris, type } = (sent ?? {}) as { name?: unknown; redirectUris?: unknown; type?: unknown }
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new OAuthAppError('Give the app a name', 400)
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.some((u) => typeof u !== 'string' || !u.trim())) {
    throw new OAuthAppError('Give at least one redirect address', 400)
  }
  if (type !== 'public' && type !== 'confidential') throw new OAuthAppError('The type is "public" or "confidential"', 400)
  return answer(
    await call(projectId, '', {
      method: 'POST',
      body: JSON.stringify({ client_name: name.trim(), redirect_uris: redirectUris.map((u: string) => u.trim()), client_type: type }),
    })
  )
}

function checked(clientId: string): string {
  // It goes into the path of a request made with the service key.
  if (!CLIENT_ID.test(clientId)) throw new OAuthAppError('No such app', 404)
  return clientId
}

export async function deleteOAuthApp(projectId: string, clientId: string): Promise<void> {
  const response = await call(projectId, `/${checked(clientId)}`, { method: 'DELETE' })
  if (!response.ok) await answer(response)
}

export async function newOAuthAppSecret(projectId: string, clientId: string): Promise<OAuthApp> {
  return answer(await call(projectId, `/${checked(clientId)}/regenerate_secret`, { method: 'POST' }))
}
