import { NextRequest } from 'next/server'

import { TokenError, tokenProject } from '@/lib/access-tokens'
import { v1 } from '@/lib/v1'
import { version } from '../../../../../../../package.json'

/**
 * How a Supabase project's database is addressed inside its own container.
 *
 * The answer is deliberately small: the ref and slug it was asked about, the database name and the
 * port Postgres listens on inside the container, the panel's stored status word, and the panel
 * version, plus the expiry of the calling token itself (`token_expires_at`, null if it has no
 * end). There is no host, password or key here; those stay behind the credentials endpoint.
 *
 * Only a FULL personal access token (`sbp_`) is accepted. The route runs through the same /v1
 * guard as every other personal-token route, so no token, an unknown or revoked token, a platform
 * API token or a browser session is 401; a read personal token is 403. Reachability comes first:
 * a project of another organization, another project, a PocketBase project or an unknown ref is
 * "not found" (404), so refs cannot be probed.
 */
export interface ConnectionProject {
  slug: string
  status: string
  envVars: Array<{ key: string; value: string }>
}

export function connectionInfo(
  ref: string,
  project: ConnectionProject,
  /** The calling token's own expiry, or null when it has none. Never another token's. */
  tokenExpiresAt: Date | null = null
) {
  const env = Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))
  return {
    ref,
    slug: project.slug,
    database: env.POSTGRES_DB || 'postgres',
    port: Number(env.POSTGRES_PORT) || 5432,
    // The stored word, not a live probe: active, paused, stopped, asleep, provisioning, failed.
    status: project.status,
    version,
    token_expires_at: tokenExpiresAt ? tokenExpiresAt.toISOString() : null,
  }
}

const personal = v1<{ ref: string }>('/api/platform/projects/{ref}/connection', async (actor, _request, params) => {
  // Reachability first (other organization, another project, PocketBase, deleted → 404), then
  // whether this token is allowed here: read tokens are refused for this endpoint.
  const project = await tokenProject(actor, params.ref, 'project:read')
  if (actor.access !== 'full') {
    throw new TokenError('This token is read-only; a full access token is required', 403)
  }
  return connectionInfo(params.ref, project, actor.expiresAt ?? null)
})

export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: ref } = await ctx.params
  return personal(request, { params: Promise.resolve({ ref }) })
}
