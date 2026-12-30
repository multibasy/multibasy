/**
 * At start: projects made before refs existed get one, and their API answers on
 * `<ref>.<domain>` too. Only router files the panel already wrote, and only those without the host.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { projectDomainOf } from './project-domain'
import { ensureRefs } from './project-refs'
import { prisma } from './db'
import { refHostFor, slotFromEnv, tenantRouterFileName, tenantSlot } from './tenant-gateway'
import { syncSharedGateway } from './tenant-gateway-apply'
import { platformBaseDomainOrThrow, writeTenantRouterFile } from './tenant-provisioning'
import { getTraefikDynamicPath } from './paths'

export async function publishRefs(): Promise<number> {
  const refs = await ensureRefs()
  const projects = await prisma.project.findMany({
    select: { id: true, slug: true, domain: true, studioDomain: true, envVars: { select: { key: true, value: true } } },
  })
  let written = 0
  for (const project of projects) {
    const env = Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))
    const slot = slotFromEnv(env)
    const ref = refs.get(project.id)
    if (slot === null || !ref) continue
    const content = await fs
      .readFile(path.join(getTraefikDynamicPath(), tenantRouterFileName(project.slug)), 'utf8')
      .catch(() => null)
    if (content === null) continue
    const baseDomain = projectDomainOf(env, platformBaseDomainOrThrow())
    // Written already the way it should be, with the second host or without it.
    if (content.includes(`${ref}.${baseDomain}`) === Boolean(refHostFor(ref, baseDomain))) continue
    await writeTenantRouterFile({
      slug: project.slug,
      slot: tenantSlot(slot),
      baseDomain,
      customApiDomain: project.domain,
      customStudioDomain: project.studioDomain,
    })
    written += 1
  }
  if (written > 0) await syncSharedGateway()
  return written
}
