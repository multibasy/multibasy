/**
 * SQL for a read token.
 *
 * The connection signs in as the database's own `supabase_read_only_user`; there is no stronger
 * session behind it to return to with `RESET ROLE`. It is a real wire-protocol connection, not
 * psql, so nothing in the SQL is read as a client command. One statement, inside a read-only
 * transaction that is rolled back: a `security definer` function cannot write either.
 *
 * The role sees every row, the auth tables included (`pg_read_all_data`, `bypassrls`). It cannot
 * decrypt the vault.
 *
 * Bounded: one statement for so long, so many rows and bytes (counted as they arrive), so many at
 * once, and cancelled when the caller goes away. The bridge container is removed by name if it
 * does not leave by itself, and leftovers go at panel start.
 *
 * The database has no published port, and only its own 127.0.0.1 lets this role in (it has no
 * password). So the bytes go through a short-lived container that shares the database container's
 * network and nothing else. Never `docker exec` for this: Postgres is process 1 in that container,
 * and a helper process left behind there is taken for a crashed backend, which restarts the server.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Duplex } from 'node:stream'
import { promisify } from 'node:util'

import { Client, Query } from 'pg'

export const READ_ONLY_ROLE = 'supabase_read_only_user'
export const BRIDGE_LABEL = 'multibasy.readonly-sql'
export const LIMITS = {
  timeoutMs: 30_000,
  cleanupMs: 5_000,
  rows: 10_000,
  bytes: 5 * 1024 * 1024,
  perDatabase: 2,
  inAll: 8,
}
const run = promisify(execFile)

/** A refusal that is not the database's: too large, too busy, too slow, or nobody waiting. */
export class ReadOnlyLimit extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'ReadOnlyLimit'
  }
}

/** A socket-like stream into the database container's network, as far as `pg` uses one. */
class ContainerSocket extends Duplex {
  private child: ChildProcessWithoutNullStreams | null = null
  private received = 0
  exited: Promise<void> = Promise.resolve()

  constructor(
    private readonly name: string,
    private readonly container: string,
    private readonly image: string,
    private readonly port: number,
    private readonly maxBytes: number,
    private readonly tooLarge: () => void
  ) {
    super()
  }

  connect(): this {
    // `dd`, not `cat`: BusyBox cat holds bytes back until the stream ends.
    const bridge = 'exec 3<>/dev/tcp/127.0.0.1/"$0" || exit 1; dd bs=65536 status=none <&3 & dd bs=65536 status=none >&3; kill $!; wait'
    const child = spawn('docker', [
      'run', '--rm', '-i', '--name', this.name, '--label', BRIDGE_LABEL, '--network', `container:${this.container}`,
      '--user', 'nobody', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
      '--memory', '64m', '--pids-limit', '16', '--entrypoint', 'bash', this.image, '-c', bridge, String(this.port),
    ])
    this.child = child
    this.exited = new Promise((resolve) => {
      child.once('exit', () => resolve())
      child.once('error', () => resolve())
    })
    child.stdout.on('data', (chunk: Buffer) => {
      // Counted on the wire, so that one enormous row is not first read whole.
      this.received += chunk.length
      if (this.received > this.maxBytes) return this.tooLarge()
      this.push(chunk)
    })
    child.stdout.on('end', () => this.push(null))
    child.stderr.resume()
    child.stdin.on('error', (error) => this.destroy(error))
    child.on('error', (error) => this.destroy(error))
    process.nextTick(() => this.emit('connect'))
    return this
  }

  _read(): void {}

  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (!this.child) return done(new Error('not connected'))
    this.child.stdin.write(chunk, done)
  }

  _final(done: () => void): void {
    this.child?.stdin.end()
    done()
  }

  _destroy(error: Error | null, done: (error: Error | null) => void): void {
    // Closing its input ends the bridge, and `--rm` removes the container.
    this.child?.stdin.end()
    done(error)
  }

  setNoDelay(): this {
    return this
  }
  setKeepAlive(): this {
    return this
  }
  setTimeout(): this {
    return this
  }
  ref(): this {
    return this
  }
  unref(): this {
    return this
  }
}

const within = (ms: number, promise: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref()),
  ])

const running = new Map<string, number>()
let total = 0

/**
 * The rows of one statement. A database error comes back as `pg` raises it, a limit as
 * `ReadOnlyLimit`.
 */
export async function readOnlyQuery(
  container: string,
  database: string,
  sql: string,
  options: { port?: number; signal?: AbortSignal; limits?: Partial<typeof LIMITS> } = {}
): Promise<Record<string, unknown>[]> {
  const limits = { ...LIMITS, ...options.limits }
  const port = options.port ?? 5432
  return inSlot(container, limits, () => queryOnce(container, database, sql, port, limits, options.signal))
}

/** So many at once on one database and in all; past that, refused rather than queued. */
async function inSlot<T>(container: string, limits: typeof LIMITS, work: () => Promise<T>): Promise<T> {
  if (total >= limits.inAll || (running.get(container) ?? 0) >= limits.perDatabase) {
    throw new ReadOnlyLimit('Too many queries at once; try again shortly', 429)
  }
  total += 1
  running.set(container, (running.get(container) ?? 0) + 1)
  try {
    return await work()
  } finally {
    total -= 1
    const left = (running.get(container) ?? 1) - 1
    if (left > 0) running.set(container, left)
    else running.delete(container)
  }
}

async function queryOnce(
  container: string,
  database: string,
  sql: string,
  port: number,
  limits: typeof LIMITS,
  signal?: AbortSignal
): Promise<Record<string, unknown>[]> {
  if (signal?.aborted) throw new ReadOnlyLimit('The caller went away', 499)
  // The database's own image: it is there, and it has bash.
  const image = (await run('docker', ['inspect', '--format', '{{.Image}}', container], { timeout: 10_000 })).stdout.trim()
  const name = `mb-rosql-${randomBytes(8).toString('hex')}`
  let stop: (reason: ReadOnlyLimit) => void = () => undefined
  const stopped = new Promise<never>((_resolve, reject) => (stop = reject))
  stopped.catch(() => undefined)
  const tooLarge = () => stop(new ReadOnlyLimit(`The result is larger than ${limits.rows} rows or ${limits.bytes} bytes; add a limit`, 413))
  let socket: ContainerSocket | null = null
  const client = new Client({
    user: READ_ONLY_ROLE,
    database,
    host: '127.0.0.1',
    port,
    statement_timeout: limits.timeoutMs,
    // The server looks for a closed connection while it works, and stops: our way of cancelling.
    options: '-c client_connection_check_interval=500',
    // The handshake and the startup rows are small; the slack is for them and the protocol.
    stream: () => (socket = new ContainerSocket(name, container, image, port, limits.bytes + 64 * 1024, tooLarge)),
  })
  client.on('error', () => undefined)
  const abort = () => stop(new ReadOnlyLimit('The caller went away', 499))
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop(new ReadOnlyLimit('The query took too long', 408)), limits.timeoutMs + 20_000)
  // A database error leaves a working connection; only our own limits mean it may not be.
  let clean = true
  try {
    const work = (async () => {
      await client.connect()
      await client.query('BEGIN TRANSACTION READ ONLY')
      // Once a query has run, the transaction can no longer be made read-write.
      await client.query('SELECT 1')
      const rows: Record<string, unknown>[] = []
      await new Promise<void>((resolve, reject) => {
        // The extended protocol takes one statement: nothing can follow a `commit` smuggled in.
        const query = new Query({ text: sql, queryMode: 'extended' } as never)
        query.on('row', (row: Record<string, unknown>) => {
          if (rows.push(row) > limits.rows) tooLarge()
        })
        query.on('end', () => resolve())
        query.on('error', reject)
        client.query(query)
      })
      return rows
    })()
    work.catch(() => undefined)
    return await Promise.race([work, stopped])
  } catch (error) {
    clean = !(error instanceof ReadOnlyLimit)
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    // Never wait on a connection that may be dead for longer than the cleanup is given.
    const bridge = socket as ContainerSocket | null
    const left =
      clean && (await within(limits.cleanupMs, client.query('ROLLBACK').then(() => client.end()))) && (await within(limits.cleanupMs, bridge?.exited ?? Promise.resolve()))
    if (!left) {
      bridge?.destroy()
      await run('docker', ['rm', '-f', name], { timeout: limits.cleanupMs }).catch(() => undefined)
    }
  }
}

/**
 * TypeScript types of a database: one run of postgres-meta in the database's network, signed in as
 * the read-only role, under the same limits as a query.
 */
export async function generateTypes(
  container: string,
  image: string,
  database: string,
  schemas: string[],
  options: { port?: number; signal?: AbortSignal } = {}
): Promise<string> {
  return inSlot(container, LIMITS, async () => {
    const name = `mb-rosql-${randomBytes(8).toString('hex')}`
    try {
      const { stdout } = await run(
        'docker',
        [
          'run', '--rm', '--name', name, '--label', BRIDGE_LABEL, '--network', `container:${container}`,
          '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '512m', '--pids-limit', '64',
          '-e', 'PG_META_GENERATE_TYPES=typescript', '-e', `PG_META_GENERATE_TYPES_INCLUDED_SCHEMAS=${schemas.join(',')}`,
          '-e', 'PG_META_DB_HOST=127.0.0.1', '-e', `PG_META_DB_PORT=${options.port ?? 5432}`,
          '-e', `PG_META_DB_NAME=${database}`, '-e', `PG_META_DB_USER=${READ_ONLY_ROLE}`, image,
        ],
        { timeout: 60_000, maxBuffer: LIMITS.bytes, signal: options.signal }
      )
      return stdout
    } catch (error) {
      await run('docker', ['rm', '-f', name], { timeout: LIMITS.cleanupMs }).catch(() => undefined)
      throw error
    }
  })
}

/** At panel start: bridges a stopped panel left behind. */
export async function removeLeftoverBridges(): Promise<number> {
  const ids = (await run('docker', ['ps', '-aq', '--filter', `label=${BRIDGE_LABEL}`], { timeout: 20_000 })).stdout.split(/\s+/).filter(Boolean)
  if (ids.length > 0) await run('docker', ['rm', '-f', ...ids], { timeout: 60_000 })
  return ids.length
}
