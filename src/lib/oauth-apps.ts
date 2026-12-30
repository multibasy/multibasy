/**
 * The apps that may sign people in with a project (its OAuth 2.1 server), managed through the auth
 * service's admin API with the project's service_role key, which stays on the server.
 */
import { AuthAdminError as OAuthAppError, authAdmin, authAnswer, checkedId } from '@/lib/auth-admin'

export { OAuthAppError }

export interface OAuthApp {
  client_id: string
  client_name?: string
  client_type: string
  redirect_uris?: string[]
  registration_type?: string
  /** Only in the answer that made it. */
  client_secret?: string
}

const call = (projectId: string, path: string, init: RequestInit = {}) => authAdmin(projectId, `oauth/clients${path}`, init)
const answer = (response: Response) => authAnswer(response, 'No such app')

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

export async function deleteOAuthApp(projectId: string, clientId: string): Promise<void> {
  const response = await call(projectId, `/${checkedId(clientId, 'No such app')}`, { method: 'DELETE' })
  if (!response.ok) await answer(response)
}

export async function newOAuthAppSecret(projectId: string, clientId: string): Promise<OAuthApp> {
  return answer(await call(projectId, `/${checkedId(clientId, 'No such app')}/regenerate_secret`, { method: 'POST' }))
}
