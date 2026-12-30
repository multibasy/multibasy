/**
 * Logs for a token. The hosted platform takes SQL over a log database; there is none here, only
 * what each service's container printed. So the fixed queries the official MCP server builds are
 * recognised word for word and answered from those, and everything else is refused: an answer that
 * ignored a condition would look right and not be.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'

import { TokenError, tokenProject, type TokenActor } from './access-tokens'
import { parseLogLines, type LogLine } from './project-logs'

const MAX_LINES = 1000
const DAY = 24 * 60 * 60 * 1000
const MAX_TEXT = 8 * 1024

interface Source {
  service: string
  columns: string
  row: (line: LogLine & { id: string }) => Record<string, unknown>
}

const plain = ({ id, at, text }: LogLine & { id: string }) => ({ id, timestamp: at, event_message: text })

/** A field of a service's JSON log line, or null: never guessed. */
function field(text: string, name: string): unknown {
  try {
    return (JSON.parse(text) as Record<string, unknown>)[name] ?? null
  } catch {
    return null
  }
}

/** `source` in the query -> the container that holds it, and the columns that query selects. */
export const SOURCES: Record<string, Source> = {
  postgres_logs: {
    service: 'db',
    columns: "log_attributes['identifier'] as identifier, timestamp, id, event_message, log_attributes['parsed.error_severity'] as error_severity",
    row: (line) => ({ identifier: null, ...plain(line), error_severity: /\b(PANIC|FATAL|ERROR|WARNING|NOTICE|LOG|INFO|DEBUG):  /.exec(line.text)?.[1] ?? null }),
  },
  auth_logs: {
    service: 'auth',
    columns:
      "id, timestamp, event_message, log_attributes['level'] as level, log_attributes['status'] as status, log_attributes['path'] as path, log_attributes['msg'] as msg, log_attributes['error'] as error",
    row: (line) => ({ ...plain(line), ...Object.fromEntries(['level', 'status', 'path', 'msg', 'error'].map((name) => [name, field(line.text, name)])) }),
  },
  storage_logs: { service: 'storage', columns: 'id, timestamp, event_message', row: plain },
  realtime_logs: { service: 'realtime', columns: 'id, timestamp, event_message', row: plain },
  function_logs: {
    service: 'edge-functions',
    columns:
      "id, timestamp, event_message, severity_text, log_attributes['level'] as level, log_attributes['event_type'] as event_type, log_attributes['function_id'] as function_id, log_attributes['execution_id'] as execution_id, log_attributes['deployment_id'] as deployment_id, log_attributes['version'] as version",
    row: (line) => ({ ...plain(line), severity_text: null, level: null, event_type: null, function_id: null, execution_id: null, deployment_id: null, version: null }),
  },
}

export const queryFor = (source: string, limit: number) => `select ${SOURCES[source].columns} from logs where source = '${source}' order by timestamp desc limit ${limit}`

const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim().replace(/ ?;$/, '')

export function recognise(sql: string): { source: string; limit: number } | null {
  const said = flat(sql)
  const limit = Number(/ limit (\d{1,6})$/.exec(said)?.[1])
  if (!limit) return null
  const source = Object.keys(SOURCES).find((name) => said === queryFor(name, limit))
  return source ? { source, limit: Math.min(limit, MAX_LINES) } : null
}

export const UNSUPPORTED =
  'This server has no log database, so it does not run SQL over logs. It answers exactly these queries, for the last 24 hours or a window of up to 24 hours, newest first (change only the number after limit): ' +
  Object.keys(SOURCES)
    .map((source) => queryFor(source, 100))
    .join(' ;; ') +
  '. There are no request logs (edge_logs, function_edge_logs).'

export function window(start: string | null, end: string | null, now = Date.now()): { since: string; until: string } {
  const until = end ? Date.parse(end) : now
  const since = start ? Date.parse(start) : until - DAY
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until || until - since > DAY + 60_000) {
    throw new TokenError('The log window is two ISO 8601 times at most 24 hours apart', 400)
  }
  return { since: new Date(since).toISOString(), until: new Date(until).toISOString() }
}

/**
 * The last `limit` lines a container printed in the window. Docker's own `--tail` counts before it
 * looks at the times, so all of the window is read and only its end is kept.
 */
export async function lastLines(container: string, since: string, until: string, limit: number, timeoutMs = 20_000): Promise<LogLine[]> {
  const child = spawn('docker', ['logs', '--timestamps', '--since', since, '--until', until, container], { stdio: ['ignore', 'pipe', 'pipe'] })
  let cut = false
  const timer = setTimeout(() => {
    cut = true
    child.kill('SIGKILL')
  }, timeoutMs)
  // A container's two streams arrive apart: keep the end of each, then put them together.
  const keep = async (stream: NodeJS.ReadableStream) => {
    const lines: string[] = []
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      // An empty line the service printed says nothing: Docker's time and no text.
      if (/^\S+Z\s*$/.test(line)) continue
      lines.push(line.slice(0, MAX_TEXT))
      if (lines.length > limit * 2) lines.splice(0, lines.length - limit)
    }
    return lines.slice(-limit)
  }
  const closed = new Promise<number | null>((resolve, reject) => child.on('error', reject).on('close', resolve))
  try {
    const [code, out, err] = await Promise.all([closed, keep(child.stdout), keep(child.stderr)])
    if (cut) throw new TokenError('Reading the logs took too long; ask for a shorter window', 408)
    if (code !== 0) throw new TokenError('These logs could not be read: is the service switched on for this project?', 404)
    return parseLogLines([...out, ...err].join('\n'))
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-limit)
  } finally {
    clearTimeout(timer)
  }
}

export async function queryLogs(actor: TokenActor, ref: string, params: URLSearchParams) {
  // The same right as the panel's own log page.
  const project = await tokenProject(actor, ref, 'project:deploy')
  const asked = recognise(params.get('sql') ?? '')
  if (!asked) throw new TokenError(UNSUPPORTED, 400)
  const { since, until } = window(params.get('iso_timestamp_start'), params.get('iso_timestamp_end'))
  const source = SOURCES[asked.source]
  const lines = await lastLines(`${project.slug}-${source.service}`, since, until, asked.limit)
  return { result: lines.reverse().map((line, i) => source.row({ ...line, id: createHash('sha256').update(`${line.at} ${i} ${line.text}`).digest('hex').slice(0, 32) })) }
}
