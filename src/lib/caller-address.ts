/**
 * The caller's real address, as the router in front (Traefik) actually saw it - never a header a
 * client could forge on its own. Traefik appends the connecting peer's own address as the last
 * entry of `X-Forwarded-For`; anything earlier in that header was written by the client itself and
 * is not trustworthy. Shared by every rate limit that needs "who is really calling": the
 * Management API's own token rate limit (access-tokens.ts) and self-registration's (signup.ts).
 */
export function callerAddress(request: Request): string {
  return request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown'
}
