/**
 * Function deploys and secrets for a token, through the same code as the panel's pages.
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { TokenError, tokenAllows, tokenProject, type TokenActor } from './access-tokens'
import { prisma } from './db'
import { deployFiles, EdgeFunctionError, functionFiles, listFunctions, restartFunctionsRuntime, type EdgeFunctionInfo } from './edge-functions'
import { InvalidFunctionSecretError, validateFunctionSecrets } from './function-secrets'
import { tenantContainerName } from './gateway'
import { getProjectsBasePath } from './paths'
import { changeFunctionSecrets } from './project'
import { recreateServices } from './service-groups'
import { envOf } from './v1-project'

const run = promisify(execFile)
const MAX_BODY = 8 * 1024 * 1024

type Env = Record<string, string>
const verifies = (env: Env) => env.FUNCTIONS_VERIFY_JWT === 'true'

const functionsRunning = (slug: string) =>
  run('docker', ['inspect', '--format', '{{.State.Running}}', tenantContainerName(slug, 'functions')], { timeout: 10_000 }).then(
    (result) => result.stdout.trim() === 'true',
    () => false
  )

/** Edge Functions are chosen when a project is made; one made without them cannot get them later. */
export async function whyNoFunctions(slug: string): Promise<string> {
  const compose = await fs.readFile(path.join(getProjectsBasePath(), slug, 'docker', 'docker-compose.yml'), 'utf8').catch(() => '')
  return /^\s+functions:\s*$/m.test(compose)
    ? 'Edge Functions are switched off for this project: switch them on in the panel'
    : 'This project was made without Edge Functions. They are chosen when a project is created and cannot be added later.'
}

export function functionShape(fn: EdgeFunctionInfo, env: Env) {
  const at = Date.parse(fn.updatedAt)
  return {
    id: fn.name,
    slug: fn.name,
    name: fn.name,
    // No version count is kept: the second it was deployed, which only ever grows.
    version: Math.floor(at / 1000),
    status: 'ACTIVE',
    // One setting for the whole project here, not one per function.
    verify_jwt: verifies(env),
    created_at: at,
    updated_at: at,
    entrypoint_path: 'index.ts',
    import_map: false,
  }
}

export async function functionList(actor: TokenActor, ref: string) {
  const project = await tokenProject(actor, ref, 'project:read')
  const env = envOf(project)
  return (await listFunctions(project.slug)).map((fn) => functionShape(fn, env))
}

export async function functionOne(actor: TokenActor, ref: string, name: string) {
  const found = (await functionList(actor, ref)).find((fn) => fn.slug === name)
  if (!found) throw new TokenError('Function not found', 404)
  return found
}

/** The source, as the MCP server reads it. The panel shows source to those who may deploy. */
export async function functionBody(actor: TokenActor, ref: string, name: string): Promise<Response> {
  const project = await tokenProject(actor, ref, 'project:deploy')
  const form = new FormData()
  try {
    for (const file of await functionFiles(project.slug, name)) form.append('file', new File([new Uint8Array(file.content)], file.filename), file.filename)
  } catch (error) {
    if (error instanceof EdgeFunctionError) throw new TokenError(error.message, error.status)
    throw error
  }
  return new Response(form)
}

/**
 * A request for a check of the caller's token that this project does not make, or the other way
 * round, is refused: deploying it anyway would leave a function open that was meant to be closed.
 */
export function assertVerifyJwt(asked: unknown, env: Env): void {
  if (typeof asked !== 'boolean' || asked === verifies(env)) return
  throw new TokenError(
    asked
      ? "This project's functions do not check the caller's token, and that is one setting for all of them. Deploy with verify_jwt off (CLI: --no-verify-jwt, or verify_jwt = false in config.toml), or set FUNCTIONS_VERIFY_JWT=true in the project's environment first."
      : "This project's functions all check the caller's token; it cannot be switched off for one. Deploy with verify_jwt on, or set FUNCTIONS_VERIFY_JWT=false in the project's environment.",
    400
  )
}

async function readForm(request: Request): Promise<FormData> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += chunk.length) > MAX_BODY) throw new TokenError('A function is at most 5 MiB', 413)
    chunks.push(chunk)
  }
  return new Response(Buffer.concat(chunks), { headers: { 'content-type': request.headers.get('content-type') ?? '' } }).formData()
}

export async function deploy(actor: TokenActor, ref: string, request: Request) {
  const project = await tokenProject(actor, ref, 'project:deploy')
  const env = envOf(project)
  const form = await readForm(request).catch((error) => {
    throw error instanceof TokenError ? error : new TokenError('Send the files as multipart/form-data', 400)
  })
  const described = form.get('metadata')
  let metadata: { name?: unknown; verify_jwt?: unknown; entrypoint_path?: unknown } = {}
  if (described !== null) {
    try {
      metadata = JSON.parse(typeof described === 'string' ? described : await described.text())
    } catch {
      throw new TokenError('`metadata` is not JSON', 400)
    }
  }
  const name = new URL(request.url).searchParams.get('slug') ?? String(metadata.name ?? '')
  // Unsaid means "checked" for a new function, as on the hosted platform: a plain first deploy must
  // not end up open because this project does not check. A redeploy that says nothing keeps what is.
  const exists = (await listFunctions(project.slug)).some((fn) => fn.name === name)
  assertVerifyJwt(metadata.verify_jwt ?? (exists ? undefined : true), env)
  if (typeof metadata.entrypoint_path === 'string' && path.posix.basename(metadata.entrypoint_path) !== 'index.ts') {
    throw new TokenError('A function starts at index.ts here; rename the entrypoint', 400)
  }
  const files = await Promise.all(
    form.getAll('file').filter((part): part is File => typeof part !== 'string').map(async (part) => ({ filename: part.name, content: Buffer.from(await part.arrayBuffer()) }))
  )
  if (!(await functionsRunning(project.slug))) throw new TokenError(await whyNoFunctions(project.slug), 409)
  try {
    const fn = await deployFiles(project.slug, name, files)
    // A replaced function may still be held by a running worker; drop them so the new code serves.
    if (fn.replaced) await restartFunctionsRuntime(project.slug)
    return functionShape(fn, env)
  } catch (error) {
    if (error instanceof EdgeFunctionError) throw new TokenError(error.message, error.status)
    throw error
  }
}

/** The CLI's last step when it deploys several: they are live already; this answers with them. */
export async function confirmDeployed(actor: TokenActor, ref: string, body: unknown) {
  await tokenProject(actor, ref, 'project:deploy')
  const names = new Set((Array.isArray(body) ? body : []).map((entry) => String((entry as { slug?: unknown })?.slug ?? '')))
  return { functions: (await functionList(actor, ref)).filter((fn) => names.has(fn.slug)) }
}

// --- Secrets -----------------------------------------------------------------

/** Names, and for a token that may read secrets the SHA-256 the CLI compares with. */
export async function listSecrets(actor: TokenActor, ref: string) {
  const project = await tokenProject(actor, ref, 'project:read')
  const digests = await tokenAllows(actor, 'env:read')
  const rows = await prisma.projectFunctionSecret.findMany({ where: { projectId: project.id }, orderBy: { key: 'asc' } })
  return rows.map((row) => ({ name: row.key, value: digests ? createHash('sha256').update(row.value).digest('hex') : '' }))
}

async function change(actor: TokenActor, ref: string, edit: (now: Record<string, string>) => Record<string, string>) {
  const project = await tokenProject(actor, ref, 'env:write')
  const result = await changeFunctionSecrets(project.id, edit)
  if (!result.success) throw new TokenError(result.error ?? 'The secrets could not be saved', 500)
  // Cloud applies them at once: the functions service is recreated, if it runs.
  if (await functionsRunning(project.slug)) {
    await recreateServices(path.join(getProjectsBasePath(), project.slug, 'docker'), ['functions'])
  }
  return {}
}

export function setSecrets(actor: TokenActor, ref: string, body: unknown) {
  const list = Array.isArray(body) ? (body as Array<{ name?: unknown; value?: unknown }>) : null
  if (!list || list.some((entry) => typeof entry?.name !== 'string' || typeof entry.value !== 'string')) {
    throw new TokenError('Send a list of {name, value}', 400)
  }
  const added = Object.fromEntries(list.map((entry) => [entry.name as string, entry.value as string]))
  try {
    validateFunctionSecrets(added)
  } catch (error) {
    if (error instanceof InvalidFunctionSecretError) throw new TokenError(error.message, 400)
    throw error
  }
  return change(actor, ref, (now) => ({ ...now, ...added }))
}

export function unsetSecrets(actor: TokenActor, ref: string, body: unknown) {
  if (!Array.isArray(body) || body.some((name) => typeof name !== 'string')) throw new TokenError('Send a list of names', 400)
  const gone = new Set(body as string[])
  return change(actor, ref, (now) => Object.fromEntries(Object.entries(now).filter(([name]) => !gone.has(name))))
}
