/**
 * Deploys a project in the background and remembers how it went, so the page that asked can show
 * progress and the error. Held in memory: after a panel restart a row still marked `provisioning`
 * is reported as interrupted.
 */
import { deployProject } from './project'

interface Job {
  running: boolean
  error: string | null
}

const jobs = new Map<string, Job>()

export async function startDeploy(projectId: string): Promise<void> {
  if (jobs.get(projectId)?.running) return
  jobs.set(projectId, { running: true, error: null })
  // guardedStart (inside deployProject) owns every status transition for this row: it claims
  // `provisioning`, then settles the row to `active`, back to a dormant status, or `failed`,
  // according to whether anything actually landed running (specs/018). This job only remembers
  // the message a refusal or failure carries, for deployState to show; it writes no status itself.
  void deployProject(projectId)
    .then((result) => (result.success ? null : (result.error ?? 'The deploy failed.')))
    .catch((error) => (error instanceof Error ? error.message : String(error)))
    .then((error) => {
      if (error === null) return void jobs.delete(projectId)
      jobs.set(projectId, { running: false, error })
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
