import { exec } from 'node:child_process'
import { randomBytes } from 'node:crypto'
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

/**
 * The one way to a path below a project's functions folder. Whatever is in that folder is not
 * trusted: a link there could lead a read, write or delete of the panel anywhere the panel can go.
 * So no part of the path may be a link, and missing folders are made one at a time.
 */
export async function functionPath(slug: string, relative: string, options: { folders?: boolean } = {}): Promise<string> {
  const root = functionsDir(slug)
  const parts = relative.split('/').filter(Boolean)
  let at = root
  for (let i = -1; i < parts.length; i++) {
    if (i >= 0) {
      if (parts[i] === '..' || parts[i] === '.') throw new EdgeFunctionError(`"${relative.slice(0, 80)}" is not a path inside the functions folder`)
      at = path.join(at, parts[i])
    }
    let found = await lstatOrNull(at)
    // `folders`: every part before the last is a folder that may be made.
    if (!found && options.folders && i < parts.length - 1) {
      await fs.mkdir(at, { recursive: i < 0 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      found = await lstatOrNull(at)
    }
    if (found?.isSymbolicLink()) {
      throw new EdgeFunctionError(`"${path.relative(root, at) || 'functions'}" is a link. Links are not followed in the functions folder; remove it first.`, 409)
    }
  }
  return at
}

const lstatOrNull = (file: string) =>
  fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  })

/** Replace a file without ever writing through what is already there. */
async function replaceFile(target: string, content: string | Buffer): Promise<void> {
  const tmp = `${target}.tmp-${randomBytes(8).toString('hex')}`
  // `wx`: the name must be new; an existing link under it is an error, not a destination.
  await fs.writeFile(tmp, content, { mode: 0o644, flag: 'wx' })
  await fs.rename(tmp, target)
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
  const dir = await functionPath(slug, '')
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
    try {
      const stat = await fs.lstat(path.join(dir, entry.name, 'index.ts'))
      if (!stat.isFile()) continue
      out.push({ name: entry.name, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size })
    } catch {
      // A folder without index.ts is not a deployable function.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function readFunctionSource(slug: string, name: string): Promise<string> {
  assertFunctionName(name)
  const file = await functionPath(slug, `${name}/index.ts`)
  try {
    return await fs.readFile(file, 'utf8')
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
  const target = await functionPath(slug, `${name}/index.ts`, { folders: true })
  const replaced = (await lstatOrNull(target)) !== null
  await replaceFile(target, source)
  const stat = await fs.lstat(target)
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

  // Refuse before anything is written: the function's folder, then every shared destination.
  const target = await functionPath(slug, name, { folders: true })
  for (const f of planned) if (f.shared) await functionPath(slug, `_shared/${f.file}`)
  const fresh = `.new-${name}-${randomBytes(8).toString('hex')}`
  const root = functionsDir(slug)
  const old = path.join(root, `${fresh}-old`)
  try {
    await fs.mkdir(path.join(root, fresh))
    for (const f of planned) {
      const file = await functionPath(slug, `${f.shared ? '_shared' : fresh}/${f.file}`, { folders: true })
      await replaceFile(file, f.content)
    }
    const replaced = await fs.rename(target, old).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    await fs.rename(path.join(root, fresh), target)
    const stat = await fs.lstat(path.join(target, 'index.ts'))
    return { name, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size, replaced }
  } finally {
    // Removing does not follow links.
    await fs.rm(path.join(root, fresh), { recursive: true, force: true })
    await fs.rm(old, { recursive: true, force: true })
  }
}

/** Every file of one function, as it was deployed. */
export async function functionFiles(slug: string, name: string): Promise<Array<{ filename: string; content: Buffer }>> {
  assertFunctionName(name)
  const base = await functionPath(slug, name)
  const out: Array<{ filename: string; content: Buffer }> = []
  let size = 0
  // Walked here rather than by a recursive readdir: links are neither followed nor returned.
  const walk = async (inside: string) => {
    const entries = await fs.readdir(path.join(base, inside), { withFileTypes: true })
    for (const entry of entries) {
      const relative = inside ? `${inside}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(relative)
      else if (entry.isFile() && out.length < MAX_UPLOAD_FILES) {
        const file = await functionPath(slug, `${name}/${relative}`)
        if ((size += (await fs.lstat(file)).size) > MAX_UPLOAD_BYTES) throw new EdgeFunctionError('This function is larger than 5 MiB', 413)
        out.push({ filename: relative, content: await fs.readFile(file) })
      }
    }
  }
  await walk('').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new EdgeFunctionError(`Function "${name}" does not exist`, 404)
    throw error
  })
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
  const dir = await functionPath(slug, name)
  if (!(await lstatOrNull(await functionPath(slug, `${name}/index.ts`)))) {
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
