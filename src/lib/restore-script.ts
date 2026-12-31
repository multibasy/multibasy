/**
 * A restore as one transaction: `pg_restore` writes the dump as SQL and it is passed on to `psql`
 * as it comes, with the panel's own statements before and after it. Nothing is written to disk, and
 * `commit` is only sent once `pg_restore` has ended well; a stream that stops early is rolled back
 * by the server when the connection closes.
 */

import { spawn } from 'child_process'
import { randomBytes } from 'crypto'
import { PINNED_SEARCH_PATH } from './pinned-search-path'

const TAG = '$smbt_drop$'
const MAX_HEAD = 64 * 1024 * 1024

/** Where the statement that starts at `from` ends: its first `;` outside quoted names and strings. */
function statementEnd(script: string, from: number): number {
  let quote = ''
  for (let i = from; i < script.length; i++) {
    const c = script[i]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === ';') return i + 1
  }
  return -1
}

/**
 * On the Supabase image `drop policy if exists` and `drop trigger if exists` run by `postgres` fail
 * when the table is not there (supautils looks it up first), where they should do nothing.
 * `pg_restore --clean` writes one for every policy and trigger, so each is wrapped to do nothing then.
 *
 * pg_restore writes `\restrict`, its settings and then every drop before the first thing it creates.
 * Only that head is read, statement by statement, so no row and no function body is ever looked at.
 * Null while `script` does not yet hold the whole head, unless `ended`.
 */
export function guardTableDrops(script: string, key: string, ended = true): string | null {
  const skipped = /(?:\s+|--[^\n]*\n)*/y
  const skip = (from: number) => {
    skipped.lastIndex = from
    skipped.exec(script)
    return skipped.lastIndex || from
  }
  let at = skip(0)
  const fence = `\\restrict ${key}\n`
  if (!script.startsWith(fence, at)) {
    if (!ended && script.length - at < fence.length) return null
    // psql has commands of its own, one of which starts programs; this is what fences the file off.
    throw new Error('pg_restore did not restrict its script')
  }
  at += fence.length
  let out = ''
  let done = 0
  for (;;) {
    const start = skip(at)
    if (!ended && script.length - start < 80) return null
    if (!/^(SET |SELECT pg_catalog\.set_config\(|DROP |ALTER [A-Z ]+ IF EXISTS )/.test(script.slice(start, start + 80))) break
    const end = statementEnd(script, start)
    if (end < 0) {
      if (!ended) return null
      break
    }
    const statement = script.slice(start, end)
    if (/^DROP (POLICY|TRIGGER|RULE) IF EXISTS /.test(statement)) {
      if (statement.includes(TAG)) throw new Error('A name in this backup cannot be restored')
      out += `${script.slice(done, start)}do ${TAG} begin\n${statement}\nexception when undefined_table or invalid_schema_name then null;\nend ${TAG};`
      done = end
    }
    at = end
  }
  return out + script.slice(done)
}

export class RestoreFailed extends Error {
  /** `xid` is of the transaction that was meant to hold everything, when it got that far. */
  constructor(message: string, readonly xid: string | null) {
    super(message)
  }
}

export function restoreInOneTransaction(options: {
  container: string
  database: string
  /** For pg_restore, after its own name: what to leave out, the list and the dump. */
  dump: string[]
  before: string
  after: string
  /** Asked every few seconds; a sentence ends the restore, which is then rolled back. */
  stop?: () => Promise<string | null>
  every?: number
}): Promise<void> {
  const { container, database, dump, before, after, stop, every = 3000 } = options
  const key = randomBytes(32).toString('hex')
  return new Promise((resolve, reject) => {
    // psql runs as nobody, over the container's own loopback, without the container's secrets.
    const psql = spawn('docker', [
      'exec', '-i', '-u', 'nobody', ...PINNED_SEARCH_PATH, container,
      'sh', '-c', 'exec env -i PATH="$PATH" PGPORT="${PGPORT:-5432}" PGOPTIONS="$PGOPTIONS" psql "$@"', 'psql',
      '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'postgres', '-d', database, '-f', '-',
    ])
    const source = spawn('docker', ['exec', container, 'pg_restore', `--restrict-key=${key}`, ...dump, '-f', '-'])

    let printed = ''
    let xid: string | null = null
    let backend: string | null = null
    let psqlError = ''
    let sourceError = ''
    let failed = ''
    // The first line printed is the transaction's id; whatever the dump prints is read and dropped.
    psql.stdout.on('data', (chunk) => {
      if (xid !== null || printed.length > 1000) return
      printed += chunk
      const ids = /^(\d+)\|(\d+)\n/.exec(printed)
      if (ids) [, xid, backend] = ids
    })
    psql.stderr.on('data', (chunk) => (psqlError = (psqlError + chunk).slice(-4000)))
    source.stderr.on('data', (chunk) => (sourceError = (sourceError + chunk).slice(-4000)))
    psql.stdin.on('error', () => source.kill())

    const send = (data: string | Buffer) => {
      if (!psql.stdin.writable) return
      if (!psql.stdin.write(data)) {
        source.stdout.pause()
        psql.stdin.once('drain', () => source.stdout.resume())
      }
    }
    const give = (message: string) => {
      failed ||= message
      source.kill()
      psql.stdin.end()
    }

    const watch = stop
      ? setInterval(async () => {
          const reason = await stop().catch(() => null)
          if (!reason || failed) return
          give(reason)
          // A long statement does not notice that its input ended.
          if (backend) spawn('docker', ['exec', container, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-d', database, '-qAtc', `select pg_terminate_backend(${backend})`])
        }, every)
      : undefined
    send(`begin;\nselect pg_current_xact_id(), pg_backend_pid();\n${before}\n`)
    // latin1 carries every byte through unchanged.
    let head: string | null = ''
    source.stdout.setEncoding('latin1')
    const pass = (chunk: string, ended: boolean) => {
      if (head === null) return send(Buffer.from(chunk, 'latin1'))
      head += chunk
      try {
        const guarded = guardTableDrops(head, key, ended)
        if (guarded !== null) {
          head = null
          send(Buffer.from(guarded, 'latin1'))
        } else if (head.length > MAX_HEAD) give('The list of things to drop in this backup is too long')
      } catch (error) {
        give((error as Error).message)
      }
    }
    source.stdout.on('data', (chunk: string) => {
      if (!failed) pass(chunk, false)
    })
    source.on('close', (code) => {
      if (code !== 0) return give(failed || `pg_restore: ${sourceError.slice(-600) || `exit ${code}`}`)
      pass('', true)
      if (failed) return
      send(`\n${after}\ncommit;\n`)
      psql.stdin.end()
    })
    source.on('error', (error) => give(error.message))
    psql.on('error', reject)
    psql.on('close', (code) => {
      clearInterval(watch)
      source.kill()
      const message = failed || (code === 0 ? '' : psqlError.slice(-600) || `psql exit ${code}`)
      if (message) reject(new RestoreFailed(message, xid))
      else resolve()
    })
  })
}
