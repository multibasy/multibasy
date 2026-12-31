/**
 * The PocketBase engine: one small container per project, woken by the proxy and asleep when idle
 * (specs/015-pocketbase-engine). The proxy reads a file written here from the database, so projects
 * keep waking while the panel is down.
 */
import { randomBytes } from 'node:crypto'
import { chown, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { backupDirectory } from '@/lib/backup'
import { prisma } from '@/lib/db'
import { hostInUse } from '@/lib/host-claims'
import { getBackupsBasePath, getMode, getTraefikDynamicPath } from '@/lib/paths'
import { withProjectLock } from '@/lib/project-lock'
import { withinTotalLimit } from '@/lib/account-capacity'
import { guardedStart } from '@/lib/start-guard'
import { run } from '@/lib/shell'
import { parentDomainOf } from '@/lib/parent-domain'
import type { Engine, EngineProject } from '../types'
import * as docker from './docker'
import {
  containerName, freeLabel, HOST_KEY, isLocalHost, platformFrom, publicUrl, ROUTER_SECRET_SETTING, routerConfig, routesFile,
} from './names'
import { sha256Of } from './file-hash'

const platform = () => platformFrom(process.env, getMode() === 'production')

/** Projects held closed while their files are copied or replaced. */
const held = new Set<string>()

/** The domain project hosts hang off; a panel without one serves `<name>.localhost`. */
function baseDomain(): string {
  const explicit = process.env.SMBT_PROJECT_DOMAIN?.trim().toLowerCase()
  if (explicit) return explicit
  try {
    const host = new URL(process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? '').hostname
    return parentDomainOf(host)?.replace(/^\./, '') || 'localhost'
  } catch {
    return 'localhost'
  }
}

async function routerSecret(): Promise<string> {
  const row = await prisma.panelSettings.upsert({
    where: { key: ROUTER_SECRET_SETTING },
    update: {},
    create: { key: ROUTER_SECRET_SETTING, value: randomBytes(32).toString('base64url') },
  })
  return row.value
}

async function rows(without?: string) {
  const projects = await prisma.project.findMany({ where: { engine: 'pocketbase' }, include: { envVars: true } })
  return projects.flatMap((project) => {
    const host = project.envVars.find((row) => row.key === HOST_KEY)?.value
    return host && project.id !== without ? [{ ...project, host }] : []
  })
}

/** Rewrite what the proxy knows. One writer at a time, so an older read never lands last. */
export function syncRoutes(without?: string): Promise<void> {
  return withProjectLock('pocketbase-routes', async () => {
    const { routes } = await docker.prepareStateDirs()
    const target = path.join(routes, 'routes.json')
    await writeFile(`${target}.tmp`, routesFile(await rows(without), await routerSecret(), held), { mode: 0o640 })
    if (process.getuid?.() === 0) await chown(`${target}.tmp`, docker.proxyUser().uid, docker.proxyUser().gid)
    await rename(`${target}.tmp`, target)
  })
}

const routerFile = (slug: string) => path.join(getTraefikDynamicPath(), `${slug}.yml`)

async function syncRouterFile(project: { slug: string; domain: string | null }, host: string): Promise<void> {
  if (isLocalHost(host)) return
  await mkdir(getTraefikDynamicPath(), { recursive: true })
  const hosts = [host, project.domain].filter((value): value is string => Boolean(value))
  await writeFile(routerFile(project.slug), routerConfig({ slug: project.slug, hosts, platform: platform(), routerSecret: await routerSecret() }), { mode: 0o600 })
}

const rowOf = (projectId: string) => prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: { envVars: true } })

async function hostOf(projectId: string): Promise<string> {
  const host = (await rowOf(projectId)).envVars.find((row) => row.key === HOST_KEY)?.value
  if (!host) throw new Error('This project was not created completely; delete it and create it again')
  return host
}

const versionOf = (project: EngineProject) => project.engineVersion ?? docker.DEFAULT_VERSION

/** Make sure the proxy and controller run and know every project. Safe to call at any time. */
export async function reconcile(): Promise<void> {
  await syncRoutes()
  const slugs = (await rows()).map((row) => row.slug)
  if (slugs.length) await docker.ensureRouter(platform(), slugs)
}

/** The memory floor the owner just saved: recreate the controller now, not on its next image update. */
export async function applyMemoryFloorNow(): Promise<void> {
  const slugs = (await rows()).map((row) => row.slug)
  if (slugs.length) await docker.ensureRouter(platform(), slugs, { forceController: true })
}

/** Close the project, run the work on its still files, then put it back as it was. */
async function whileClosed<T>(project: EngineProject, work: () => Promise<T>): Promise<T> {
  const wasRunning = Boolean((await docker.containerState(project.slug))?.running)
  held.add(project.slug)
  try {
    await syncRoutes()
    await docker.stopContainer(project.slug)
    return await work()
  } finally {
    held.delete(project.slug)
    await syncRoutes()
    if (wasRunning && (await docker.containerState(project.slug))) await docker.startAndWait(project.slug)
  }
}

/** Copy the closed project's files into a backup row. Only inside `whileClosed`. */
async function copyNow(project: EngineProject) {
  const fileName = `${project.slug}_pocketbase_${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`
  const directory = backupDirectory(project.slug)
  const filePath = path.join(directory, fileName)
  await mkdir(directory, { recursive: true })
  const row = await prisma.projectBackup.create({ data: { projectId: project.id, kind: 'pocketbase', status: 'running', fileName, filePath } })
  try {
    await docker.archiveVolume(project.slug, await docker.ensureImage(versionOf(project)), filePath)
    const size = (await stat(filePath)).size
    await prisma.projectBackup.update({
      where: { id: row.id },
      data: { status: 'completed', sizeBytes: BigInt(size), sha256: await sha256Of(filePath), completedAt: new Date() },
    })
    return { id: row.id, filePath }
  } catch (error) {
    await rm(filePath, { force: true })
    await prisma.projectBackup.update({ where: { id: row.id }, data: { status: 'failed', error: String(error).slice(-2000) } })
    throw error
  }
}

async function dockerLines(args: string[]): Promise<string[]> {
  const result = await run('docker', args)
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Docker did not answer')
  return `${result.stdout}${result.stderr}`.split('\n').filter(Boolean)
}

export const pocketbaseEngine: Engine = {
  id: 'pocketbase',
  label: 'PocketBase',
  description: 'One small container per project, ready in seconds, asleep when idle.',
  available: true,
  capabilities: new Set(['realtime', 'storage', 'sleep']),
  settingsSections: [],

  versions: async () => [{ id: docker.DEFAULT_VERSION, label: `PocketBase ${docker.DEFAULT_VERSION}`, default: true }],

  async create(input) {
    if (input.version && input.version !== docker.DEFAULT_VERSION) {
      throw new Error(`New projects use PocketBase ${docker.DEFAULT_VERSION}`)
    }
    const owner = await prisma.user.findUniqueOrThrow({ where: { id: input.ownerId }, select: { email: true } })
    const image = await docker.ensureImage(docker.DEFAULT_VERSION)
    // Two projects of one name must not share an address: the later one gets `name-2`.
    const madeRow = await withinTotalLimit(input.ownerId, () =>
      withProjectLock('new-project', async () => {
        const taken = (await prisma.project.findMany({ select: { slug: true } })).map((p) => p.slug.replace(/-\d+$/, ''))
        const label = await freeLabel(input.name, taken, async (candidate) =>
          hostInUse(`${candidate}.${baseDomain()}`, { id: '', slug: '' })
        )
        const project = await prisma.project.create({
          data: {
            name: input.name, slug: `${label}-${Date.now()}`, description: input.description, ownerId: input.ownerId,
            organizationId: input.organizationId, engine: 'pocketbase', engineVersion: docker.DEFAULT_VERSION,
            // Not active, or even provisioning, until its own first start claims a slot for it.
            status: 'stopped',
            // The host is claimed with the row, so nothing else can take it while the project is made.
            envVars: { create: { key: HOST_KEY, value: `${label}.${baseDomain()}` } },
          },
        })
        return { project, label }
      }),
    )
    if (!madeRow.ok) throw new Error(madeRow.error)
    const { project, label } = madeRow.result
    const host = `${label}.${baseDomain()}`
    const password = randomBytes(18).toString('base64url')
    const url = publicUrl(host, platform())
    let startError: string | null = null
    try {
      const started = await guardedStart(
        input.ownerId,
        'pocketbase',
        project.id,
        async () => {
          await docker.createStorage(project.slug)
          await docker.bootstrap(project.slug, image, { accounts: [{ email: owner.email, password }], appName: input.name, appURL: url })
          await docker.createContainer(project.slug, image)
          await docker.startAndWait(project.slug)
          await syncRoutes()
          await docker.ensureRouter(platform(), (await rows()).map((row) => row.slug))
          await syncRouterFile(project, host)
        },
        async () => Boolean((await docker.containerState(project.slug))?.running),
      )
      if (!started.ok) startError = started.error
    } catch (error) {
      startError = error instanceof Error ? error.message : String(error)
    } finally {
      // guardedStart only settles the row's status once `work` is done - after routesFile was
      // last written from the row's status (specs/018), so the route it just wrote may still say
      // paused even where the containers are in fact up (guardedStart marks it active anyway, on
      // a failure that still landed). Refresh it either way, not only on the success path, or a
      // database whose containers came up despite a later failure stays unreachable regardless.
      await syncRoutes().catch((e) => console.error(`[pocketbase] route resync for ${project.slug}:`, e))
    }
    if (startError !== null) {
      // Nothing half-made is left behind.
      await docker.destroy(project.slug, platform()).catch((e) => console.error(`[pocketbase] cleanup of ${project.slug}:`, e))
      await rm(routerFile(project.slug), { force: true })
      await prisma.project.delete({ where: { id: project.id } }).catch(() => undefined)
      await syncRoutes()
      throw new Error(startError)
    }
    return {
      project: { id: project.id, slug: project.slug, name: project.name },
      credentials: [
        { label: 'Admin page', value: `${url}/_/` },
        { label: 'Admin email', value: owner.email },
        { label: 'Admin password', value: password, secret: true },
      ],
    }
  },

  async start(project) {
    try {
      const started = await guardedStart(
        project.ownerId,
        'pocketbase',
        project.id,
        async () => {
          await syncRoutes()
          await docker.ensureRouter(platform(), (await rows()).map((row) => row.slug))
          await docker.startAndWait(project.slug)
        },
        async () => Boolean((await docker.containerState(project.slug))?.running),
      )
      if (!started.ok) throw new Error(started.error)
    } finally {
      // Same reason as create(): the route written during work() may still say paused, even where
      // guardedStart settled the row active anyway because the containers came up despite a later
      // failure. Resync either way, not only when the call as a whole came back ok.
      await syncRoutes().catch((e) => console.error(`[pocketbase] route resync for ${project.slug}:`, e))
    }
  },

  async stop(project) {
    await prisma.project.update({ where: { id: project.id }, data: { status: 'paused' } })
    await syncRoutes()
    await docker.stopContainer(project.slug)
  },

  async delete(project) {
    // Out of the routes first, so nothing wakes what is being removed. Backup files stay, as for
    // every project of this platform.
    await syncRoutes(project.id)
    await docker.destroy(project.slug, platform())
    await rm(routerFile(project.slug), { force: true })
    await prisma.project.delete({ where: { id: project.id } })
  },

  async status(project) {
    if (project.status !== 'active') return 'paused'
    const state = await docker.containerState(project.slug)
    if (!state) return 'failed'
    if (state.running) return 'running'
    return state.oomKilled ? 'failed' : 'sleeping'
  },

  async upgrade(project, version) {
    const target = version ?? docker.DEFAULT_VERSION
    const from = versionOf(project)
    if (target === from) return { upgraded: false, rolledBack: false }
    const next = await docker.ensureImage(target)
    const previous = await docker.ensureImage(from)
    return whileClosed(project, async () => {
      const copy = await copyNow(project)
      await docker.removeContainer(project.slug)
      try {
        await docker.createContainer(project.slug, next)
        await docker.startAndWait(project.slug)
      } catch (error) {
        // The container is about to be removed, so what it said is kept here.
        const said = await dockerLines(['logs', '--tail', '40', containerName(project.slug)]).catch(() => [])
        console.error(`[pocketbase] ${project.slug} did not come up on ${target}, returning to ${from}:`, error, said.join('\n'))
        await docker.removeContainer(project.slug)
        await docker.unpackVolume(project.slug, previous, copy.filePath)
        await docker.createContainer(project.slug, previous)
        return { upgraded: false, rolledBack: true }
      }
      await docker.stopContainer(project.slug)
      await prisma.project.update({ where: { id: project.id }, data: { engineVersion: target } })
      return { upgraded: true, rolledBack: false }
    })
  },

  async backup(project) {
    const copy = await whileClosed(project, () => copyNow(project))
    return { backupId: copy.id }
  },

  async restore(project, backupId) {
    const backup = await prisma.projectBackup.findFirst({ where: { id: backupId, projectId: project.id, kind: 'pocketbase', status: 'completed' } })
    if (!backup) throw new Error('Backup not found')
    // Only a file under the backup folder, unchanged since it was written, replaces a project.
    const file = path.resolve(backup.filePath)
    if (!file.startsWith(path.resolve(getBackupsBasePath()) + path.sep)) throw new Error('Backup not found')
    if (backup.sha256 && (await sha256Of(file)) !== backup.sha256) throw new Error('The backup file has changed; it was not restored')
    const image = await docker.ensureImage(versionOf(project))
    await whileClosed(project, async () => {
      const before = await copyNow(project)
      try {
        await docker.unpackVolume(project.slug, image, file)
        await docker.startAndWait(project.slug)
        await docker.stopContainer(project.slug)
      } catch (error) {
        await docker.stopContainer(project.slug)
        await docker.unpackVolume(project.slug, image, before.filePath)
        throw error
      }
    })
    await prisma.projectBackup.update({ where: { id: backup.id }, data: { restoreCount: { increment: 1 }, lastRestoredAt: new Date() } })
  },

  async logs(project, query) {
    const args = ['logs', '--timestamps', '--tail', String(Math.min(query.tail ?? 200, 5000))]
    if (query.since) args.push('--since', query.since)
    const lines = await dockerLines([...args, containerName(project.slug)])
    return (query.search ? lines.filter((line) => line.includes(query.search!)) : lines).sort()
  },

  async usage(project) {
    const running = (await docker.containerState(project.slug))?.running
    const diskBytes = await docker.dataSize(project.slug, docker.imageFor(versionOf(project)))
    if (!running) return { cpuPercent: 0, memoryBytes: 0, diskBytes }
    const [line] = await dockerLines(['stats', '--no-stream', '--format', '{{.CPUPerc}} {{.MemUsage}}', containerName(project.slug)])
    const [cpu, memory] = line.split(' ')
    const units: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }
    const match = memory.match(/^([\d.]+)(B|KiB|MiB|GiB)$/)
    return { cpuPercent: Number.parseFloat(cpu), memoryBytes: match ? Math.round(Number(match[1]) * units[match[2]]) : null, diskBytes }
  },

  async adminUrl(project) {
    return `${publicUrl(await hostOf(project.id), platform())}/_/`
  },

  async connection(project) {
    const url = publicUrl(await hostOf(project.id), platform())
    return [
      { label: 'API URL', value: url },
      { label: 'Admin page', value: `${url}/_/` },
    ]
  },

  async domainChanged(project) {
    const row = await rowOf(project.id)
    await syncRoutes()
    await syncRouterFile(row, await hostOf(project.id))
  },

  // The idle time is read from the database into the routes; the proxy does the rest, and starts a
  // project that is now set never to sleep.
  async settingsChanged() {
    await reconcile()
  },
}
