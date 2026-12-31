/** The Docker side: images, the shared proxy and controller, and one container per project. */
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { chmod, chown, mkdir, readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'

import catalogue from '../../../../engines/pocketbase/versions.json'
import { dockerClientEnv } from '@/lib/compose-env'
import { runWithStdin } from '@/lib/exec-stdin'
import { getProjectsBasePath } from '@/lib/paths'
import { withProjectLock } from '@/lib/project-lock'
import { POCKETBASE_CONTAINER_MEMORY_MB, readCapacityFloors } from '@/lib/server-capacity'
import { must, run } from '@/lib/shell'
import { containerName, contentTag, ENGINE_LABEL, INTERNAL_WAKE_PORT, networkName, type Platform, volumeName } from './names'

export const DEFAULT_VERSION: string = catalogue.default
const CATALOGUE: Record<string, { sha256: string }> = catalogue.versions

const HARDENED = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp', '--pids-limit', '128']
export const LIMITS = ['--memory', `${POCKETBASE_CONTAINER_MEMORY_MB}m`, '--memory-swap', `${POCKETBASE_CONTAINER_MEMORY_MB}m`, '--cpus', '0.5']

/** A docker command that must work; the failure says what was being done. */
const cli = (args: string[]) => must(`docker ${args[0]} ${args[1] ?? ''}`.trim(), 'docker', args)

export const sourceDir = () => path.join(process.cwd(), 'engines', 'pocketbase')
/** A host path the proxy mounts: the same inside and outside the panel, like the rest of /data. */
export const stateDir = () => path.join(path.dirname(getProjectsBasePath()), 'shared', 'pocketbase')

/** The proxy does not run as root; a panel that is root hands it its folders. */
export const proxyUser = () => {
  const uid = process.getuid?.() ?? 1000
  return uid === 0 ? { uid: 1000, gid: 1000 } : { uid, gid: process.getgid?.() ?? uid }
}

export async function prepareStateDirs(): Promise<{ routes: string; status: string }> {
  const routes = path.join(stateDir(), 'routes')
  const status = path.join(stateDir(), 'status')
  for (const dir of [routes, status]) {
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o750)
    if (process.getuid?.() === 0) await chown(dir, proxyUser().uid, proxyUser().gid)
  }
  return { routes, status }
}

export interface ProxyStatusEntry { running: boolean; lastActiveAt: string }

/**
 * A fresh, fully-trusted reading never looks old enough that report() (proxy.mjs) could have
 * stopped writing without us noticing - several multiples of its own heartbeat (2 minutes as
 * shipped), well past ordinary tick jitter.
 */
const PROXY_STATUS_STALE_MS = 10 * 60 * 1000

/**
 * Like readProxyStatus, but tells "nothing to report" apart from "this cannot be trusted at all"
 * - a missing or unreadable file, broken JSON, or one old enough that the proxy may no longer be
 * writing it (specs/018: an unreadable or stale reading must never be treated the same as an
 * empty one, or auto-sleep could put a busy project to sleep believing it saw a quiet one). Only
 * auto-sleep uses this; readProxyStatus's own callers can live without the distinction.
 */
export async function readProxyStatusChecked(): Promise<{ entries: Record<string, ProxyStatusEntry>; generatedAt: Date } | null> {
  try {
    const { status } = await prepareStateDirs()
    const raw = await readFile(path.join(status, 'status.json'), 'utf8')
    const parsed = JSON.parse(raw) as { generatedAt?: string; projects?: Record<string, ProxyStatusEntry> }
    if (!parsed.generatedAt || !parsed.projects) return null
    const generatedAt = new Date(parsed.generatedAt)
    if (Number.isNaN(generatedAt.getTime()) || Date.now() - generatedAt.getTime() > PROXY_STATUS_STALE_MS) return null
    return { entries: parsed.projects, generatedAt }
  } catch {
    return null
  }
}

/**
 * The proxy's own idle tracking (`report()` in proxy.mjs), on a filesystem already shared with
 * the panel — no network call needed to read it. Used only to rank which RESTING sibling has gone
 * longest without a request, when freeing a slot for a third wake (specs/018). Missing, unreadable
 * or stale is not an error here: the caller falls back to an arbitrary pick among the same
 * candidates rather than refuse the wake over a file it can live without.
 */
export async function readProxyStatus(): Promise<Record<string, ProxyStatusEntry>> {
  const checked = await readProxyStatusChecked()
  return checked?.entries ?? {}
}

const exists = async (kind: 'image' | 'network' | 'volume' | 'container', name: string) =>
  (await run('docker', [kind, 'inspect', name])).code === 0

export const imageFor = (version: string) => `multibasy-pocketbase:${version}`

export async function ensureImage(version: string): Promise<string> {
  const entry = CATALOGUE[version]
  if (!entry) throw new Error(`PocketBase ${version} is not in the catalogue`)
  const image = imageFor(version)
  if (!(await exists('image', image))) {
    await cli(['build', '-q', '-t', image, '--build-arg', `PB_VERSION=${version}`,
      '--build-arg', `PB_SHA256=${entry.sha256}`, path.join(sourceDir(), 'image')])
  }
  return image
}

async function routerImage(): Promise<string> {
  const dir = path.join(sourceDir(), 'router')
  const files = await Promise.all(['Dockerfile', 'proxy.mjs', 'controller.mjs'].map((f) => readFile(path.join(dir, f), 'utf8')))
  const image = `multibasy-pocketbase-router:${contentTag(files)}`
  if (!(await exists('image', image))) await cli(['build', '-q', '-t', image, dir])
  return image
}

export async function connectNetwork(network: string, container: string): Promise<void> {
  const result = await run('docker', ['network', 'connect', network, container])
  if (result.code !== 0 && !/already exists|already attached/i.test(result.stderr)) {
    throw new Error(`Could not join ${container} to ${network}: ${result.stderr.trim()}`)
  }
}

export const PANEL_NETWORK_ALIAS = 'panel'

/**
 * The panel's own default `http://panel:3000/...` wake URL only resolves once the panel's own
 * container has joined the proxy's `front` network under this alias - nothing at Coolify,
 * Traefik or the host needs to change for that. Docker names a container's hostname after its own
 * short id by default, so the running panel process can be identified by its own `os.hostname()`.
 * A panel not running in Docker (local dev, or a container this did not create) simply has no
 * container by that name to join - not an error, just the case PANEL_WAKE_URL is the override for.
 * Repeated every time the router is ensured, which already runs at panel start (via reconcile())
 * and after every redeploy, so a new panel container is joined again each time it replaces the old.
 */
export async function joinPanelToFront(front: string): Promise<void> {
  const result = await run('docker', ['network', 'connect', '--alias', PANEL_NETWORK_ALIAS, front, hostname()])
  if (result.code !== 0 && !/already exists|already attached/i.test(result.stderr)) {
    console.error(`[pocketbase] panel could not join ${front}: ${result.stderr.trim()}`)
  }
}

const currentImage = async (container: string) =>
  (await run('docker', ['inspect', '-f', '{{.Config.Image}}', container])).stdout.trim()

/**
 * The controller (with the Docker socket, internal network only) and the proxy (published on one
 * host address, no socket). Both restart with the host and need nothing from the panel. A new
 * version of their code replaces them.
 */
export function ensureRouter(platform: Platform, projectSlugs: string[], options: { forceController?: boolean } = {}): Promise<void> {
  return withProjectLock(`${platform.prefix}-router`, async () => {
    const image = await routerImage()
    const { routes, status } = await prepareStateDirs()
    const [front, internal] = [`${platform.prefix}-front`, `${platform.prefix}-ctl`]
    const [proxy, controller] = [`${platform.prefix}-proxy`, `${platform.prefix}-controller`]
    if (!(await exists('network', front))) await cli(['network', 'create', front])
    if (!(await exists('network', internal))) await cli(['network', 'create', '--internal', internal])
    await joinPanelToFront(front)

    if (options.forceController || (await currentImage(controller)) !== image) {
      // The full-server guard (specs/018): the controller has no database access, so the memory
      // floor it applies to a RESTING wake it starts entirely on its own can only reach it this
      // way. Read fresh at every (re)creation, not cached - and the memory floor's own settings
      // route forces a recreation right after writing a new value (forceController), so a change
      // takes effect immediately rather than waiting for the controller's next image update.
      const { memoryFloorGb } = await readCapacityFloors()
      await run('docker', ['rm', '-f', controller])
      await cli(['run', '-d', '--name', controller, '--restart', 'unless-stopped', '--network', internal,
        '--network-alias', 'controller', '--user', '0', '--memory', '64m', ...HARDENED,
        '-v', '/var/run/docker.sock:/var/run/docker.sock', '-e', `MEMORY_FLOOR_GB=${memoryFloorGb}`,
        image, 'node', 'controller.mjs'])
    } else await cli(['start', controller])

    const fresh = (await currentImage(proxy)) !== image
    if (fresh) {
      await run('docker', ['rm', '-f', proxy])
      const user = proxyUser()
      // PANEL_WAKE_URL: only an ASLEEP project's wake ever calls it (specs/018). The panel joins
      // this same `front` network under a fixed alias above, so the proxy reaches it there by
      // default without any setting; PANEL_WAKE_URL stays only as an override, for a panel that
      // runs outside Docker. The panel's own internal-wake-server.ts listens on its own port, not
      // the Next.js one Traefik routes to - a real network boundary instead of telling the two
      // paths apart by headers Next's own server fills in on every request either way.
      const panelWakeUrl = process.env.PANEL_WAKE_URL?.trim() || `http://${PANEL_NETWORK_ALIAS}:${INTERNAL_WAKE_PORT}`
      await cli(['create', '--name', proxy, '--restart', 'unless-stopped', '--network', front,
        '-p', `${platform.bind.address}:${platform.bind.port}:8090`, '--user', `${user.uid}:${user.gid}`,
        '--memory', '128m', ...HARDENED, '-v', `${routes}:/routes:ro`, '-v', `${status}:/status`,
        '-e', 'STATUS_FILE=/status/status.json', '-e', `PANEL_WAKE_URL=${panelWakeUrl}`, image])
      await connectNetwork(internal, proxy)
    }
    for (const slug of projectSlugs) {
      if (await exists('network', networkName(slug))) await connectNetwork(networkName(slug), proxy)
    }
    await cli(['start', proxy])
    await untilListening(proxy)
  })
}

/** `docker start` returns before the process accepts connections. */
async function untilListening(proxy: string): Promise<void> {
  const probe = "fetch('http://127.0.0.1:8090/').then(()=>process.exit(0),()=>process.exit(1))"
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await run('docker', ['exec', proxy, 'node', '-e', probe])).code === 0) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('The project router did not start; see its container logs')
}

const dataMount = (slug: string) => ['-v', `${volumeName(slug)}:/pb/data`]

export async function createStorage(slug: string): Promise<void> {
  await cli(['network', 'create', networkName(slug)])
  await cli(['volume', 'create', volumeName(slug)])
}

/** First admin and settings on an empty volume; the password travels on stdin only. */
export async function bootstrap(slug: string, image: string, input: object): Promise<void> {
  const result = await runWithStdin('docker', ['run', '-i', '--rm', '--network', 'none', ...HARDENED, ...LIMITS, ...dataMount(slug),
    image, '/pb/pocketbase', 'migrate', 'up', '--dir=/pb/data/pb_data', '--migrationsDir=/pb/bootstrap'],
    JSON.stringify(input), { env: dockerClientEnv(process.env), timeoutMs: 120_000 })
  if (result.code !== 0) throw new Error(`The first admin could not be created: ${result.stderr.slice(-400)}`)
}

export async function createContainer(slug: string, image: string): Promise<void> {
  await cli(['create', '--name', containerName(slug), '--label', ENGINE_LABEL, '--label', `multibasy.project=${slug}`,
    '--network', networkName(slug), '--init', ...HARDENED, ...LIMITS, ...dataMount(slug), image])
}

export interface ContainerState {
  running: boolean
  oomKilled: boolean
}

export async function containerState(slug: string): Promise<ContainerState | null> {
  const result = await run('docker', ['inspect', '-f', '{{.State.Running}} {{.State.OOMKilled}}', containerName(slug)])
  if (result.code !== 0) return null
  const [running, oomKilled] = result.stdout.trim().split(' ')
  return { running: running === 'true', oomKilled: oomKilled === 'true' }
}

export async function startAndWait(slug: string, timeoutMs = 60_000): Promise<void> {
  const name = containerName(slug)
  await cli(['start', name])
  const started = Date.now()
  while ((await run('docker', ['exec', name, 'wget', '-q', '-T', '2', '-O', '/dev/null', 'http://127.0.0.1:8090/api/health'])).code !== 0) {
    if (Date.now() - started > timeoutMs || !(await containerState(slug))?.running) {
      throw new Error('PocketBase did not become healthy; see the project logs')
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

export async function stopContainer(slug: string): Promise<void> {
  if ((await containerState(slug))?.running) await cli(['stop', '-t', '10', containerName(slug)])
}

export async function removeContainer(slug: string): Promise<void> {
  if (await containerState(slug)) await cli(['rm', '-f', containerName(slug)])
}

/** Everything a project has in Docker. Missing pieces are fine; a piece that stays is an error. */
export async function destroy(slug: string, platform: Platform): Promise<void> {
  await removeContainer(slug)
  await run('docker', ['network', 'disconnect', '-f', networkName(slug), `${platform.prefix}-proxy`])
  if (await exists('volume', volumeName(slug))) await cli(['volume', 'rm', volumeName(slug)])
  if (await exists('network', networkName(slug))) await cli(['network', 'rm', networkName(slug)])
}

/** The volume of a stopped project as a .tar.gz readable by the panel only. */
export async function archiveVolume(slug: string, image: string, filePath: string): Promise<void> {
  const result = await run('docker', ['run', '--rm', '--network', 'none', ...HARDENED, '-v', `${volumeName(slug)}:/src:ro`,
    image, 'tar', '-czf', '-', '-C', '/src', '.'], { stdoutFile: filePath })
  if (result.code !== 0) throw new Error(`The copy failed: ${result.stderr.slice(-400)}`)
}

/** Replaces the volume's contents with an archive, fed through stdin. */
export function unpackVolume(slug: string, image: string, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['run', '-i', '--rm', '--network', 'none', ...HARDENED, ...dataMount(slug), image,
      'sh', '-c', 'find /pb/data -mindepth 1 -delete && tar -xzf - -C /pb/data'], { env: dockerClientEnv(process.env), stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-400)))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Unpacking the copy failed: ${stderr}`))))
    child.stdin.on('error', () => undefined)
    createReadStream(filePath).on('error', reject).pipe(child.stdin)
  })
}

export async function dataSize(slug: string, image: string): Promise<number | null> {
  const running = (await containerState(slug))?.running
  const result = running
    ? await run('docker', ['exec', containerName(slug), 'du', '-sk', '/pb/data'])
    : await run('docker', ['run', '--rm', '--network', 'none', ...HARDENED, '-v', `${volumeName(slug)}:/pb/data:ro`, image, 'du', '-sk', '/pb/data'])
  const kilobytes = Number.parseInt(result.stdout, 10)
  return result.code === 0 && Number.isFinite(kilobytes) ? kilobytes * 1024 : null
}
