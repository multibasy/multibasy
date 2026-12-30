/**
 * Deploys a project in the background and remembers how it went, so the page that asked can show
 * progress and the error. Held in memory: after a panel restart a row still marked `provisioning`
 * is reported as interrupted.
 */
import { prisma } from './db'
import { deployProject } from './project'

interface Job {
  running: boolean
  error: string | null
}

const jobs = new Map<string, Job>()

export async function startDeploy(projectId: string): Promise<void> {
  if (jobs.get(projectId)?.running) return
  jobs.set(projectId, { running: true, error: null })
  await prisma.project.update({ where: { id: projectId }, data: { status: 'provisioning' } })
  void deployProject(projectId)
    .then((result) => (result.success ? null : (result.error ?? 'The deploy failed.')))
    .catch((error) => (error instanceof Error ? error.message : String(error)))
    .then(async (error) => {
      if (error === null) return void jobs.delete(projectId)
      jobs.set(projectId, { running: false, error })
      // updateMany: the project may have been deleted meanwhile.
      await prisma.project.updateMany({ where: { id: projectId }, data: { status: 'failed' } })
    })
    .catch((error) => console.error(`[deploy] ${projectId}: ${error instanceof Error ? error.message : error}`))
}

export function deployState(projectId: string, status: string): { running: boolean; error: string | null } {
  const job = jobs.get(projectId)
  if (job?.running) return { running: true, error: null }
  if (job?.error) return { running: false, error: job.error }
  if (status === 'provisioning') return { running: false, error: 'The panel restarted while this was deploying. Press Try again.' }
  if (status === 'failed') return { running: false, error: 'The last deploy failed. Press Try again.' }
  return { running: false, error: null }
}
