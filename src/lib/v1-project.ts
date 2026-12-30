/** The read answers about one project, as the CLI and MCP server read them. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { TokenError } from './access-tokens'
import { tenantContainerName } from './gateway'
import { getProjectsBasePath } from './paths'
import { generateTypes, ReadOnlyLimit } from './readonly-sql'
import { DEFAULT_FILE_SIZE_LIMIT } from './storage-s3'

const run = promisify(execFile)

type Env = Record<string, string>
export const envOf = (project: { envVars: Array<{ key: string; value: string }> }): Env =>
  Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))

interface ApiKey {
  name: string
  api_key: string | null
  id: string
  type: 'legacy' | 'publishable' | 'secret'
  description: string
  secret_jwt_template: null
}

/**
 * The project's keys. The two that pass row level security by are only for a token that may read
 * secrets, and the new-style secret key is shown in full only when asked to `reveal`.
 */
export function apiKeys(env: Env, may: { secrets: boolean }, reveal: boolean): ApiKey[] {
  const key = (name: string, value: string | undefined, id: string, type: ApiKey['type']): ApiKey[] =>
    value ? [{ name, api_key: value, id, type, description: '', secret_jwt_template: null }] : []
  return [
    ...key('anon', env.ANON_KEY, 'anon', 'legacy'),
    ...(may.secrets ? key('service_role', env.SERVICE_ROLE_KEY, 'service_role', 'legacy') : []),
    ...key('default', env.SUPABASE_PUBLISHABLE_KEY, 'publishable', 'publishable'),
    ...(may.secrets ? key('default', env.SUPABASE_SECRET_KEY, 'secret', 'secret') : []).map((entry) =>
      reveal ? entry : { ...entry, api_key: `${entry.api_key!.slice(0, 12)}····` }
    ),
  ]
}

export const storageConfig = (env: Env) => ({
  fileSizeLimit: Number(env.FILE_SIZE_LIMIT || DEFAULT_FILE_SIZE_LIMIT),
  features: { imageTransformation: { enabled: true }, s3Protocol: { enabled: true } },
})

/** The postgres-meta image this project runs: from its container, else from its compose file. */
async function metaImage(slug: string): Promise<string> {
  const running = await run('docker', ['inspect', '--format', '{{.Config.Image}}', tenantContainerName(slug, 'meta')], { timeout: 10_000 })
    .then((result) => result.stdout.trim())
    .catch(() => '')
  if (running) return running
  const compose = await fs.readFile(path.join(getProjectsBasePath(), slug, 'docker', 'docker-compose.yml'), 'utf8').catch(() => '')
  const written = /image:\s*["']?(\S*supabase\/postgres-meta:[\w.-]+)/.exec(compose)?.[1]
  if (!written) throw new TokenError('This project has no type generator', 501)
  return written
}

export async function typescriptTypes(slug: string, env: Env, included: string, signal: AbortSignal): Promise<{ types: string }> {
  const schemas = included.split(',').map((s) => s.trim()).filter(Boolean)
  if (schemas.length > 20 || schemas.some((s) => !/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(s))) {
    throw new TokenError('included_schemas is a list of schema names', 400)
  }
  try {
    const types = await generateTypes(tenantContainerName(slug, 'db'), await metaImage(slug), env.POSTGRES_DB || 'postgres', schemas.length ? schemas : ['public'], {
      port: Number(env.POSTGRES_PORT) || 5432,
      signal,
    })
    return { types }
  } catch (error) {
    if (error instanceof TokenError) throw error
    if (error instanceof ReadOnlyLimit) throw new TokenError(error.message, error.status)
    console.error(`Type generation for ${slug} failed: ${error instanceof Error ? error.name : 'unknown error'}`)
    throw new TokenError('Types could not be generated. Is the project running?', 503)
  }
}
