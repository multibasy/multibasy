/**
 * Moves an installation's own data into the master database, from inside the new panel, before it
 * serves anything. The old database is only read. Whatever goes wrong, the panel stays on the old
 * database and keeps working: no way of updating can leave it down because of this step.
 *
 * The state is a few files in /data/system:
 *   master-in-use        the panel's data is in the master database; never fall back to the old one
 *                        (a second copy is kept in /data/shared, so that losing one changes nothing)
 *   return-to-old        written by the operator: copy everything back and run on the old database
 *   migration-failed.txt why the last attempt did not switch
 *   migration.json       what the last copy moved, and how long it took
 *   old-database-at-move.json  what the old database held when it was copied; if it holds something
 *                        else later, somebody went back and worked there, and the panel stops
 *   move-again           written by the operator: copy the old database again, over the master one
 *   keep-master-data     written by the operator: go on with the master one, leave the old as it is
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ident = (name) => `"${String(name).replaceAll('"', '""')}"`
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`

/** What to do, from the files alone and what the two databases hold. */
export function decide({ inUse, returnAsked, masterSaysInUse, oldTables }) {
  if (returnAsked) {
    if (!inUse) return 'stay-old'
    // Without the old database there is nowhere to go back to: refuse before anything changes.
    return oldTables === 0 ? 'refuse-return' : 'return'
  }
  if (inUse) return 'use-master'
  if (masterSaysInUse) return 'mark'
  return oldTables === 0 ? 'fresh' : 'migrate'
}

/** Ends the panel's start: going on would show, or change, data that is out of date. */
export const STALE_EXIT = 3
export class StaleCopy extends Error {}

export const STALE_MESSAGE =
  'the old database has changed since its data was moved into the master database, so the two differ and the panel will not choose. ' +
  'Somebody went back to the release before and worked there. Nothing was changed. Do one of these, then restart the panel: ' +
  'to copy the old database again, replacing what the master database holds, create the file /data/system/move-again; ' +
  'to go on with the master database and leave the old changes behind, create the file /data/system/keep-master-data'

/**
 * The tables and columns to copy from `source` to `target`, as `{ table: [columns] }`. Moving forward,
 * everything the old database holds must have a place; going back, only what the old one knows is
 * copied.
 */
export function plan(source, target, { everything }) {
  const columns = {}
  const missing = []
  for (const [table, names] of Object.entries(everything ? source : target)) {
    const other = (everything ? target : source)[table]
    if (!other) {
      if (everything) missing.push(table)
      continue
    }
    missing.push(...(everything ? names.filter((name) => !other.includes(name)).map((name) => `${table}.${name}`) : []))
    columns[table] = names.filter((name) => other.includes(name))
  }
  if (missing.length) throw new Error(`The new database has no place for: ${missing.join(', ')}`)
  return columns
}

const connection = (db) => ({
  args: ['-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', db.host, '-p', db.port, '-U', db.user, '-d', db.database],
  env: { ...process.env, PGPASSWORD: db.password, PGCONNECT_TIMEOUT: '5' },
})

/** `psql` against one side; the answer is its output. */
function psql(db, commands, { oneTransaction = false } = {}) {
  return new Promise((resolve, reject) => {
    const { args, env } = connection(db)
    const child = spawn('psql', [...args, ...(oneTransaction ? ['-1'] : []), ...commands.flatMap((c) => ['-c', c])], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    let err = ''
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.trim().slice(-400) || `psql exited ${code}`))))
  })
}

/**
 * Runs `work` while holding a lock in the master database, so that of two panels starting at once
 * one moves the data and the other waits. The lock goes with the connection, also on a kill.
 */
export async function withLock(db, work) {
  const { args, env } = connection(db)
  const holder = spawn('psql', args, { env, stdio: ['pipe', 'pipe', 'ignore'] })
  try {
    await new Promise((resolve, reject) => {
      holder.on('error', reject)
      holder.on('close', () => reject(new Error('could not take the lock in the master database')))
      holder.stdout.on('data', (chunk) => String(chunk).includes('locked') && resolve())
      holder.stdin.write("select pg_advisory_lock(hashtext('multibasy-move'));\nselect 'locked';\n")
    })
    return await work()
  } finally {
    holder.stdin.end()
  }
}

const rows = async (db, query) => String(await psql(db, [query])).split('\n').filter(Boolean)

async function columnsOf(db) {
  const found = {}
  const query = `select c.table_name, c.column_name from information_schema.columns c join information_schema.tables t
    using (table_schema, table_name) where t.table_type = 'BASE TABLE' and c.table_schema = ${literal(db.schema)}
    and c.table_name <> '_prisma_migrations' order by c.table_name, c.ordinal_position`
  for (const line of await rows(db, query)) {
    const [table, column] = line.split('|')
    ;(found[table] ??= []).push(column)
  }
  return found
}

/** Row count and a checksum of the contents, the same on both sides when the rows are. */
async function fingerprint(db, table, columns) {
  const query = `select count(*) || ' ' || coalesce(md5(string_agg(h, '' order by h)), '-') from
    (select md5(row(${columns.map(ident).join(', ')})::text) as h from ${ident(db.schema)}.${ident(table)}) x`
  return (await rows(db, query))[0]
}

/** What `db` holds in these `{ table: [columns] }`, as `{ table: "count checksum" }`. */
async function fingerprints(db, columns) {
  const found = {}
  for (const [table, names] of Object.entries(columns)) found[table] = await fingerprint(db, table, names)
  return found
}

/**
 * Does the old database still hold what it held when it was copied? `record` is what was written
 * then. An old database with no tables has nothing to differ. Without a record nothing can be said,
 * which is not the same as unchanged.
 */
export async function changedSince(old, record) {
  const now = await columnsOf(old)
  if (!Object.keys(now).length) return false
  if (!record) return true
  if (Object.keys(now).sort().join() !== Object.keys(record.columns).sort().join()) return true
  const found = await fingerprints(old, record.columns)
  return Object.keys(record.columns).some((table) => found[table] !== record.tables[table])
}

/** The record of the old database as it is now. */
async function describe(old) {
  const columns = await columnsOf(old)
  return { columns, tables: await fingerprints(old, columns) }
}

async function sequences(db) {
  return rows(db, `select sequencename || ' ' || coalesce(last_value::text, '-') from pg_sequences where schemaname = ${literal(db.schema)} order by 1`)
}

/**
 * Replace the target's contents with the source's, then compare the two, table by table. The target
 * changes in one transaction: it is complete, or as it was, also when this is killed halfway.
 */
export async function copy(source, target, { everything, log = console.log }) {
  const [from, to] = [await columnsOf(source), await columnsOf(target)]
  const columns = plan(from, to, { everything })
  const tables = Object.keys(columns)
  const name = (db, table) => `${ident(db.schema)}.${ident(table)}`
  // The rows hold secrets: a private folder of this container, removed in any case.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'move-'))
  try {
    // No order of foreign keys to get right: they are not checked while loading.
    const load = ['set session_replication_role = replica', `truncate ${tables.map((t) => name(target, t)).join(', ')} cascade`]
    for (const [n, table] of tables.entries()) {
      const names = columns[table].map(ident).join(', ')
      const file = path.join(work, String(n))
      fs.writeFileSync(file, await psql(source, [`copy ${name(source, table)} (${names}) to stdout`]), { mode: 0o600 })
      load.push(`\\copy ${name(target, table)} (${names}) from ${literal(file)}`)
    }
    for (const line of await sequences(source)) {
      const [sequence, value] = line.split(' ')
      if (value !== '-') load.push(`select setval(${literal(name(target, sequence))}, ${Number(value)}, true)`)
    }
    await psql(target, load, { oneTransaction: true })
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
  const moved = {}
  for (const table of tables) {
    const [before, after] = [await fingerprint(source, table, columns[table]), await fingerprint(target, table, columns[table])]
    if (before !== after) throw new Error(`The copy of ${table} does not match: ${before.split(' ')[0]} rows before, ${after.split(' ')[0]} after`)
    moved[table] = Number(before.split(' ')[0])
    log(`  ${table}: ${moved[table]} rows`)
  }
  const [a, b] = [await sequences(source), await sequences(target)]
  if (a.join() !== b.join()) throw new Error('The sequences do not match')
  return { tables: moved, sequences: a.length }
}

/**
 * Whatever else is connected could write after its table was read, and that write would be lost. So
 * the copy starts only once nothing is, and counts only if nothing came while it ran. `of` limits it
 * to one role.
 */
export async function alone(db, { of, seconds = 0 } = {}) {
  const query = `select count(*) from pg_stat_activity where datname = current_database() and backend_type = 'client backend'
    and pid <> pg_backend_pid()${of ? ` and usename = ${literal(of)}` : ''}`
  const deadline = Date.now() + seconds * 1000
  while ((await rows(db, query))[0] !== '0') {
    if (Date.now() >= deadline) return false
    await sleep(2000)
  }
  return true
}

/** Projects whose gateway checks tokens of an outside provider, which no older release does. */
export const THIRD_PARTY = `select distinct p.name from multibasy.projects p join multibasy.project_env_vars v on v."projectId" = p.id
  where p.status <> 'deleted' and v.key = 'THIRD_PARTY_AUTH' and v.value <> '[]' order by 1`

export function thirdPartyRefusal(names) {
  if (!names.length) return null
  return `not going back: ${names.join(', ')} ${names.length === 1 ? 'has' : 'have'} a third-party provider. Remove every third-party provider first (System administration lists the projects that have one). An older release does not check these tokens at the gateway, while REST and Storage still hold the issuer's keys.`
}

/**
 * The point-in-time receiver of the master database has nothing to follow once the panel has left it.
 * Its slot would keep log piling up, and the log has a gap from here on, so it is set aside.
 */
async function endReceiver(db, dataDir) {
  const slug = 'multibasy-system'
  await new Promise((resolve) => spawn('docker', ['rm', '-f', `${slug}-walreceiver`], { stdio: 'ignore' }).on('error', resolve).on('close', resolve))
  await sleep(2000)
  await psql(db, ["select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = 'smbt_wal' and not active"])
  const log = path.join(dataDir, 'wal', slug)
  if (!fs.existsSync(log) || !fs.readdirSync(log).length) return
  const file = path.join(dataDir, 'shared', 'pitr-since.json')
  const since = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  const now = Date.now()
  fs.mkdirSync(path.join(dataDir, 'wal', '_history', slug), { recursive: true })
  fs.renameSync(log, path.join(dataDir, 'wal', '_history', slug, `${since[slug] || 0}-${now}`))
  fs.writeFileSync(file, JSON.stringify({ ...since, [slug]: now }))
}

const BUSY = 'something else is still connected to the database that would be copied; stop it (an old panel, a script, psql) and restart the panel'

/** A Prisma style address as psql parts. */
export function parts(url, schema = 'public') {
  const u = new URL(url)
  return { host: u.hostname, port: u.port || '5432', user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1), schema: u.searchParams.get('schema') || schema }
}

async function reachable(db, seconds) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    try {
      await psql(db, ['select 1'])
      return true
    } catch (error) {
      if (Date.now() > deadline) return false
      await sleep(2000)
    }
  }
}

function pushSchema(url) {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: '/app', env: { ...process.env, DATABASE_URL: url }, stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('could not create the tables in the master database'))))
  })
}

async function main() {
  const dir = process.env.SYSTEM_DIR || '/data/system'
  const file = (name) => path.join(dir, name)
  const has = (name) => fs.existsSync(file(name))
  const marks = [file('master-in-use'), path.join(dir, '..', 'shared', 'master-in-use')]
  const marked = () => marks.some((mark) => fs.existsSync(mark))
  // Both are written again from whichever is left.
  const writeMarks = () => {
    for (const mark of marks) {
      fs.mkdirSync(path.dirname(mark), { recursive: true })
      if (!fs.existsSync(mark)) fs.writeFileSync(mark, `${new Date().toISOString()}\n`)
    }
  }
  const masterUrl = fs.readFileSync('/secrets/env', 'utf8').match(/^DATABASE_URL='(.*)'$/m)[1]
  const admin = () => ({ ...parts(masterUrl), user: 'supabase_admin', password: JSON.parse(fs.readFileSync(file('secrets.json'), 'utf8')).POSTGRES_PASSWORD })
  const old = parts(process.env.DATABASE_URL)
  // The files first: they are what keeps the panel off the old database, also if this is killed here.
  const mark = async () => {
    writeMarks()
    await psql(admin(), [`comment on schema multibasy is ${literal(`in use since ${new Date().toISOString()}`)}`])
    fs.rmSync(file('migration-failed.txt'), { force: true })
  }

  const recordFile = file('old-database-at-move.json')
  const remember = async () => fs.writeFileSync(recordFile, JSON.stringify(await describe(old)), { mode: 0o600 })
  const recorded = () => (fs.existsSync(recordFile) ? JSON.parse(fs.readFileSync(recordFile, 'utf8')) : null)
  // An old database that is not there any more cannot have been worked in since.
  const stale = async () => (await reachable(old, 60)) && (await changedSince(old, recorded()))

  const waitForOthers = Number(process.env.OTHERS_WAIT_SECONDS || 60)
  const returnAsked = has('return-to-old')
  if (marked()) writeMarks()
  if (marked() && !returnAsked && !has('move-again')) {
    if (has('keep-master-data')) {
      if (await reachable(old, 60)) await remember()
      fs.rmSync(file('keep-master-data'), { force: true })
    } else if (await stale()) {
      throw new StaleCopy(STALE_MESSAGE)
    }
    // Nothing to move. The schema update that follows needs the database, which may be starting
    // along with this panel: wait for it, and go on either way.
    await reachable(admin(), Number(process.env.MASTER_WAIT_SECONDS || 180))
    return
  }
  if (!marked() && returnAsked) return console.log('master database: not used, as /data/system/return-to-old asks')

  if (!(await reachable(admin(), Number(process.env.MASTER_WAIT_SECONDS || 180)))) throw new Error('the master database does not answer')
  await withLock(admin(), async () => {
    if (has('move-again') && !returnAsked) {
      // Forget the earlier move; the copy below replaces what the master database holds.
      for (const mark of marks) fs.rmSync(mark, { force: true })
      await psql(admin(), ['comment on schema multibasy is null']).catch(() => {})
    }
    // Read again: another panel may have done it while this one waited.
    const inUse = marked()
    const masterSaysInUse = (await rows(admin(), `select coalesce(obj_description('multibasy'::regnamespace), '')`))[0]?.startsWith('in use')
    if (!(await reachable(old, 60))) throw new Error('the old database does not answer')
    const oldTables = Object.keys(await columnsOf(old)).length
    const what = decide({ inUse, returnAsked, masterSaysInUse, oldTables })
    const started = Date.now()

    if (what === 'use-master' || what === 'stay-old') return
    if (what === 'mark') {
      // Both marks were lost; the master database says it is in use.
      if (await stale()) throw new StaleCopy(STALE_MESSAGE)
      return mark()
    }
    if (what === 'refuse-return') throw new Error('not going back: the old database holds nothing, so there is nowhere to go back to')
    if (what === 'return') {
      const providers = await rows(admin(), THIRD_PARTY).catch(() => {
        throw new Error('not going back: cannot read which projects have a third-party provider')
      })
      const refusal = thirdPartyRefusal(providers)
      if (refusal) throw new Error(refusal)
      const panelRole = { of: 'multibasy' }
      if (!(await alone(admin(), { ...panelRole, seconds: waitForOthers }))) throw new Error(BUSY)
      console.log('master database: copying everything back to the old database...')
      // What the old database held before is kept, in case it was wanted.
      await new Promise((resolve, reject) => {
        const child = spawn('pg_dump', ['-Fc', '-h', old.host, '-p', old.port, '-U', old.user, '-f', file('old-database-before-return.dump'), old.database], { env: { ...process.env, PGPASSWORD: old.password }, stdio: 'inherit' })
        child.on('error', reject)
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('could not save the old database first'))))
      })
      const done = await copy({ ...admin(), schema: 'multibasy' }, old, { everything: false })
      if (!(await alone(admin(), panelRole))) throw new Error(BUSY)
      fs.writeFileSync(file('migration.json'), JSON.stringify({ direction: 'back', seconds: (Date.now() - started) / 1000, ...done }, null, 1))
      await psql(admin(), ['comment on schema multibasy is null'])
      for (const mark of marks) fs.rmSync(mark, { force: true })
      fs.rmSync(recordFile, { force: true })
      await endReceiver(admin(), path.dirname(dir)).catch((error) => console.warn(`WARNING: master database: its log receiver is left behind: ${error.message}`))
      return console.log('master database: left; the panel runs on the old database again')
    }

    await pushSchema(masterUrl)
    if (what === 'fresh') {
      fs.rmSync(file('move-again'), { force: true })
      await mark()
      return console.log('master database: in use')
    }
    if (!(await alone(old, { seconds: waitForOthers }))) throw new Error(BUSY)
    console.log('master database: copying the panel’s data into it...')
    const done = await copy(old, { ...admin(), schema: 'multibasy' }, { everything: true })
    if (!(await alone(old))) throw new Error(BUSY)
    await remember()
    fs.writeFileSync(file('migration.json'), JSON.stringify({ direction: 'forward', seconds: (Date.now() - started) / 1000, ...done }, null, 1))
    fs.rmSync(file('move-again'), { force: true })
    await mark()
    console.log(`master database: in use, ${Object.keys(done.tables).length} tables copied and compared in ${Math.round((Date.now() - started) / 1000)} s`)
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const dir = process.env.SYSTEM_DIR || '/data/system'
    const stop = error instanceof StaleCopy
    console.error(stop ? `ERROR: master database: ${error.message}.` : `WARNING: master database: ${error.message}. The panel goes on with the database it was using.`)
    try {
      fs.writeFileSync(path.join(dir, 'migration-failed.txt'), `${new Date().toISOString()} ${error.message}\n`)
    } catch {
      // The warning above is what is left.
    }
    process.exit(stop ? STALE_EXIT : 1)
  })
}
