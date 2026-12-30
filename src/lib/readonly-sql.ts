/**
 * SQL for a read token.
 *
 * The connection signs in as the database's own `supabase_read_only_user`; there is no stronger
 * session behind it to return to with `RESET ROLE`. It is a real wire-protocol connection, not
 * psql, so nothing in the SQL is read as a client command. One statement, inside a read-only
 * transaction that is rolled back: a `security definer` function cannot write either.
 *
 * The role sees every row, the auth tables included (`pg_read_all_data`, `bypassrls`).
 *
 * The database has no published port, and only its own 127.0.0.1 lets this role in (it has no
 * password). So the bytes go through a short-lived container that shares the database container's
 * network and nothing else. Never `docker exec` for this: Postgres is process 1 in that container,
 * and a helper process left behind there is taken for a crashed backend, which restarts the server.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Duplex } from 'node:stream'
import { promisify } from 'node:util'

import { Client } from 'pg'

export const READ_ONLY_ROLE = 'supabase_read_only_user'
export const TIMEOUT_MS = 30_000
const run = promisify(execFile)

/** A socket-like stream into the database container, as far as `pg` uses one. */
class ContainerSocket extends Duplex {
  private child: ChildProcessWithoutNullStreams | null = null

  constructor(
    private readonly container: string,
    private readonly image: string,
    private readonly port: number
  ) {
    super()
  }

  connect(): this {
    // `dd`, not `cat`: BusyBox cat holds bytes back until the stream ends.
    const bridge = 'exec 3<>/dev/tcp/127.0.0.1/"$0" || exit 1; dd bs=65536 status=none <&3 & dd bs=65536 status=none >&3; kill $!; wait'
    this.child = spawn('docker', [
      'run', '--rm', '-i', '--network', `container:${this.container}`, '--user', 'nobody', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--read-only', '--memory', '64m', '--pids-limit', '16',
      '--entrypoint', 'bash', this.image, '-c', bridge, String(this.port),
    ])
    this.child.stdout.on('data', (chunk) => this.push(chunk))
    this.child.stdout.on('end', () => this.push(null))
    this.child.stderr.resume()
    this.child.stdin.on('error', (error) => this.destroy(error))
    this.child.on('error', (error) => this.destroy(error))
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

/** The rows of one statement. A database error comes back as `pg` raises it. */
export async function readOnlyQuery(container: string, database: string, sql: string, port = 5432): Promise<Record<string, unknown>[]> {
  // The database's own image: it is there, and it has bash.
  const image = (await run('docker', ['inspect', '--format', '{{.Image}}', container])).stdout.trim()
  const client = new Client({
    user: READ_ONLY_ROLE,
    database,
    host: '127.0.0.1',
    port,
    statement_timeout: TIMEOUT_MS,
    connectionTimeoutMillis: 20_000,
    query_timeout: TIMEOUT_MS + 5_000,
    stream: () => new ContainerSocket(container, image, port),
  })
  client.on('error', () => undefined)
  await client.connect()
  try {
    await client.query('BEGIN TRANSACTION READ ONLY')
    // The extended protocol takes one statement: nothing can follow a `commit` smuggled in.
    const result = await client.query({ text: sql, queryMode: 'extended' } as never)
    return (result as unknown as { rows: Record<string, unknown>[] }).rows ?? []
  } finally {
    await client.query('ROLLBACK').catch(() => undefined)
    await client.end().catch(() => undefined)
  }
}
