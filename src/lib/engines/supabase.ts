/** The Supabase engine: the platform's first, an adapter over the project operations. */
import { createDatabaseBackup, getBackup, restoreBackup } from '@/lib/backup'
import { prisma } from '@/lib/db'
import { createProject, deleteProject, pauseProject, resumeProject } from '@/lib/project'
import { apiUrlFor } from '@/lib/project-endpoints'
import { listProjectServices, readServiceLogs } from '@/lib/project-logs'
import { applyRouting } from '@/lib/project-routing'
import { measureProjectUsage } from '@/lib/project-usage'
import { run } from '@/lib/shell'
import { upgradeProject } from '@/lib/upgrade'
import type { Engine, EngineProject } from './types'

const done = async (work: Promise<{ success: boolean; error?: string }>) => {
  const result = await work
  if (!result.success) throw new Error(result.error ?? 'That did not work')
}

const envOf = async (projectId: string) =>
  Object.fromEntries((await prisma.projectEnvVar.findMany({ where: { projectId } })).map((row) => [row.key, row.value]))

const otherSlugs = async (slug: string) =>
  (await prisma.project.findMany({ select: { slug: true } })).map((p) => p.slug).filter((s) => s !== slug)

export const supabaseEngine: Engine = {
  id: 'supabase',
  label: 'Supabase',
  description: 'Postgres with sign-in, APIs, storage, realtime and functions.',
  available: true,
  capabilities: new Set(['sql', 'studio', 'keys', 'oauth', 'functions', 'realtime', 'storage', 'pitr', 'cron']),
  settingsSections: [],

  versions: async () => [{ id: 'current', label: 'Current', default: true }],

  async create(input) {
    const result = await createProject(input.name, input.ownerId, input.description, {
      ...input.options,
      organizationId: input.organizationId,
    })
    if (!result.success || !result.project) throw new Error(result.error ?? 'Project creation failed')
    return { project: result.project }
  },

  start: (project) => done(resumeProject(project.id)),
  stop: (project) => done(pauseProject(project.id)),
  delete: (project) => done(deleteProject(project.id)),

  async status(project) {
    if (project.status === 'paused') return 'paused'
    const state = await run('docker', ['inspect', '-f', '{{.State.Running}} {{.State.Restarting}}', `${project.slug}-db`])
    if (state.code !== 0) return 'stopped'
    const [running, restarting] = state.stdout.trim().split(' ')
    if (restarting === 'true') return 'failed'
    return running === 'true' ? 'running' : 'stopped'
  },

  async upgrade(project) {
    const result = await upgradeProject(project.slug)
    return { upgraded: result.ok && (result.changes.length > 0 || result.limits), rolledBack: result.rolledBack }
  },

  async backup(project) {
    const created = await createDatabaseBackup(project)
    return { backupId: created.id }
  },

  async restore(project, backupId) {
    if (!(await getBackup(backupId, project.id))) throw new Error('Backup not found')
    await restoreBackup(backupId, project, { overwrite: true })
  },

  async logs(project, query) {
    const services = await listProjectServices(project.slug, await otherSlugs(project.slug))
    const lines = await Promise.all(
      services.map(async (service) =>
        (await readServiceLogs(project.slug, service, query)).map((line) => `${line.at} ${service} ${line.text}`)
      )
    )
    return lines.flat().sort().slice(-(query.tail ?? 200))
  },

  async usage(project) {
    const usage = await measureProjectUsage(project.slug, await otherSlugs(project.slug))
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
    return {
      cpuPercent: sum(usage.containers.map((c) => c.cpuPercent)),
      memoryBytes: sum(usage.containers.map((c) => c.memoryBytes)),
      diskBytes: null,
    }
  },

  async adminUrl(project: EngineProject) {
    const env = await envOf(project.id)
    return env.GW_STUDIO_HOST ? `https://${env.GW_STUDIO_HOST}` : null
  },

  async connection(project) {
    const env = await envOf(project.id)
    const details = [
      { label: 'API URL', value: apiUrlFor(env) ?? '' },
      { label: 'Publishable key', value: env.SUPABASE_PUBLISHABLE_KEY ?? env.ANON_KEY ?? '' },
      { label: 'Secret key', value: env.SUPABASE_SECRET_KEY ?? env.SERVICE_ROLE_KEY ?? '', secret: true },
    ]
    return details.filter((detail) => detail.value)
  },

  settingsChanged: async () => {},

  async domainChanged(project) {
    const row = await prisma.project.findUniqueOrThrow({ where: { id: project.id }, include: { envVars: true } })
    await applyRouting(row)
  },
}
