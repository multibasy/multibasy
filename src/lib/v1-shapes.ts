/** Panel rows in the shape api.supabase.com answers with, as far as the CLI and MCP server read it. */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { tenantContainerName } from './gateway'
import { getProjectsBasePath } from './paths'
import { projectDomainOf } from './project-domain'
import { platformBaseDomainOrThrow } from './tenant-provisioning'

const run = promisify(execFile)

/** `17.6.1.136` and `17` out of a `supabase/postgres` image name. */
export function postgresVersionOf(text: string): { version: string; engine: string } | null {
  const found = /supabase\/postgres:((\d+)(?:\.\d+)*)/.exec(text)
  return found ? { version: found[1], engine: found[2] } : null
}

/**
 * The project's real Postgres: from its database container, or from its compose file while there is
 * none. The CLI picks its tools by it, so nothing is made up when neither says.
 */
export async function databaseVersion(slug: string): Promise<{ version: string; engine: string }> {
  const running = await run('docker', ['inspect', '--format', '{{.Config.Image}}', tenantContainerName(slug, 'db')], { timeout: 10_000 })
    .then((result) => postgresVersionOf(result.stdout))
    .catch(() => null)
  if (running) return running
  const compose = await fs.readFile(path.join(getProjectsBasePath(), slug, 'docker', 'docker-compose.yml'), 'utf8').catch(() => '')
  return postgresVersionOf(compose) ?? { version: '', engine: '' }
}

/** A panel reached by IP or `localhost` has no domain for projects to hang off; the list still answers. */
function fallbackDomain(): string {
  try {
    return platformBaseDomainOrThrow()
  } catch {
    return 'invalid'
  }
}

export async function projectShape(
  project: { id: string; slug: string; name: string; status: string; region: string | null; createdAt: Date; envVars: Array<{ key: string; value: string }> },
  ref: string,
  organization: { id: string; slug: string }
) {
  const env = Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))
  const postgres = await databaseVersion(project.slug)
  return {
    id: ref,
    ref,
    organization_id: organization.id,
    organization_slug: organization.slug,
    name: project.name,
    region: project.region ?? 'local',
    created_at: project.createdAt.toISOString(),
    status: project.status === 'active' ? 'ACTIVE_HEALTHY' : 'INACTIVE',
    // The database has no public address; the field is part of the shape.
    database: { host: `db.${ref}.${projectDomainOf(env, fallbackDomain())}`, version: postgres.version, postgres_engine: postgres.engine, release_channel: 'ga' },
  }
}
