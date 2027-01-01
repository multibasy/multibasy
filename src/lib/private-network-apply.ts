/**
 * Projects made before the private network: rewrite their compose file and recreate the services that
 * move. The database's service is not named and not touched. One project at a time; when one does not
 * come up healthy it gets its old file back and the next one goes on.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { composeEnv } from './compose-env'
import { ensureExtensionGuard } from './extension-guard'
import { prisma } from './db'
import { tenantContainerName } from './gateway'
import { getProjectsBasePath } from './paths'
import { NO_ROOM_TEXT, freeNetworks, markNotSeparated, removeLeftoverProbes, setNotSeparated } from './network-room'
import { privateNetworkName, separateServices } from './private-network'
import { withProjectLock } from './project-lock'
import { connectTenantNetwork, syncSharedGateway } from './tenant-gateway-apply'

const run = promisify(execFile)
const MOVING = ['studio', 'meta', 'imgproxy', 'storage', 'api-gw']
export const BEFORE_SUFFIX = '.before-separation'

const hasNetwork = (name: string) => run('docker', ['network', 'inspect', name], { timeout: 10_000 }).then(() => true, () => false)

const composeFile = (slug: string) => path.join(getProjectsBasePath(), slug, 'docker', 'docker-compose.yml')

/** Rewrite the file only; used wherever a project is about to be brought up. */
export async function separateComposeFile(slug: string): Promise<boolean> {
  const file = composeFile(slug)
  const before = await fs.readFile(file, 'utf8').catch(() => null)
  if (before === null) return false
  const after = separateServices(before)
  if (after === before) return false
  await fs.copyFile(file, `${file}${BEFORE_SUFFIX}`)
  await fs.writeFile(file, after)
  return true
}

/** A private network this project has, or one Docker can still make. Unknown counts as yes: it is then tried. */
const hasRoomFor = async (slug: string) => (await hasNetwork(privateNetworkName(slug))) || (await freeNetworks(1)) !== 0

/**
 * Before a deploy brings a project up: separate its file, unless there is no network left for it.
 * Then it comes up as it was, and the administrator is told.
 */
export async function separateIfRoom(slug: string): Promise<void> {
  if (await hasRoomFor(slug)) {
    await separateComposeFile(slug)
    markNotSeparated(slug, false)
    return
  }
  console.error(`[separation] ${slug}: NOT separated. ${NO_ROOM_TEXT}`)
  markNotSeparated(slug, true)
}

/** A paused project is separated when it is resumed. It is resumed either way. Call under the project lock. */
export async function separateAtResume(slug: string): Promise<void> {
  try {
    if (!(await hasRoomFor(slug))) throw new Error(NO_ROOM_TEXT)
    await separateProject(slug)
    markNotSeparated(slug, false)
  } catch (error) {
    console.error(`[separation] ${slug}: NOT separated, resumed as it was: ${error instanceof Error ? error.message : error}`)
    markNotSeparated(slug, true)
  }
}

interface State {
  running: boolean
  health: string
  separated: boolean
}

async function stateOf(slug: string, service: string): Promise<State | null> {
  const format = `{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{range $name, $v := .NetworkSettings.Networks}}{{$name}} {{end}}`
  try {
    const [running, health, networks] = (await run('docker', ['inspect', '--format', format, tenantContainerName(slug, service)], { timeout: 10_000 })).stdout.trim().split('|')
    return { running: running === 'true', health, separated: networks.split(' ').includes(privateNetworkName(slug)) }
  } catch {
    return null
  }
}

async function compose(slug: string, args: string[]): Promise<void> {
  await run('docker', ['compose', ...args], { cwd: path.dirname(composeFile(slug)), env: await composeEnv(path.dirname(composeFile(slug))), timeout: 300_000, maxBuffer: 10 * 1024 * 1024 })
}

/** Running ones are replaced and waited for; stopped ones are replaced and left stopped. */
async function recreate(slug: string, running: string[], stopped: string[]): Promise<void> {
  if (running.length) await compose(slug, ['up', '-d', '--no-deps', ...running])
  if (stopped.length) await compose(slug, ['up', '--no-start', '--no-deps', ...stopped])
}

async function waitHealthy(slug: string, services: string[], timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs
  for (;;) {
    const states = await Promise.all(services.map(async (service) => [service, await stateOf(slug, service)] as const))
    const waiting = states.filter(([, s]) => !s?.running || (s.health !== '' && s.health !== 'healthy'))
    if (waiting.length === 0) return
    if (Date.now() > until) throw new Error(`not healthy: ${waiting.map(([name]) => name).join(', ')}`)
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
}

export async function separateProject(slug: string, options: { healthTimeoutMs?: number } = {}): Promise<'separated' | 'unchanged'> {
  const file = composeFile(slug)
  const before = await fs.readFile(file, 'utf8').catch(() => null)
  if (before === null) return 'unchanged'
  const after = separateServices(before)

  const states = new Map<string, State>()
  for (const service of MOVING) {
    const state = await stateOf(slug, service)
    if (state) states.set(service, state)
  }
  if (after === before && [...states.values()].every((s) => s.separated)) return 'unchanged'

  const running = [...states].filter(([, s]) => s.running).map(([name]) => name)
  const stopped = [...states].filter(([, s]) => !s.running).map(([name]) => name)
  if (after !== before) await separateComposeFile(slug)
  try {
    await recreate(slug, running, stopped)
    if (running.length) {
      await connectTenantNetwork(slug)
      await waitHealthy(slug, running, options.healthTimeoutMs ?? 180_000)
    }
    return 'separated'
  } catch (error) {
    if (after !== before) {
      await fs.writeFile(file, before)
      await recreate(slug, running, stopped).catch((again) => console.error(`[separation] ${slug}: the old services did not come back: ${again instanceof Error ? again.message : again}`))
    }
    throw error
  }
}

export async function separateAllProjects(): Promise<{ separated: string[]; failed: string[] }> {
  const projects = await prisma.project.findMany({ where: { engine: 'supabase', status: { not: 'deleted' } }, select: { id: true, slug: true } })
  const separated: string[] = []
  const failed: string[] = []
  // What the pass needs, and what is there. Not known: each project is tried, and goes back alone.
  await removeLeftoverProbes()
  const running = new Set<string>()
  const lacking: string[] = []
  for (const project of projects) {
    if ((await stateOf(project.slug, 'db'))?.running) running.add(project.slug)
    if (!(await hasNetwork(privateNetworkName(project.slug)))) lacking.push(project.slug)
  }
  // Running projects first: a paused one needs its network only when it is resumed.
  const missing = [...lacking.filter((slug) => running.has(slug)), ...lacking.filter((slug) => !running.has(slug))]
  projects.sort((a, b) => Number(running.has(b.slug)) - Number(running.has(a.slug)))
  const free = missing.length ? await freeNetworks(missing.length) : 0
  if (missing.length && free === null) console.warn('[separation] free Docker networks cannot be counted; going on one project at a time')
  const noRoom = new Set(free === null ? [] : missing.slice(free))
  if (noRoom.size) console.error(`[separation] ${noRoom.size} project(s) NOT separated: ${[...noRoom].join(', ')}. ${NO_ROOM_TEXT}`)
  for (const project of projects) {
    // A stopped database gets it when it is next resumed.
    if (running.has(project.slug)) {
      await ensureExtensionGuard(project.slug).catch((error) => {
        failed.push(project.slug)
        console.error(`[extensions] ${project.slug}: the guard was not written: ${error instanceof Error ? error.message : error}`)
      })
    }
    if (noRoom.has(project.slug)) {
      failed.push(project.slug)
      continue
    }
    try {
      if ((await withProjectLock(project.id, () => separateProject(project.slug))) === 'separated') {
        separated.push(project.slug)
        console.log(`[separation] ${project.slug}: services are on their private network`)
      }
    } catch (error) {
      failed.push(project.slug)
      console.error(`[separation] ${project.slug}: NOT separated, left as it was: ${error instanceof Error ? error.message : error}`)
    }
  }
  // Set first: a gateway that does not sync must not leave the administrator with an empty list.
  setNotSeparated([...new Set(failed)])
  // The listeners lose their route to postgres-meta, and the gateway joins the new networks.
  if (projects.length) await syncSharedGateway()
  return { separated, failed }
}
