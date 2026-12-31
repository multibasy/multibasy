/** What every /v1 route shares: the token, the refusals, the activity log. Errors are `{ message }`. */
import { recordTokenUse, resolveAccessToken, TokenError, type TokenActor } from './access-tokens'
import { prisma } from './db'
import { recordProjectActivity } from './project-activity'

export function v1<P extends Record<string, string> = Record<string, never>>(
  route: string,
  handler: (actor: TokenActor, request: Request, params: P) => Promise<unknown>,
  /** `changes: false` for a POST that only reads, like a read token's SQL. */
  /** A function where the token decides, like SQL: read-only for a read token. */
  options: { changes?: boolean | ((actor: TokenActor) => boolean) } = {}
) {
  return async (request: Request, context?: { params: Promise<P> }): Promise<Response> => {
    let actor: TokenActor | null = null
    const params = ((await context?.params) ?? {}) as P
    let response: Response
    try {
      actor = await resolveAccessToken(request)
      const body = await handler(actor, request, params)
      response = body instanceof Response ? body : Response.json(body, { status: request.method === 'POST' ? 201 : 200 })
    } catch (error) {
      if (error instanceof TokenError) {
        actor ??= error.known ?? null
        response = Response.json({ message: error.message }, { status: error.status })
      } else {
        console.error(`/v1 ${route} failed: ${error instanceof Error ? error.name : 'unknown error'}`)
        response = Response.json({ message: 'Something went wrong' }, { status: 500 })
      }
    }
    if (actor) {
      const changes = (typeof options.changes === 'function' ? options.changes(actor) : options.changes) ?? request.method !== 'GET'
      await recordTokenUse(actor, { method: request.method, route, ...(params.ref ? { project: params.ref.slice(0, 20) } : {}), status: response.status, changes })
      // Here, not per route (specs/018): the CLI and MCP server reach a project only through
      // /v1, never through its own tenant gateway, so nothing else ever records this as use.
      if (params.ref) {
        const row = await prisma.projectRef.findUnique({ where: { ref: params.ref }, select: { projectId: true } }).catch(() => null)
        if (row) await recordProjectActivity(row.projectId)
      }
    }
    return response
  }
}
