/**
 * SQL and migrations of one project, for a token. A read token is served by the read-only role
 * whatever it sends; a full token by `postgres`, unless it asks to only read.
 */
import { TokenError, tokenAllows, tokenProject, type TokenActor } from './access-tokens'
import { tenantContainerName } from './gateway'
import { ReadOnlyLimit, readOnlyQuery, writeQuery, writeSession } from './readonly-sql'
import { envOf } from './v1-project'

async function database(actor: TokenActor, ref: string) {
  const project = await tokenProject(actor, ref, 'db:sql')
  const env = envOf(project)
  return { slug: project.slug, container: tenantContainerName(project.slug, 'db'), name: env.POSTGRES_DB || 'postgres', port: Number(env.POSTGRES_PORT) || 5432 }
}

/** The database's own words go back to the caller who sent the SQL; they are never logged here. */
export function sqlFailure(slug: string, error: unknown): TokenError {
  if (error instanceof TokenError) return error
  if (error instanceof ReadOnlyLimit) return new TokenError(error.message, error.status)
  const sent = error as { code?: unknown; severity?: unknown; message?: string }
  if (typeof sent?.severity === 'string') return new TokenError(`Failed to run sql query: ${sent.severity}: ${sent.code}: ${sent.message}`, 400)
  console.error(`SQL for ${slug} could not be run: ${error instanceof Error ? error.name : 'unknown error'}`)
  return new TokenError('The database could not be reached. Is the project running?', 503)
}

export async function runSql(actor: TokenActor, ref: string, body: unknown, signal: AbortSignal) {
  const { query, parameters, read_only } = (body ?? {}) as { query?: unknown; parameters?: unknown; read_only?: unknown }
  if (typeof query !== 'string' || !query.trim()) throw new TokenError('`query` is the SQL to run', 400)
  if (parameters !== undefined && !Array.isArray(parameters)) throw new TokenError('`parameters` is a list', 400)
  const db = await database(actor, ref)
  const reads = read_only === true || !(await writes(actor))
  const run = reads ? readOnlyQuery : writeQuery
  try {
    return await run(db.container, db.name, query, { port: db.port, signal, values: parameters as unknown[] | undefined })
  } catch (error) {
    throw sqlFailure(db.slug, error)
  }
}

/** A full token whose person may also change the project's secrets and settings writes SQL. */
export const writes = async (actor: TokenActor) => actor.access === 'full' && (await tokenAllows(actor, 'db:sql'))

// --- Migrations: the table the official CLI keeps --------------------------------

const TABLE = `create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key);
alter table supabase_migrations.schema_migrations add column if not exists statements text[];
alter table supabase_migrations.schema_migrations add column if not exists name text;`

export async function listMigrations(actor: TokenActor, ref: string, signal: AbortSignal) {
  const db = await database(actor, ref)
  const options = { port: db.port, signal }
  try {
    const [{ present }] = await readOnlyQuery(db.container, db.name, "select to_regclass('supabase_migrations.schema_migrations') is not null as present", options)
    if (!present) return []
    return await readOnlyQuery(db.container, db.name, 'select version, name from supabase_migrations.schema_migrations order by version', options)
  } catch (error) {
    throw sqlFailure(db.slug, error)
  }
}

export const migrationVersion = (at: Date): string => at.toISOString().replace(/\D/g, '').slice(0, 14)

/** Run a migration and record it, in one transaction: both or neither. */
export async function applyMigration(actor: TokenActor, ref: string, body: unknown, signal: AbortSignal) {
  if (!(await writes(actor))) throw new TokenError('This token may not apply migrations: it is a read token, or its person may no longer', 403)
  const { name, query } = (body ?? {}) as { name?: unknown; query?: unknown }
  if (typeof query !== 'string' || !query.trim()) throw new TokenError('`query` is the SQL of the migration', 400)
  const db = await database(actor, ref)
  try {
    await writeSession(db.container, db.name, { port: db.port, signal }, async (session) => {
      await session.query(TABLE)
      await session.query('BEGIN')
      await session.query(query)
      await session.query('insert into supabase_migrations.schema_migrations (version, name, statements) values ($1, $2, $3)', [
        migrationVersion(new Date()),
        typeof name === 'string' ? name.slice(0, 200) : null,
        [query],
      ])
      await session.query('COMMIT')
    })
  } catch (error) {
    throw sqlFailure(db.slug, error)
  }
  return {}
}
