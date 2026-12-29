/** Start, stop and delete a project of any engine, for routes that only hold its id. */
import { prisma } from '@/lib/db'
import { withProjectLock } from '@/lib/project-lock'
import { engineOf } from './index'
import type { Engine, EngineProject } from './types'

export type Outcome = { success: true } | { success: false; error: string }

async function onProject(id: string, work: (engine: Engine, project: EngineProject) => Promise<void>): Promise<Outcome> {
  try {
    await withProjectLock(id, async () => {
      const project = await prisma.project.findUnique({
        where: { id },
        select: {
          id: true, slug: true, status: true, engine: true, engineVersion: true, idleMinutes: true,
          domain: true, organizationId: true, ownerId: true,
        },
      })
      if (!project) throw new Error('Project not found')
      await work(engineOf(project), project)
    })
    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'That did not work' }
  }
}

export const removeProject = (id: string) => onProject(id, (engine, project) => engine.delete(project))
export const stopProject = (id: string) => onProject(id, (engine, project) => engine.stop(project))
export const startProject = (id: string) => onProject(id, (engine, project) => engine.start(project))
