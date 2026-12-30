import { prisma } from './db'
import { loadOrgAccess } from './access'
import { hasPermission } from './authz'
import { MASTER_SLUG, masterStudioUrl } from './master'

/**
 * May this user open this project's Studio?
 *
 * Studio works with the service key and runs arbitrary SQL, so it needs `db:sql`. A read-only role
 * cannot be given a read-only Studio.
 */
export async function canOpenStudio(userId: string, slug: string): Promise<boolean> {
  // The master database holds everybody's data: the platform owner only, not even a platform admin.
  if (slug === MASTER_SLUG) {
    if (!masterStudioUrl()) return false
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { disabled: true, role: true } })
    return Boolean(user && !user.disabled && user.role === 'owner')
  }
  const [user, project] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { disabled: true } }),
    prisma.project.findUnique({ where: { slug }, select: { ownerId: true, organizationId: true } }),
  ])
  if (!user || user.disabled || !project) return false
  if (!project.organizationId) return project.ownerId === userId
  const access = await loadOrgAccess(userId, project.organizationId)
  return Boolean(access && hasPermission(access.permissions, 'db:sql'))
}
