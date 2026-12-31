import { NextRequest, NextResponse } from 'next/server'

import { isPersonalToken, TokenError, tokenProject } from '@/lib/access-tokens'
import { apiTokenErrorResponse, requirePlatformAccess } from '@/lib/api-tokens'
import { prisma } from '@/lib/db'
import { v1 } from '@/lib/v1'
import { version } from '../../../../../../../package.json'

/**
 * How a Supabase project's database is addressed inside its own container, for a platform caller.
 *
 * The answer is deliberately small: the ref and slug it was asked about, the database name and the
 * port Postgres listens on inside the container, the panel's stored status word, and the panel
 * version. There is no host, password or key here; those stay behind the credentials endpoint.
 *
 * Auth follows the other /api/platform routes: a personal access token (`sbp_`) is handled by the
 * same guard as /v1, while a platform API token or system-administrator session goes through
 * requirePlatformAccess. A personal token must be FULL; a read token is refused with 403, and a
 * project outside the token's reach is "not found" so refs cannot be probed. PocketBase projects
 * are not served here: only Supabase projects have this database layout.
 */
export interface ConnectionProject {
  slug: string
  status: string
  envVars: Array<{ key: string; value: string }>
}

export function connectionInfo(ref: string, project: ConnectionProject) {
  const env = Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))
  return {
    ref,
    slug: project.slug,
    database: env.POSTGRES_DB || 'postgres',
    port: Number(env.POSTGRES_PORT) || 5432,
    // The stored word, not a live probe: active, paused, stopped, asleep, provisioning, failed.
    status: project.status,
    version,
  }
}

const personal = v1<{ ref: string }>('/api/platform/projects/{ref}/connection', async (actor, _request, params) => {
  // Reachability first (other organization, another project, PocketBase, deleted → 404), then
  // whether this token may see it at all: read tokens are refused for this endpoint.
  const project = await tokenProject(actor, params.ref, 'project:read')
  if (actor.access !== 'full') {
    throw new TokenError('This token is read-only; a full access token is required', 403)
  }
  return connectionInfo(params.ref, project)
})

export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: ref } = await ctx.params

  if (isPersonalToken(request)) {
    return personal(request, { params: Promise.resolve({ ref }) })
  }

  try {
    await requirePlatformAccess(request, 'read')
    const link = await prisma.projectRef.findUnique({ where: { ref } })
    const project = link
      ? await prisma.project.findFirst({
          where: { id: link.projectId, engine: 'supabase', status: { not: 'deleted' } },
          include: { envVars: true },
        })
      : null
    if (!project) return NextResponse.json({ error: 'No such project' }, { status: 404 })
    return NextResponse.json(connectionInfo(ref, project))
  } catch (error) {
    return apiTokenErrorResponse(error)
  }
}
