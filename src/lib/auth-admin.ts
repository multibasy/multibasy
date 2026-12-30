/** Calls a project's auth admin API with its service_role key, which stays on the server. */
import { storageTarget } from '@/lib/tenant-storage'

export class AuthAdminError extends Error {
  constructor(
    message: string,
    readonly status = 502
  ) {
    super(message)
  }
}

export async function authAdmin(projectId: string, path: string, init: RequestInit = {}): Promise<Response> {
  const { apiUrl, key } = await storageTarget(projectId)
  try {
    return await fetch(`${apiUrl}/auth/v1/admin/${path}`, {
      ...init,
      headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      redirect: 'manual',
    })
  } catch {
    throw new AuthAdminError('The auth service is unreachable')
  }
}

export async function authAnswer(response: Response, missing: string) {
  const data = await response.json().catch(() => ({}))
  if (response.ok) return data
  // The service's own message says what is wrong with what was sent; its other errors are not the caller's.
  if (response.status === 400 || response.status === 422) throw new AuthAdminError(String(data.msg ?? data.message ?? 'Refused').slice(0, 300), 400)
  if (response.status === 404) throw new AuthAdminError(String(data.msg ?? missing), 404)
  throw new AuthAdminError(`The auth service answered ${response.status}`)
}

const ID = /^[0-9a-fA-F-]{36}$/

/** An id goes into the path of a request made with the service key, so only an id passes. */
export function checkedId(id: string, missing: string): string {
  if (!ID.test(id)) throw new AuthAdminError(missing, 404)
  return id
}
