import { exec } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { getProjectsBasePath } from './paths'

const execAsync = promisify(exec)

/**
 * Edge functions managed from the panel (#149).
 *
 * The edge runtime's `main` router serves `/functions/v1/<name>` by starting a worker for the
 * folder `volumes/functions/<name>` on each request, so deploying is writing that folder and
 * deleting is removing it. No container restart is needed for a new or changed function.
 */

/** Folders that belong to the runtime, not to the user. */
const RESERVED = new Set(['main'])

export const FUNCTION_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/

export class EdgeFunctionError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message)
    this.name = 'EdgeFunctionError'
  }
}

/** Validate a function name: lowercase letters, digits, `-` and `_`, and never a runtime folder. */
export function assertFunctionName(name: unknown): string {
  if (typeof name !== 'string' || !FUNCTION_NAME.test(name)) {
    throw new EdgeFunctionError(
      'Function names use lowercase letters, digits, "-" and "_", start with a letter or digit, and are at most 63 characters'
    )
  }
  if (RESERVED.has(name)) throw new EdgeFunctionError(`"${name}" is reserved by the edge runtime`)
  return name
}

/** Max source size accepted from the panel (one file). */
export const MAX_SOURCE_BYTES = 512 * 1024

export function functionsDir(slug: string): string {
  return path.join(getProjectsBasePath(), slug, 'docker', 'volumes', 'functions')
}

export interface EdgeFunctionInfo {
  name: string
  updatedAt: string
  sizeBytes: number
}

export interface DeployedFunction extends EdgeFunctionInfo {
  /** An earlier version existed, so running workers may still hold it. */
  replaced: boolean
}

export async function listFunctions(slug: string): Promise<EdgeFunctionInfo[]> {
  const dir = functionsDir(slug)
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const out: EdgeFunctionInfo[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || RESERVED.has(entry.name) || !FUNCTION_NAME.test(entry.name)) continue
    const index = path.join(dir, entry.name, 'index.ts')
    try {
      const stat = await fs.stat(index)
      out.push({ name: entry.name, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size })
    } catch {
      // A folder without index.ts is not a deployable function.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function readFunctionSource(slug: string, name: string): Promise<string> {
  assertFunctionName(name)
  try {
    return await fs.readFile(path.join(functionsDir(slug), name, 'index.ts'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new EdgeFunctionError(`Function "${name}" does not exist`, 404)
    }
    throw error
  }
}

/** Write (create or replace) a function's `index.ts`, atomically. */
export async function deployFunction(slug: string, name: string, source: unknown): Promise<DeployedFunction> {
  assertFunctionName(name)
  if (typeof source !== 'string' || source.trim() === '') {
    throw new EdgeFunctionError('`source` must be the non-empty contents of index.ts')
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    throw new EdgeFunctionError(`Function source is larger than ${MAX_SOURCE_BYTES / 1024} KiB`)
  }
  const dir = path.join(functionsDir(slug), name)
  await fs.mkdir(dir, { recursive: true })
  const target = path.join(dir, 'index.ts')
  const replaced = await fs
    .access(target)
    .then(() => true)
    .catch(() => false)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(tmp, source, { mode: 0o644 })
  await fs.rename(tmp, target)
  const stat = await fs.stat(target)
  return { name, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size, replaced }
}

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024
export const MAX_UPLOAD_FILES = 100

/** A path inside a function's folder: plain names joined by `/`, nothing that climbs or hides. */
function plainPath(value: string): string {
  const parts = value.split('/')
  if (value.length > 200 || parts.some((part) => !/^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/.test(part))) {
    throw new EdgeFunctionError(`"${value.slice(0, 80)}" is not a file name this server takes`)
  }
  return value
}

/**
 * Where an uploaded file belongs. The CLI names them from the project root
 * (`supabase/functions/<name>/…`, `supabase/functions/_shared/…`), the MCP server from the
 * function's folder. Anything else is refused.
 */
export function uploadTarget(name: string, filename: string): { shared: boolean; file: string } {
  const fromRoot = filename.startsWith('supabase/functions/')
  const relative = fromRoot ? filename.slice('supabase/functions/'.length) : filename
  if (relative.startsWith('_shared/')) return { shared: true, file: plainPath(relative.slice('_shared/'.length)) }
  if (!fromRoot && relative.startsWith('../_shared/')) return { shared: true, file: plainPath(relative.slice('../_shared/'.length)) }
  if (!fromRoot) return { shared: false, file: plainPath(relative) }
  if (relative.startsWith(`${name}/`)) return { shared: false, file: plainPath(relative.slice(name.length + 1)) }
  throw new EdgeFunctionError(`Only files of "${name}" and of _shared can be deployed; got "${filename.slice(0, 80)}"`)
}

/**
 * Create or replace a function from several files. The new folder is built beside the old one and
 * swapped in; `_shared` files are added to what other functions already share.
 */
export async function deployFiles(slug: string, name: string, files: Array<{ filename: string; content: Buffer }>): Promise<DeployedFunction> {
  assertFunctionName(name)
  if (files.length === 0 || files.length > MAX_UPLOAD_FILES) throw new EdgeFunctionError(`A function is 1 to ${MAX_UPLOAD_FILES} files`)
  if (files.reduce((sum, f) => sum + f.content.length, 0) > MAX_UPLOAD_BYTES) throw new EdgeFunctionError('A function is at most 5 MiB', 413)
  const planned = files.map((f) => ({ ...uploadTarget(name, f.filename), content: f.content }))
  if (!planned.some((f) => !f.shared && f.file === 'index.ts')) throw new EdgeFunctionError('A function starts at index.ts: upload one')

  const root = functionsDir(slug)
  const target = path.join(root, name)
  const fresh = path.join(root, `.new-${name}-${process.pid}-${Date.now()}`)
  const old = `${fresh}-old`
  const write = async (base: string, file: string, content: Buffer) => {
    const full = path.join(base, file)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content, { mode: 0o644 })
  }
  try {
    for (const f of planned) await write(f.shared ? path.join(root, '_shared') : fresh, f.file, f.content)
    const replaced = await fs.rename(target, old).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    await fs.rename(fresh, target)
    const stat = await fs.stat(path.join(target, 'index.ts'))
    return { name, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size, replaced }
  } finally {
    await fs.rm(fresh, { recursive: true, force: true })
    await fs.rm(old, { recursive: true, force: true })
  }
}

/** Every file of one function, as it was deployed. */
export async function functionFiles(slug: string, name: string): Promise<Array<{ filename: string; content: Buffer }>> {
  assertFunctionName(name)
  const base = path.join(functionsDir(slug), name)
  const entries = await fs.readdir(base, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new EdgeFunctionError(`Function "${name}" does not exist`, 404)
    throw error
  })
  const files = entries.filter((entry) => entry.isFile()).slice(0, MAX_UPLOAD_FILES)
  let size = 0
  const out = []
  for (const entry of files) {
    const full = path.join(entry.parentPath, entry.name)
    if ((size += (await fs.stat(full)).size) > MAX_UPLOAD_BYTES) throw new EdgeFunctionError('This function is larger than 5 MiB', 413)
    out.push({ filename: path.relative(base, full), content: await fs.readFile(full) })
  }
  return out.sort((a, b) => a.filename.localeCompare(b.filename))
}

/**
 * Drop every running worker so a replaced or deleted function stops serving its old code.
 *
 * The runtime's `main` router reuses a function's worker for up to a minute (no `forceCreate`),
 * so without this a deleted function keeps answering and a redeploy keeps the old code. A new
 * function needs no restart. Best-effort: a project with the functions service off has nothing
 * to restart.
 */
export async function restartFunctionsRuntime(slug: string): Promise<boolean> {
  const container = `${slug}-edge-functions`
  try {
    await execAsync(`docker restart --time 5 ${container}`, { timeout: 60000 })
  } catch {
    return false
  }
  for (let i = 0; i < 30; i++) {
    try {
      const { stdout } = await execAsync(
        `docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' ${container}`,
        { timeout: 10000 }
      )
      const [status, health] = stdout.trim().split('|')
      if (status === 'running' && (health === 'healthy' || health === 'none')) return true
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return true
}

export async function deleteFunction(slug: string, name: string): Promise<void> {
  assertFunctionName(name)
  const dir = path.join(functionsDir(slug), name)
  try {
    await fs.access(path.join(dir, 'index.ts'))
  } catch {
    throw new EdgeFunctionError(`Function "${name}" does not exist`, 404)
  }
  await fs.rm(dir, { recursive: true, force: true })
}

/**
 * Recent log lines from the project's edge runtime that mention this function.
 * The runtime names the function's folder when it boots a worker and when the worker logs.
 */
export function linesForFunction(log: string, name: string, limit = 50): string[] {
  const needle = new RegExp(`(^|[^a-z0-9_-])${name.replace(/[-]/g, '\\-')}([^a-z0-9_-]|$)`)
  return log
    .split('\n')
    .filter((line) => line.trim() !== '' && needle.test(line))
    .slice(-limit)
}

export async function functionLogs(slug: string, name: string, limit = 50): Promise<string[]> {
  assertFunctionName(name)
  try {
    const { stdout, stderr } = await execAsync(
      `docker logs --tail 2000 --timestamps ${slug}-edge-functions`,
      { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }
    )
    return linesForFunction(`${stdout}\n${stderr}`, name, limit)
  } catch {
    return []
  }
}
