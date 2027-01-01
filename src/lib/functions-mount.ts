/**
 * Projects made before the functions folder was mounted read-only: rewrite their compose file and
 * recreate the one container. The container itself is asked, so a stopped one is not missed and a
 * done one is left alone.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { ensureFunctionsReadOnly } from './compose'
import { composeEnv } from './compose-env'
import { prisma } from './db'
import { tenantContainerName } from './gateway'
import { getProjectsBasePath } from './paths'
import { withProjectLock } from './project-lock'

const run = promisify(execFile)

/** 'no container', or whether it can write the folder and whether it runs. */
async function mountOf(container: string): Promise<{ writable: boolean; running: boolean } | null> {
  const format = '{{.State.Running}} {{range .Mounts}}{{if eq .Destination "/home/deno/functions"}}{{.RW}}{{end}}{{end}}'
  try {
    const [running, writable] = (await run('docker', ['inspect', '--format', format, container], { timeout: 10_000 })).stdout.trim().split(' ')
    return { running: running === 'true', writable: writable === 'true' }
  } catch {
    return null
  }
}

export async function mountFunctionsReadOnly(slug: string): Promise<'recreated' | 'written' | 'unchanged'> {
  const dir = path.join(getProjectsBasePath(), slug, 'docker')
  const file = path.join(dir, 'docker-compose.yml')
  const before = await fs.readFile(file, 'utf8').catch(() => null)
  if (before === null) return 'unchanged'
  const after = ensureFunctionsReadOnly(before)
  if (after !== before) await fs.writeFile(file, after)

  const mount = await mountOf(tenantContainerName(slug, 'functions'))
  if (!mount?.writable) return after === before ? 'unchanged' : 'written'
  // A stopped container keeps its old mounts when started again, so it is replaced too.
  const how = mount.running ? ['-d'] : ['--no-start']
  await run('docker', ['compose', 'up', ...how, '--no-deps', 'functions'], { cwd: dir, env: await composeEnv(dir), timeout: 180_000 })
  if ((await mountOf(tenantContainerName(slug, 'functions')))?.writable) throw new Error('the functions folder is still writable')
  return 'recreated'
}

export async function mountAllFunctionsReadOnly(): Promise<void> {
  const projects = await prisma.project.findMany({ where: { engine: 'supabase', status: { not: 'deleted' } }, select: { id: true, slug: true } })
  for (const project of projects) {
    try {
      const done = await withProjectLock(project.id, () => mountFunctionsReadOnly(project.slug))
      if (done !== 'unchanged') console.log(`[functions] ${project.slug}: functions folder now read-only (${done})`)
    } catch (error) {
      console.error(`[functions] ${project.slug}: the functions folder could not be made read-only: ${error instanceof Error ? error.message : error}`)
    }
  }
}
