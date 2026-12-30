/**
 * The address of this server that project gateways are published on, reachable from containers only.
 * 10.0.2.1 is the gateway of the usual Docker network layout; set INTERNAL_ADDRESS where it differs.
 */
export function internalAddress(env: Record<string, string | undefined> = process.env): string {
  return env.INTERNAL_ADDRESS?.trim() || env.HOST_GATEWAY?.trim() || '10.0.2.1'
}
