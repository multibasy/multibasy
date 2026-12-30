/** Scheduled and vaulted copies for engines whose backup is one archive file per project. */
import { stat } from 'node:fs/promises'

import { DEFAULT_RETENTION, pruneBackups } from '@/lib/backup'
import { projectsDueForBackup } from '@/lib/backup-scheduler'
import { prisma } from '@/lib/db'
import { withProjectLock } from '@/lib/project-lock'
import { engineOf } from './index'
import { DATABASE_STACKS } from './stacks'

const failedAt = new Map<string, number>()

/** Copy every running project whose newest archive is older than the interval. */
export async function backUpOtherEngines(intervalMs: number): Promise<void> {
  const projects = await prisma.project.findMany({ where: { status: 'active', NOT: DATABASE_STACKS } })
  if (projects.length === 0) return
  const latest = await prisma.projectBackup.groupBy({
    by: ['projectId'],
    where: { projectId: { in: projects.map((p) => p.id) }, status: 'completed' },
    _max: { createdAt: true },
  })
  const lastCompleted = new Map(latest.flatMap((row) => (row._max.createdAt ? [[row.projectId, row._max.createdAt.getTime()]] : [])))
  for (const due of projectsDueForBackup({ projects, lastCompleted, lastFailed: failedAt, now: Date.now(), intervalMs })) {
    const project = projects.find((p) => p.id === due.id)!
    try {
      await withProjectLock(project.id, () => engineOf(project).backup(project))
      failedAt.delete(project.id)
      await pruneBackups(project.id, DEFAULT_RETENTION)
      console.log(`[backup-scheduler] ${project.slug}: copied`)
    } catch (error) {
      failedAt.set(project.id, Date.now())
      console.error(`[backup-scheduler] ${project.slug} failed: ${error instanceof Error ? error.message : error}`)
    }
  }
}
