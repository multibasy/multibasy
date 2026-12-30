/**
 * A personal access token on `/api/platform`, for what `/v1` leaves out: PocketBase projects.
 * List, state, logs, pause and resume, backups. The same token, the same rules, the same log.
 */
import { tokenAllows, TokenError, tokenEngineProject } from './access-tokens'
import type { Permission } from './authz'
import { prisma } from './db'
import { v1 } from './v1'

const shown = { id: true, name: true, slug: true, status: true, engine: true, organizationId: true, createdAt: true } as const

export const pocketbaseList = v1('/api/platform/projects', async (actor) => {
  if (!(await tokenAllows(actor, 'project:read'))) throw new TokenError('This token may not do that (project:read)', 403)
  const projects = await prisma.project.findMany({
    where: { organizationId: actor.organizationId, engine: 'pocketbase', status: { not: 'deleted' }, ...(actor.projectId ? { id: actor.projectId } : {}) },
    select: shown,
    orderBy: { createdAt: 'asc' },
  })
  return { projects }
})

export function pocketbaseCall(
  request: Request,
  id: string,
  route: string,
  permission: Permission,
  handler: (project: Awaited<ReturnType<typeof tokenEngineProject>>) => Promise<unknown>
): Promise<Response> {
  return v1(route, async (actor) => handler(await tokenEngineProject(actor, id, 'pocketbase', permission)))(request)
}
