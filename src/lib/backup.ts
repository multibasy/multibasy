import { promises as fs, createWriteStream } from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import { exec, spawn } from 'child_process'
import { promisify } from 'util'
import { prisma } from './db'
import { getBackupsBasePath, getProjectVolumesPath } from './paths'
import { unpackInto } from './safe-archive'
import { startServices, stopServices } from './service-groups'
import { PINNED_SEARCH_PATH } from './pinned-search-path'
import { receiveDump, parseSha256, isGzipArchive } from './backup-upload'
import { filterRestoreList, listingHasEndUsers, listingHasStorageObjects } from './backup-restore-list'
import { publicPermissionsSql } from './public-permissions'
import { guardTableDrops } from './restore-script'
import { CAPTURE_QUERY, manifestPath, readManifest, rolesSql, tenantSql, writeManifest, type OwnObjects } from './own-schemas'

/**
 * Per-project backup and restore.
 *
 * This is the durability story for self-hosted stacks *and* the engine the
 * cloud -> self-hosted migration rides on: "restore a dump into a project" is
 * the same operation whether the dump came from a previous backup of this
 * project or from Supabase Cloud (#99).
 *
 * Backups are written outside `projects/` so they survive a project being
 * deleted or re-provisioned (see getBackupsBasePath).
 */

export const BACKUP_KINDS = ['database', 'storage'] as const
export type BackupKind = (typeof BACKUP_KINDS)[number]

/**
 * Schemas always dumped by default, beside every schema the project made itself (own-schemas.ts): `public`, `auth` (the people who signed up) and
 * `storage` (their uploaded files' bucket/object rows — the file bytes themselves are a separate,
 * `storage`-kind backup of the volume). A restore replays only specific tables' data out of each
 * platform schema (see backup-restore-list.ts); neither schema's DDL/ownership is ever touched.
 */
export const DEFAULT_SCHEMAS = ['public', 'auth', 'storage']

const execAsync = promisify(exec)

/**
 * Platform-managed schemas. Dumping these into a *fresh* project would clash
 * with the roles/objects its own init scripts create, so they are opt-in.
 */
export const PLATFORM_SCHEMAS = ['auth', 'storage', 'realtime', 'supabase_migrations', 'vault']

export interface RetentionPolicy {
  /** How many backups of a kind to keep regardless of age. */
  keep: number
  /** Optionally also drop anything older than this many days. */
  maxAgeDays?: number
}

export const DEFAULT_RETENTION: RetentionPolicy = { keep: 7 }

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

/** `2026-09-10T16:20:30.123Z` -> `20260910T162030Z` (filesystem + sort safe). */
export function backupStamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

export function backupExtension(kind: BackupKind): string {
  return kind === 'database' ? 'dump' : 'tar.gz'
}

/** `<slug>_<kind>_<stamp>.<ext>` — slug first so `ls` groups by project. */
export function backupFileName(slug: string, kind: BackupKind, at: Date): string {
  return `${slug}_${kind}_${backupStamp(at)}.${backupExtension(kind)}`
}

export interface ParsedBackupName {
  slug: string
  kind: BackupKind
  stamp: string
}

export function parseBackupFileName(fileName: string): ParsedBackupName | null {
  const match = fileName.match(/^(.+)_(database|storage)_(\d{8}T\d{6}Z)\.(?:dump|tar\.gz)$/)
  if (!match) return null
  return { slug: match[1], kind: match[2] as BackupKind, stamp: match[3] }
}

/** Absolute directory holding one project's backup artifacts. */
export function backupDirectory(slug: string, base = getBackupsBasePath()): string {
  return path.join(base, slug)
}

/**
 * Which backups a retention policy says to delete.
 *
 * Two independent rules, either of which prunes a backup:
 *  - `keep`: the N most recent per kind are always retained;
 *  - `maxAgeDays` (optional): nothing older than this survives.
 *
 * Input order is not assumed — ordering happens here so callers can pass
 * whatever the database returned.
 */
export function selectBackupsToPrune<
  T extends { id: string; kind: string; createdAt: Date },
>(backups: T[], policy: RetentionPolicy, now: Date = new Date()): T[] {
  const doomed: T[] = []
  const cutoff =
    policy.maxAgeDays === undefined
      ? null
      : new Date(now.getTime() - policy.maxAgeDays * 24 * 60 * 60 * 1000)

  const byKind = new Map<string, T[]>()
  for (const backup of backups) {
    const list = byKind.get(backup.kind) ?? []
    list.push(backup)
    byKind.set(backup.kind, list)
  }

  for (const list of byKind.values()) {
    const sorted = [...list].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
    )
    sorted.forEach((backup, index) => {
      const beyondKeep = index >= policy.keep
      const beyondAge = cutoff !== null && backup.createdAt < cutoff
      if (beyondKeep || beyondAge) {
        doomed.push(backup)
      }
    })
  }

  return doomed
}

export interface BackupJson {
  id: string
  projectId: string
  kind: string
  status: string
  fileName: string
  sizeBytes: number | string | null
  sha256: string | null
  error: string | null
  hasPermissions: boolean
  restoreCount: number
  lastRestoredAt: string | null
  createdAt: string
  completedAt: string | null
}

/** Prisma returns BigInt for sizeBytes, which JSON.stringify refuses. */
export function serializeBackup(row: {
  id: string
  projectId: string
  kind: string
  status: string
  fileName: string
  sizeBytes: bigint | null
  sha256: string | null
  error: string | null
  hasPermissions?: boolean
  restoreCount: number
  lastRestoredAt: Date | null
  createdAt: Date
  completedAt: Date | null
}): BackupJson {
  let size: number | string | null = null
  if (row.sizeBytes !== null) {
    size =
      row.sizeBytes <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(row.sizeBytes)
        : row.sizeBytes.toString()
  }
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    status: row.status,
    fileName: row.fileName,
    sizeBytes: size,
    sha256: row.sha256,
    error: row.error,
    hasPermissions: row.hasPermissions ?? false,
    restoreCount: row.restoreCount,
    lastRestoredAt: row.lastRestoredAt ? row.lastRestoredAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  }
}

/**
 * Guard for restoring a backup into a target project.
 *
 * Restoring over live data is destructive, so it must be asked for explicitly;
 * the common migration path is a *fresh, empty* project.
 */
export function validateRestoreTarget(opts: {
  backupKind: string
  targetStatus: string
  targetPublicTableCount: number
  overwrite: boolean
}): void {
  const { backupKind, targetStatus, targetPublicTableCount, overwrite } = opts

  if (backupKind !== 'database') {
    throw new Error(
      `Only database backups can be restored into a project (got kind "${backupKind}").`
    )
  }
  if (targetStatus !== 'active') {
    throw new Error(
      `Target project must be "active" to restore into it (status is "${targetStatus}").`
    )
  }
  if (targetPublicTableCount > 0 && !overwrite) {
    throw new Error(
      `Target project already has ${targetPublicTableCount} table(s) of its own. ` +
        `Pass overwrite=true to replace its contents deliberately.`
    )
  }
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

interface RunResult {
  code: number
  stderr: string
}

/** Run a command, streaming stdout into a file (binary-safe). */
function pipeToFile(command: string, args: string[], filePath: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // A dump holds every row of a project: readable by the panel's own user only.
    const out = createWriteStream(filePath, { mode: 0o600 })
    let stderr = ''
    const child = spawn(command, args)

    child.stdout.pipe(out)
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('error', (error) => {
      out.destroy()
      reject(error)
    })
    out.on('error', (error) => {
      child.kill()
      reject(error)
    })
    child.on('close', (code) => {
      out.end(() => resolve({ code: code ?? 0, stderr }))
    })
  })
}

/** Run a command and collect its stdout. */
function run(command: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c.toString()))
    child.stderr.on('data', (c) => (stderr += c.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? 0, stdout, stderr }))
  })
}

export function dbContainerName(slug: string): string {
  return `${slug}-db`
}

/**
 * Which database holds a project's data. Projects born before the POSTGRES_DB fix keep it in
 * `postgres`; every project born since keeps it in `supabase_multitenant`. Guessing one of them
 * backs up an empty database and reports success - the dump is valid, it just contains nothing.
 *
 * The running db container is the source of truth (it is what auth and rest actually connect to).
 * The value stored in the panel's own database has been seen to disagree with it.
 */
export function databaseFromContainerEnv(envLines: string[]): string {
  for (const line of envLines) {
    const match = /^POSTGRES_DB=(.+)$/.exec(line.trim())
    if (match && /^[A-Za-z0-9_]+$/.test(match[1])) return match[1]
  }
  return 'postgres'
}

export async function tenantDatabaseName(slug: string): Promise<string> {
  const { code, stdout } = await run('docker', [
    'inspect',
    '--format',
    '{{range .Config.Env}}{{println .}}{{end}}',
    dbContainerName(slug),
  ])
  if (code !== 0) throw new Error(`Could not read the database name of ${slug} (docker inspect exit ${code})`)
  return databaseFromContainerEnv(stdout.split('\n'))
}

/** Tables a restore would replace in the schemas the project made itself. */
async function ownTableCount(slug: string, schemas: string[]): Promise<number> {
  const names = schemas.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ')
  const out = await tenantSql(dbContainerName(slug), await tenantDatabaseName(slug), 'supabase_admin',
    `select count(*) from information_schema.tables where table_type = 'BASE TABLE' and table_schema in (${names}) and table_schema <> 'supabase_migrations'`)
  return Number(out)
}

/** Names of tables the application itself owns in a project's public schema. */
export async function publicTableCount(slug: string): Promise<number> {
  const database = await tenantDatabaseName(slug)
  const { code, stdout } = await run('docker', [
    'exec',
    dbContainerName(slug),
    'psql',
    '-U',
    'postgres',
    '-d',
    database,
    '-tAc',
    "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'",
  ])
  if (code !== 0) throw new Error(`Could not inspect ${slug}: psql exit ${code}`)
  return Number(stdout.trim() || '0')
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const data = await fs.readFile(filePath)
  hash.update(data)
  return hash.digest('hex')
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

/**
 * `pg_dump` a project's database into `backups/<slug>/`.
 *
 * Defaults to the application schema only. Pass `schemas` explicitly (e.g. to
 * include `auth` for a full platform migration) when you know the target
 * expects those objects.
 */
/**
 * A backup that cannot start because of how the project *is*, not because something failed.
 *
 * Distinct from a failed dump so a caller can answer 409 with an instruction ("deploy it first")
 * instead of 500 with a Docker error. The case that produced this: pressing "Back up now" while the
 * project's containers were still being created, which surfaced as
 * `No such container: <slug>-db` — true, and useless to the person reading it.
 */
export class BackupNotReadyError extends Error {
  readonly status = 409

  constructor(message: string) {
    super(message)
    this.name = 'BackupNotReadyError'
  }
}

/** Is a container of that exact name running? */
async function containerIsRunning(name: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`docker ps -q --filter name=^${name}$`, { timeout: 15_000 })
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

export async function createDatabaseBackup(
  project: { id: string; slug: string },
  options: { schemas?: string[] } = {}
): Promise<{ id: string; fileName: string; sizeBytes: number; sha256: string }> {
  const at = new Date()
  const fileName = backupFileName(project.slug, 'database', at)
  const dir = backupDirectory(project.slug)
  const filePath = path.join(dir, fileName)

  await fs.mkdir(dir, { recursive: true })

  // A project that has never been deployed, or is still starting, has no database container to dump
  // from. Say so before creating a backup row: the person can then deploy and retry, instead of
  // reading a Docker error about a container they never asked for.
  const container = dbContainerName(project.slug)
  if (!(await containerIsRunning(container))) {
    throw new BackupNotReadyError(
      `The database of ${project.slug} is not running (no ${container} container). ` +
        'Deploy the project — or wait for the deployment that is in progress — and take the backup again.'
    )
  }

  const row = await prisma.projectBackup.create({
    data: {
      projectId: project.id,
      kind: 'database',
      status: 'running',
      fileName,
      filePath,
    },
  })

  const database = await tenantDatabaseName(project.slug)

  // Without a list of schemas this is the whole project: its own schemas, and beside the dump the
  // roles, owners and grants that a dump does not carry.
  let own: OwnObjects | null = null
  if (!options.schemas) {
    try {
      own = JSON.parse(await tenantSql(container, database, 'supabase_admin', CAPTURE_QUERY)) as OwnObjects
    } catch (error) {
      const message = `Could not read the project's own schemas and roles: ${error instanceof Error ? error.message : error}`
      await prisma.projectBackup.update({ where: { id: row.id }, data: { status: 'failed', error: message.slice(-2000) } })
      throw new Error(message)
    }
  }
  const schemas = options.schemas ?? [...DEFAULT_SCHEMAS, ...own!.schemas]

  const args = [
    'exec',
    ...PINNED_SEARCH_PATH,
    '-i',
    dbContainerName(project.slug),
    'pg_dump',
    '-Fc',
    '--no-owner',
    '--no-acl',
    '-U',
    'supabase_admin',
    '-d',
    database,
  ]
  for (const schema of schemas) {
    // Quoted, so that a name is a name and never a pattern.
    args.push(options.schemas ? `--schema=${schema}` : `--schema="${schema.replace(/"/g, '""')}"`)
  }

  const { code, stderr } = await pipeToFile('docker', args, filePath)

  if (code !== 0) {
    await fs.rm(filePath, { force: true })
    await prisma.projectBackup.update({
      where: { id: row.id },
      data: { status: 'failed', error: stderr.slice(-2000) || `pg_dump exit ${code}` },
    })
    // The container can still vanish between the check and the dump (a deploy in progress
    // recreating it); report that as "not ready" rather than as a dump failure.
    if (/No such container/i.test(stderr)) {
      throw new BackupNotReadyError(
        `The database of ${project.slug} stopped while the backup ran (a deployment may be in ` +
          'progress). Try again once it is running.'
      )
    }
    throw new Error(`pg_dump failed for ${project.slug}: ${stderr.slice(-400)}`)
  }

  const stat = await fs.stat(filePath)
  if (stat.size === 0) {
    await fs.rm(filePath, { force: true })
    await prisma.projectBackup.update({
      where: { id: row.id },
      data: { status: 'failed', error: 'pg_dump produced an empty file' },
    })
    throw new Error(`pg_dump produced an empty dump for ${project.slug}`)
  }

  const sha256 = await sha256File(filePath)
  const hasRoles = !!own && own.schemas.length + own.roles.length + own.statements.length > 0
  try {
    if (own) await writeManifest(filePath, sha256, own)
  } catch (error) {
    // Half a backup is none: not left as running, and not as one that looks complete.
    const message = `Could not save the roles and grants of the backup: ${error instanceof Error ? error.message : error}`
    await fs.rm(filePath, { force: true })
    await prisma.projectBackup.update({ where: { id: row.id }, data: { status: 'failed', error: message.slice(-2000) } })
    throw new Error(message)
  }
  await prisma.projectBackup.update({
    where: { id: row.id },
    data: { status: 'completed', sizeBytes: BigInt(stat.size), sha256, completedAt: new Date(), hasRoles, hasPermissions: !!own?.public },
  })

  return { id: row.id, fileName, sizeBytes: stat.size, sha256 }
}

/**
 * Archive a project's storage volume (bucket objects) into `backups/<slug>/`.
 *
 * The storage volume is a host path bind-mounted into the storage container, so
 * it is archived directly — no exec into a container and no named volume needed.
 */
// The storage service keeps each file's content type in extended attributes; without these flags
// an archive restores files it can no longer serve.
export const XATTRS = ['--xattrs', '--xattrs-include=user.*']

export async function createStorageBackup(project: {
  id: string
  slug: string
}): Promise<{ id: string; fileName: string; sizeBytes: number; sha256: string }> {
  const at = new Date()
  const fileName = backupFileName(project.slug, 'storage', at)
  const dir = backupDirectory(project.slug)
  const filePath = path.join(dir, fileName)
  const volumePath = path.join(
    getBackupsBasePath(),
    '..',
    'projects',
    project.slug,
    'docker',
    'volumes',
    'storage'
  )

  await fs.mkdir(dir, { recursive: true })

  const row = await prisma.projectBackup.create({
    data: {
      projectId: project.id,
      kind: 'storage',
      status: 'running',
      fileName,
      filePath,
    },
  })

  if (!(await fs.stat(volumePath).catch(() => null))) {
    await prisma.projectBackup.update({
      where: { id: row.id },
      data: { status: 'failed', error: `storage volume not found at ${volumePath}` },
    })
    throw new Error(`Storage volume not found for ${project.slug}: ${volumePath}`)
  }

  const { code, stderr } = await run('tar', [...XATTRS, '-czf', filePath, '-C', volumePath, '.'])

  if (code !== 0) {
    await fs.rm(filePath, { force: true })
    await prisma.projectBackup.update({
      where: { id: row.id },
      data: { status: 'failed', error: stderr.slice(-2000) || `tar exit ${code}` },
    })
    throw new Error(`tar failed for ${project.slug}: ${stderr.slice(-400)}`)
  }

  const stat = await fs.stat(filePath)
  const sha256 = await sha256File(filePath)
  await prisma.projectBackup.update({
    where: { id: row.id },
    data: { status: 'completed', sizeBytes: BigInt(stat.size), sha256, completedAt: new Date() },
  })

  return { id: row.id, fileName, sizeBytes: stat.size, sha256 }
}

// ---------------------------------------------------------------------------
// Import (a dump made elsewhere, registered like any other backup)
// ---------------------------------------------------------------------------

export const DEFAULT_IMPORT_MAX_BYTES = 4 * 1024 * 1024 * 1024

/**
 * Register an uploaded `pg_dump -Fc` file as a backup of `project`, so the normal restore path
 * applies unchanged. The file is verified (format, optional sha256) before a row exists.
 */
export async function importDatabaseBackup(
  project: { id: string; slug: string },
  body: ReadableStream<Uint8Array> | null,
  options: { sha256?: string | null; maxBytes?: number } = {}
): Promise<{ id: string; fileName: string; sizeBytes: number; sha256: string }> {
  const expected = parseSha256(options.sha256)
  const dir = backupDirectory(project.slug)
  await fs.mkdir(dir, { recursive: true })
  const fileName = backupFileName(project.slug, 'database', new Date())
  const filePath = path.join(dir, fileName)
  await fs.rm(manifestPath(filePath), { force: true })

  const { sizeBytes, sha256 } = await receiveDump(body, filePath, {
    maxBytes: options.maxBytes ?? DEFAULT_IMPORT_MAX_BYTES,
    expectedSha256: expected,
  })
  const row = await prisma.projectBackup.create({
    data: {
      projectId: project.id,
      kind: 'database',
      status: 'completed',
      fileName,
      filePath,
      sizeBytes: BigInt(sizeBytes),
      sha256,
      completedAt: new Date(),
    },
  })
  return { id: row.id, fileName, sizeBytes, sha256 }
}

/** Register an uploaded `tar czf` archive as a storage backup of `project`, verified the same way. */
export async function importStorageBackup(
  project: { id: string; slug: string },
  body: ReadableStream<Uint8Array> | null,
  options: { sha256?: string | null; maxBytes?: number } = {}
): Promise<{ id: string; fileName: string; sizeBytes: number; sha256: string }> {
  const expected = parseSha256(options.sha256)
  const dir = backupDirectory(project.slug)
  await fs.mkdir(dir, { recursive: true })
  const fileName = backupFileName(project.slug, 'storage', new Date())
  const filePath = path.join(dir, fileName)

  const { sizeBytes, sha256 } = await receiveDump(body, filePath, {
    maxBytes: options.maxBytes ?? DEFAULT_IMPORT_MAX_BYTES,
    expectedSha256: expected,
    isValidFormat: isGzipArchive,
    formatDescription: 'gzip archive (create it with `tar czf`)',
  })
  const row = await prisma.projectBackup.create({
    data: {
      projectId: project.id,
      kind: 'storage',
      status: 'completed',
      fileName,
      filePath,
      sizeBytes: BigInt(sizeBytes),
      sha256,
      completedAt: new Date(),
    },
  })
  return { id: row.id, fileName, sizeBytes, sha256 }
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/** Tables, views, sequences, functions and types of `public` that are not an extension's. */
export const HAND_TO_POSTGRES = `do $$
declare item record;
begin
  for item in
    select format('alter %s %s owner to postgres', case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end, c.oid::regclass) as statement
    from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and c.relowner = 'supabase_admin'::regrole
      and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('e', 'a', 'i'))
    union all
    select format('alter routine %s owner to postgres', p.oid::regprocedure)
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proowner = 'supabase_admin'::regrole
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    union all
    select format('alter type %s owner to postgres', t.oid::regtype)
    from pg_type t
    where t.typnamespace = 'public'::regnamespace and t.typtype in ('e', 'd') and t.typowner = 'supabase_admin'::regrole
      and not exists (select 1 from pg_depend d where d.objid = t.oid and d.deptype = 'e')
  loop
    execute item.statement;
  end loop;
end $$`

/**
 * Restore a database backup into a project.
 *
 * This is the migration primitive: the same call restores a freshly taken
 * backup or a dump exported from Supabase Cloud.
 */
export async function restoreDatabaseBackup(
  backupId: string,
  target: { id: string; slug: string; status: string },
  options: { overwrite?: boolean } = {}
): Promise<{ restoredFrom: string; target: string; tables: number; openTables?: string[] }> {
  const backup = await prisma.projectBackup.findUnique({ where: { id: backupId } })
  if (!backup) throw new Error(`Backup ${backupId} not found`)

  // Read first: a file that was changed stops the restore before anything is touched.
  const own = await readManifest(backup.filePath, await sha256File(backup.filePath))
  if ((!own && backup.hasRoles) || (!own?.public && backup.hasPermissions)) {
    throw new Error(
      `${backup.fileName} was saved with the project's roles and grants, and that file is missing, so nothing was restored. ` +
        'To restore the data without them, download the backup and upload it as an import.'
    )
  }

  const tableCount = (await publicTableCount(target.slug)) + (own?.schemas.length ? await ownTableCount(target.slug, own.schemas) : 0)
  validateRestoreTarget({
    backupKind: backup.kind,
    targetStatus: target.status,
    targetPublicTableCount: tableCount,
    overwrite: options.overwrite ?? false,
  })

  const database = await tenantDatabaseName(target.slug)
  const container = dbContainerName(target.slug)
  const inContainer = '/tmp/smbt-restore.dump'
  const listInContainer = '/tmp/smbt-restore.list'
  const hostList = `${backup.filePath}.restore.list`
  const hostBefore = `${backup.filePath}.restore.before.sql`
  const hostAfter = `${backup.filePath}.restore.after.sql`
  const hostScript = `${backup.filePath}.restore.sql`
  const beforeInContainer = '/tmp/smbt-restore-before.sql'
  const scriptInContainer = '/tmp/smbt-restore.sql'
  const afterInContainer = '/tmp/smbt-restore-after.sql'

  const cp = await run('docker', ['cp', backup.filePath, `${container}:${inContainer}`])
  if (cp.code !== 0) throw new Error(`Could not hand the backup to ${target.slug}: ${cp.stderr.slice(-300)}`)

  try {
    // Replay the project's own schema and the end users, never the auth schema's DDL.
    const listing = await run('docker', ['exec', container, 'pg_restore', '-l', inContainer])
    if (listing.code !== 0) throw new Error(`Not a readable backup: ${listing.stderr.slice(-300)}`)
    const there = await tenantSql(container, database, 'postgres', "select coalesce(json_agg(nspname), '[]') from pg_namespace where nspname !~ '^pg_'")
    await fs.writeFile(hostList, filterRestoreList(listing.stdout, JSON.parse(there) as string[]))
    const cpList = await run('docker', ['cp', hostList, `${container}:${listInContainer}`])
    if (cpList.code !== 0) throw new Error(`Could not hand the restore plan to ${target.slug}: ${cpList.stderr.slice(-300)}`)

    // Checked before the first change: failing later would leave the target's end users deleted.
    if (listingHasStorageObjects(listing.stdout)) {
      const has = await run('docker', [
        'exec', container, 'psql', '-U', 'postgres', '-d', database, '-tAc',
        "select to_regclass('storage.objects') is not null",
      ])
      if (has.code !== 0 || has.stdout.trim() !== 't') {
        throw new Error(`This backup holds Storage data: enable Storage on ${target.slug} first. Nothing was changed.`)
      }
    }

    // The backup's end users and bucket rows replace whoever is there now; loading them next to existing
    // rows would collide on id. CASCADE also clears sessions/tokens, which belonged to those users.
    const wipes: [string, string][] = []
    if (listingHasEndUsers(listing.stdout)) wipes.push(['end users', 'TRUNCATE auth.users, auth.identities CASCADE'])
    if (listingHasStorageObjects(listing.stdout)) wipes.push(['storage rows', 'TRUNCATE storage.buckets, storage.objects CASCADE'])
    // With saved permissions everything below is one transaction, so nothing is ever seen without them.
    const saved = own?.public
    if (!saved) {
      for (const [what, statement] of wipes) {
        const wipe = await run('docker', ['exec', container, 'psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-c', statement])
        if (wipe.code !== 0) throw new Error(`Could not clear the ${what} of ${target.slug}: ${wipe.stderr.slice(-300)}`)
      }
    }

    // As `postgres`, which is what the SQL editor runs as and not a superuser: a dump may be an upload,
    // and a superuser would let it run programs in the database's container. Tables an older Studio
    // made belong to supabase_admin, so --clean could not replace them; they are handed over first.
    // The dump carries no owners (--no-owner), and default privileges in public re-grant
    // anon/authenticated/service_role on what it creates.
    const handOver = await run('docker', [
      'exec', ...PINNED_SEARCH_PATH, container, 'psql', '-U', 'supabase_admin', '-d', database, '-v', 'ON_ERROR_STOP=1', '-c', HAND_TO_POSTGRES,
    ])
    if (handOver.code !== 0) throw new Error(`Could not prepare ${target.slug} for the restore: ${handOver.stderr.slice(-300)}`)
    // Before the dump: its policies name the roles, its columns may need the extensions.
    if (own) {
      await tenantSql(container, database, 'postgres', rolesSql(own)).catch((error: Error) => {
        throw new Error(`Could not create the roles of ${backup.fileName} in ${target.slug}: ${error.message}`)
      })
    }
    const statements = own?.statements.map((st) => `${st};`).join('\n') ?? ''
    if (saved) {
      await fs.writeFile(hostBefore, wipes.map(([, statement]) => `${statement};`).join('\n'), { mode: 0o600 })
      await fs.writeFile(hostAfter, `${statements}\n${publicPermissionsSql(saved)}\n`, { mode: 0o600 })
      for (const [from, to] of [[hostBefore, beforeInContainer], [hostAfter, afterInContainer]]) {
        const copied = await run('docker', ['cp', from, `${container}:${to}`])
        if (copied.code !== 0) throw new Error(`Could not hand the restore plan to ${target.slug}: ${copied.stderr.slice(-300)}`)
      }
      // The whole script first: a pg_restore that stops half way must not leave something to commit.
      const script = await run('docker', [
        'exec', container, 'pg_restore', '--no-owner', '--no-acl', '--clean', '--if-exists',
        '-L', listInContainer, '-f', scriptInContainer, inContainer,
      ])
      if (script.code !== 0) throw new Error(`pg_restore failed for ${target.slug}: ${script.stderr.slice(-600)}`)
      // psql knows commands of its own, one of which starts programs. pg_restore fences its script against
      // them with \restrict, and the script runs as nobody, without the container's secrets.
      const out = await run('docker', ['cp', `${container}:${scriptInContainer}`, hostScript])
      if (out.code !== 0) throw new Error(`Could not prepare the restore of ${target.slug}: ${out.stderr.slice(-300)}`)
      await fs.chmod(hostScript, 0o600)
      await fs.writeFile(hostScript, guardTableDrops(await fs.readFile(hostScript, 'utf8')))
      const back = await run('docker', ['cp', hostScript, `${container}:${scriptInContainer}`])
      if (back.code !== 0) throw new Error(`Could not prepare the restore of ${target.slug}: ${back.stderr.slice(-300)}`)
      // Whatever modes this process writes with, nobody has to read them.
      const readable = await run('docker', ['exec', container, 'chmod', '644', beforeInContainer, scriptInContainer, afterInContainer])
      if (readable.code !== 0) throw new Error(`Could not prepare the restore of ${target.slug}: ${readable.stderr.slice(-300)}`)
      const first = await run('docker', ['exec', container, 'grep', '-m1', '-v', '-E', '^(--|$)', scriptInContainer])
      if (!first.stdout.startsWith('\\restrict ')) {
        throw new Error(`This database image writes restore scripts without \\restrict: update ${target.slug}. Nothing was changed.`)
      }
      const restore = await run('docker', [
        'exec', '-u', 'nobody', ...PINNED_SEARCH_PATH, container,
        'sh', '-c', 'exec env -i PATH="$PATH" PGPORT="${PGPORT:-5432}" PGOPTIONS="$PGOPTIONS" psql "$@"', 'psql',
        '-X', '-h', '127.0.0.1', '-q', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1',
        '--single-transaction', '-o', '/dev/null', '-f', beforeInContainer, '-f', scriptInContainer, '-f', afterInContainer,
      ])
      if (restore.code !== 0) {
        throw new Error(`Nothing of ${backup.fileName} was restored into ${target.slug}: ${restore.stderr.slice(-600)}`)
      }
    } else {
      const restore = await run('docker', [
        'exec', container, 'pg_restore', '-U', 'postgres', '-d', database,
        '--no-owner', '--no-acl', '--clean', '--if-exists', '--single-transaction',
        '-L', listInContainer, inContainer,
      ])
      if (restore.code !== 0) {
        throw new Error(`pg_restore failed for ${target.slug}: ${restore.stderr.slice(-600)}`)
      }
      if (statements) {
        await tenantSql(container, database, 'postgres', statements).catch((error: Error) => {
          throw new Error(`The data of ${backup.fileName} is in ${target.slug}, but its owners and grants are not: ${error.message}`)
        })
      }
    }
  } finally {
    for (const file of [hostList, hostBefore, hostAfter, hostScript]) await fs.rm(file, { force: true })
    await run('docker', ['exec', container, 'rm', '-f', inContainer, listInContainer, beforeInContainer, scriptInContainer, afterInContainer]).catch(() => undefined)
  }

  await prisma.projectBackup.update({
    where: { id: backup.id },
    data: { restoreCount: { increment: 1 }, lastRestoredAt: new Date() },
  })

  return {
    restoredFrom: backup.fileName,
    target: target.slug,
    tables: await publicTableCount(target.slug),
    ...(own?.public ? {} : { openTables: await openPublicTables(container, database) }),
  }
}

/**
 * What a visitor or a signed-in user reaches in `public` with no row level security in the way: tables
 * without it, and views that run with their owner's rights (all but security_invoker ones).
 */
async function openPublicTables(container: string, database: string): Promise<string[]> {
  const found = await tenantSql(container, database, 'postgres', `
    select coalesce(json_agg(c.oid::regclass::text order by 1), '[]') from pg_class c
    where c.relnamespace = 'public'::regnamespace
      and (c.relkind in ('m', 'f') or (c.relkind in ('r', 'p') and not c.relrowsecurity)
        or (c.relkind = 'v' and not coalesce(c.reloptions::text[] && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1', 'security_invoker=yes'], false)))
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
      and exists (select 1 from unnest(array['anon', 'authenticated']) r
        where has_table_privilege(r, c.oid, 'select, insert, update, delete') or has_any_column_privilege(r, c.oid, 'select, insert, update'))`)
  return JSON.parse(found) as string[]
}

/**
 * Restore a `storage`-kind backup (the tar of a project's bucket files) into a target project's
 * own storage volume. The storage service reads files straight off disk per request, so no
 * container restart is needed for them to appear — only the `storage.objects` database rows
 * (restored separately, as part of a database backup/restore) make the gateway aware of them.
 */
/**
 * Decide which directory under the bucket root must be renamed to the target's slug.
 *
 * Pure, so the refusal is testable: exactly one tenant directory that is not the target can be
 * rebased; the target's own directory already present means nothing to do; anything else is
 * ambiguous and a restore must fail rather than guess.
 */
export function tenantDirectoryPlan(
  directories: string[],
  targetSlug: string
): { rebaseFrom: string | null } | { ambiguous: true; directories: string[] } {
  if (directories.includes(targetSlug)) return { rebaseFrom: null }
  if (directories.length === 1) return { rebaseFrom: directories[0] }
  return { ambiguous: true, directories }
}

async function rebaseRestoredTenantDirectory(
  volumePath: string,
  target: { id: string; slug: string }
): Promise<void> {
  const bucketRow = await prisma.projectEnvVar.findFirst({
    where: { projectId: target.id, key: 'GLOBAL_S3_BUCKET' },
    select: { value: true },
  })
  const bucket = bucketRow?.value?.trim() || 'stub'
  // A setting of the project, used here as a folder name.
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(bucket)) throw new Error(`Storage restore: "${bucket}" is not a bucket folder name`)
  const bucketRoot = path.join(volumePath, bucket)

  let entries: string[]
  try {
    const dirents = await fs.readdir(bucketRoot, { withFileTypes: true })
    entries = dirents.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return // No object files in the archive (metadata-only backup): nothing to rebase.
  }

  const plan = tenantDirectoryPlan(entries, target.slug)
  if ('ambiguous' in plan) {
    throw new Error(
      `Storage restore: cannot tell which tenant directory to restore into ${target.slug}. ` +
        `Found ${plan.directories.join(', ')} under ${bucketRoot}.`
    )
  }
  if (plan.rebaseFrom) {
    await fs.rename(path.join(bucketRoot, plan.rebaseFrom), path.join(bucketRoot, target.slug))
  }
}

export async function restoreStorageBackup(
  backupId: string,
  target: { id: string; slug: string }
): Promise<{ restoredFrom: string; target: string; warning?: string }> {
  const backup = await prisma.projectBackup.findUnique({ where: { id: backupId } })
  if (!backup) throw new Error(`Backup ${backupId} not found`)
  if (backup.kind !== 'storage') {
    throw new Error(`Backup ${backupId} is a "${backup.kind}" backup, not storage.`)
  }
  if (backup.status !== 'completed') {
    throw new Error(`Backup is "${backup.status}" and cannot be restored.`)
  }

  const volumes = getProjectVolumesPath(target.slug)
  const volumePath = path.join(volumes, 'storage')
  await fs.mkdir(volumePath, { recursive: true })

  // Between checking a path and moving a file into place there is a moment where nothing holds
  // it: a running storage container, already under somebody's control, could still swap a folder
  // there for a link in that moment (closing that needs more than this). Stopping the one
  // container that writes there removes the only thing that could race us, for the ordinary case
  // of a restore with no such control already in play. Checked first, and started back up after:
  // one a person had already stopped — Storage switched off, say — must stay stopped.
  const wasRunning = (
    await Promise.all(
      ['storage', 'imgproxy'].map(async (service) => ((await containerIsRunning(`${target.slug}-${service}`)) ? service : null))
    )
  ).filter((service): service is string => service !== null)

  let toRestart: string[] = []
  if (wasRunning.length > 0) {
    toRestart = await stopServices(path.dirname(volumes), wasRunning).catch((error) => {
      console.error(`[backup] ${target.slug}: could not stop Storage for the restore: ${error instanceof Error ? error.message : error}`)
      return []
    })
  }

  let warning: string | undefined
  try {
    // The archive preserves the SOURCE's tenant directory (`<bucket>/<source-slug>/...`), but the
    // target's storage service only looks under its own slug. Without this rebase the files are on
    // disk and every download still 500s with ENOENT — found by the #97 verification harness.
    await unpackInto(backup.filePath, volumePath, {
      workIn: volumes,
      tarArgs: [...XATTRS],
      prepare: (folder) => rebaseRestoredTenantDirectory(folder, target),
    })
  } finally {
    if (toRestart.length > 0) {
      await startServices(path.dirname(volumes), toRestart).catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[backup] ${target.slug}: Storage did not start again after the restore: ${message}`)
        warning = `The restore finished, but Storage did not start again (${message.slice(-200)}). Start it from the project's services page.`
      })
    }
  }

  await prisma.projectBackup.update({
    where: { id: backup.id },
    data: { restoreCount: { increment: 1 }, lastRestoredAt: new Date() },
  })

  return { restoredFrom: backup.fileName, target: target.slug, ...(warning ? { warning } : {}) }
}

/** Restore either kind of backup into a target project — the one entry point the routes call. */
export async function restoreBackup(
  backupId: string,
  target: { id: string; slug: string; status: string },
  options: { overwrite?: boolean } = {}
): Promise<{ restoredFrom: string; target: string; tables?: number; warning?: string }> {
  const backup = await prisma.projectBackup.findUnique({ where: { id: backupId } })
  if (!backup) throw new Error(`Backup ${backupId} not found`)
  if (backup.kind === 'storage') return restoreStorageBackup(backupId, target)
  return restoreDatabaseBackup(backupId, target, options)
}

// ---------------------------------------------------------------------------
// Listing + retention
// ---------------------------------------------------------------------------

export async function listBackups(projectId: string): Promise<BackupJson[]> {
  const rows = await prisma.projectBackup.findMany({
    where: { projectId },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map(serializeBackup)
}

/** Delete artifacts beyond the retention policy. Returns what was removed. */
export async function pruneBackups(
  projectId: string,
  policy: RetentionPolicy = DEFAULT_RETENTION
): Promise<string[]> {
  const rows = await prisma.projectBackup.findMany({
    where: { projectId, status: 'completed' },
    orderBy: { createdAt: 'desc' },
  })

  const filePaths = new Map(rows.map((r) => [r.id, r.filePath]))
  const doomed = selectBackupsToPrune(
    rows.map((r) => ({ id: r.id, kind: r.kind, createdAt: r.createdAt })),
    policy
  )

  for (const backup of doomed) {
    const filePath = filePaths.get(backup.id)
    if (filePath) await Promise.all([fs.rm(filePath, { force: true }), fs.rm(manifestPath(filePath), { force: true })])
    await prisma.projectBackup.delete({ where: { id: backup.id } })
  }

  return doomed.map((b) => b.id)
}

/** Best-effort size of everything stored for a project, in bytes. */
export async function backupFootprint(projectId: string): Promise<number> {
  const rows = await prisma.projectBackup.findMany({
    where: { projectId },
    select: { sizeBytes: true },
  })
  return rows.reduce((total, row) => total + Number(row.sizeBytes ?? 0), 0)
}

/** Load a single backup, scoped to the project it belongs to. */
export async function getBackup(backupId: string, projectId: string) {
  return prisma.projectBackup.findFirst({ where: { id: backupId, projectId } })
}

/** Remove a backup artifact and its record. Returns false if it wasn't there. */
export async function deleteBackup(backupId: string, projectId: string): Promise<boolean> {
  const row = await prisma.projectBackup.findFirst({
    where: { id: backupId, projectId },
  })
  if (!row) return false

  await fs.rm(row.filePath, { force: true })
  await fs.rm(manifestPath(row.filePath), { force: true })
  await prisma.projectBackup.delete({ where: { id: row.id } })
  return true
}
