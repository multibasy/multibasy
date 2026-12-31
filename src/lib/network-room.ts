/**
 * A Docker host can make only so many networks (about 31 with the default address pools), and a
 * Supabase project needs two. Docker does not say how many are left, so they are made and removed.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'

const run = promisify(execFile)
const PROBE = 'multibasy-room-'
const FULL = /predefined address pools|fully subnetted|non-overlapping IPv4 address pool/i

/** A panel stopped half way through a count leaves its empty networks behind. */
export async function removeLeftoverProbes(): Promise<void> {
  const list = await run('docker', ['network', 'ls', '--filter', `name=${PROBE}`, '--format', '{{.Name}}'], { timeout: 15_000 }).catch(() => null)
  for (const name of (list?.stdout ?? '').split('\n').map((line) => line.trim())) {
    // The filter matches anywhere in a name.
    if (!name.startsWith(PROBE)) continue
    const used = await run('docker', ['network', 'inspect', '--format', '{{len .Containers}}', name], { timeout: 15_000 }).catch(() => null)
    if (used?.stdout.trim() === '0') await run('docker', ['network', 'rm', name], { timeout: 15_000 }).catch(() => {})
  }
}

export const NO_ROOM_TEXT =
  'Docker on this server has no free network. Add "default-address-pools" to /etc/docker/daemon.json and restart Docker (the steps are in docs/SELF-HOSTING.md, "Networks").'

/** How many of `wanted` networks can be made now; null when that cannot be found out. */
export async function freeNetworks(wanted: number): Promise<number | null> {
  const made: string[] = []
  const id = randomBytes(4).toString('hex')
  try {
    while (made.length < wanted) {
      const name = `${PROBE}${id}-${made.length}`
      await run('docker', ['network', 'create', name], { timeout: 15_000 })
      made.push(name)
    }
    return made.length
  } catch (error) {
    const text = `${(error as { stderr?: string }).stderr ?? ''} ${error instanceof Error ? error.message : error}`
    return FULL.test(text) ? made.length : null
  } finally {
    for (const name of made) await run('docker', ['network', 'rm', name], { timeout: 15_000 }).catch(() => {})
  }
}

const holder = globalThis as unknown as { multibasyNotSeparated?: string[] }
/** Projects the last pass left on the older layout, for the administrator to see. */
export const notSeparated = (): string[] => holder.multibasyNotSeparated ?? []
export const setNotSeparated = (slugs: string[]): void => {
  holder.multibasyNotSeparated = slugs
}
export const markNotSeparated = (slug: string, left: boolean): void =>
  setNotSeparated([...notSeparated().filter((other) => other !== slug), ...(left ? [slug] : [])])
