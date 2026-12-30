/**
 * The master database stack (docker-compose.yml, docs/adr/0002-system-db.md). It is not a project:
 * no row in `projects`, so nothing that acts on projects can reach it. What the panel does know is
 * where its Studio is, and that only the platform owner may open it.
 */
import { platformBaseDomain } from './tenant-gateway'

export const MASTER_SLUG = 'multibasy-system'

/** Set by the stack's init service; empty on an installation without the stack. */
export function masterStudioUrl(env: Record<string, string | undefined> = process.env): string | null {
  return env.MASTER_STUDIO_URL?.trim() || null
}

export function masterStudioHost(env: Record<string, string | undefined> = process.env): string | null {
  if (!masterStudioUrl(env)) return null
  const domain = env.SMBT_PROJECT_DOMAIN?.trim() || platformBaseDomain(env.AUTH_URL ?? env.NEXTAUTH_URL)
  return domain ? `${MASTER_SLUG}-studio.${domain}` : null
}
