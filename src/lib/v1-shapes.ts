/** Panel rows in the shape api.supabase.com answers with, as far as the CLI and MCP server read it. */
import { projectDomainOf } from './project-domain'
import { platformBaseDomainOrThrow } from './tenant-provisioning'

export function projectShape(
  project: { id: string; name: string; status: string; region: string | null; createdAt: Date; envVars: Array<{ key: string; value: string }> },
  ref: string,
  organization: { id: string; slug: string }
) {
  const env = Object.fromEntries(project.envVars.map((row) => [row.key, row.value]))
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
    database: { host: `db.${ref}.${projectDomainOf(env, platformBaseDomainOrThrow())}`, version: '17', postgres_engine: '17', release_channel: 'ga' },
  }
}
