import { projectDomainOf } from '@/lib/project-domain'
import { platformBaseDomainOrThrow, writeTenantRouterFile } from '@/lib/tenant-provisioning'
import { slotFromEnv, tenantSlot } from '@/lib/tenant-gateway'
import { syncSharedGateway } from '@/lib/tenant-gateway-apply'

/**
 * Re-derive this tenant's Traefik routers (platform hosts plus any custom domains) and the shared
 * gateway, which must accept the custom Host header on the tenant's listener (#152).
 *
 * Before this, the domain route wrote a separate Traefik file that pointed at a per-project Kong
 * container that the shared-plane layout no longer runs — the domain could never have worked.
 */
export async function applyRouting(
  project: { slug: string; domain: string | null; studioDomain: string | null; envVars: Array<{ key: string; value: string }> }
): Promise<void> {
  const env = Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))
  const slot = slotFromEnv(env)
  if (slot === null) throw new Error('This project has no gateway slot; redeploy it before adding a domain')
  const baseDomain = projectDomainOf(env, platformBaseDomainOrThrow())
  await writeTenantRouterFile({
    slug: project.slug,
    slot: tenantSlot(slot),
    baseDomain,
    customApiDomain: project.domain,
    customStudioDomain: project.studioDomain,
  })
  await syncSharedGateway()
}
