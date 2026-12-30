import { prisma } from '@/lib/db'
import { getCertificateInfo } from '@/lib/traefik'

/** After this long without a valid certificate, waiting is no longer the advice. */
export const ADDRESS_PATIENCE_MS = 5 * 60_000

export interface ProjectAddress {
  ready: boolean
  host: string | null
  /** Still not ready long after the project was made. */
  failing: boolean
}

/**
 * Any engine: the host the project was given when it was made. Only a TLS handshake, so a sleeping
 * project stays asleep. A project without a public host has nothing to wait for.
 */
export async function projectAddress(projectId: string, now = Date.now()): Promise<ProjectAddress> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { createdAt: true, envVars: { where: { key: { in: ['GW_API_HOST', 'PB_HOST'] } }, select: { value: true } } },
  })
  const host = project?.envVars[0]?.value ?? null
  if (!project || !host || host === 'localhost' || host.endsWith('.localhost')) return { ready: true, host, failing: false }
  const ready = (await getCertificateInfo(host))?.authorized === true
  return { ready, host, failing: !ready && now - project.createdAt.getTime() > ADDRESS_PATIENCE_MS }
}
