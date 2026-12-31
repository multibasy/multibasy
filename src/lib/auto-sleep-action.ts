/**
 * Puts one project genuinely to sleep (specs/018's ASLEEP, not the owner's own `paused`), so the
 * account-capacity count, `isDormantOnPurpose`, and - for PocketBase - wake-on-request all see
 * "the system put this down", not "the owner did".
 *
 * PocketBase never has this call its own engine's `stop()` (Pause's own primitive): it checks for
 * itself, every time, that the project is already RESTING - the proxy's own, much shorter idle
 * reap already found zero requests in flight and stopped the container on its own, requests and
 * streams judged from its own real memory, not this column - and refuses outright, with no write
 * at all, if it is not (running, or unknown: a Docker error or the container gone). This check is
 * never left to `stillIdle` alone: a caller is free to omit `stillIdle`, or to pass one that never
 * looks at the container, and a genuinely running project's row must still never be touched, even
 * for a moment nothing else observes. Once the write lands, this reclassifies a container that is
 * already down - never one actually serving anything - and checks once more right after, in case
 * a request woke it (entirely on its own, the proxy's own doing, nothing asked of this panel) in
 * the moment between that confirmation and this landing; if so, the write is undone and nothing
 * else runs - no mail, no audit note, as if this pass had never touched it. Supabase is never a
 * candidate yet (auto-sleep-runtime.ts), so its own `stop()` path below is unused for now, kept
 * for when that changes.
 *
 * Locked throughout, so two callers racing (an owner clicking Resume while this runs, or two
 * passes of the same job) cannot step on each other.
 *
 * `stillIdle`, when given, is auto-sleep's own re-check (specs/018, point 6): a pass over many
 * projects can take minutes, so the row this reads inside the lock - last use, schedule, the
 * owner's own limit, and for PocketBase whether it is actually resting right now - may no longer
 * match the snapshot the caller decided from outside it. Checked right before anything is
 * written, under the same lock, so nothing can change again in between.
 */
import type { Project } from '@prisma/client'
import { prisma } from '@/lib/db'
import { withProjectLock } from '@/lib/project-lock'
import { can, engineOf } from '@/lib/engines'
import { syncRoutes } from '@/lib/engines/pocketbase'
import { containerState } from '@/lib/engines/pocketbase/docker'

export async function putProjectToSleep(
  projectId: string,
  stillIdle?: (project: Project) => Promise<boolean>,
): Promise<boolean> {
  return withProjectLock(projectId, async () => {
    const project = await prisma.project.findUnique({ where: { id: projectId } })
    if (!project || project.status !== 'active') return false // already changed under us
    if (stillIdle && !(await stillIdle(project))) return false

    if (project.engine === 'pocketbase') {
      const before = await containerState(project.slug)
      if (!before || before.running) return false // running, or unknown: never write anything
      await prisma.project.update({ where: { id: project.id }, data: { status: 'asleep' } })
      const after = await containerState(project.slug)
      if (!after || after.running) {
        await prisma.project.update({ where: { id: project.id }, data: { status: 'active' } })
        return false
      }
      await syncRoutes()
      return true
    }

    await engineOf(project).stop(project)
    await prisma.project.update({ where: { id: project.id }, data: { status: 'asleep' } })
    if (can(project, 'sleep')) await syncRoutes()
    return true
  })
}
