/**
 * Puts one project genuinely to sleep (specs/018's ASLEEP, not the owner's own `paused`): stops
 * its containers through the engine's own `stop`, the same low-level primitive Pause already
 * calls, then corrects the status to `asleep` so the account-capacity count, `isDormantOnPurpose`,
 * and - for PocketBase - wake-on-request all see "the system put this down", not "the owner did".
 *
 * For PocketBase, `stop()` writes a transient `paused` into the routes file before this corrects
 * it, so the routes are synced a second time once the real status lands; Supabase has no routes
 * file to resync. Locked, and re-checks the live status under the lock, so two callers racing (an
 * owner clicking Resume while this runs, or two passes of the same job) cannot step on each other.
 */
import { prisma } from '@/lib/db'
import { withProjectLock } from '@/lib/project-lock'
import { can, engineOf } from '@/lib/engines'
import { syncRoutes } from '@/lib/engines/pocketbase'

export async function putProjectToSleep(projectId: string): Promise<boolean> {
  return withProjectLock(projectId, async () => {
    const project = await prisma.project.findUnique({ where: { id: projectId } })
    if (!project || project.status !== 'active') return false // already changed under us

    await engineOf(project).stop(project)
    await prisma.project.update({ where: { id: project.id }, data: { status: 'asleep' } })
    if (can(project, 'sleep')) await syncRoutes()
    return true
  })
}
