/** What project routes do for engines other than the database stack. */
import { NextResponse } from 'next/server'
import { DEFAULT_RETENTION, getBackup, pruneBackups, serializeBackup } from '@/lib/backup'
import { prisma } from '@/lib/db'
import { withProjectLock } from '@/lib/project-lock'
import { can, engineOf, listEngines } from './index'
import type { CreateInput, EngineId, EngineProject } from './types'

const failed = (error: unknown, status = 500) =>
  NextResponse.json({ error: error instanceof Error ? error.message : 'That did not work' }, { status })

/** The row when another engine than the database stack handles this project, else null. */
export async function otherEngine(projectId: string) {
  const row = await prisma.project.findUnique({ where: { id: projectId } })
  return row && !can(row, 'sql') ? row : null
}

/** The engine a create request asked for: null for the database stack, which has its own path. */
export function requestedEngine(id: unknown) {
  if (id === undefined || id === null || id === 'supabase') return null
  return listEngines().find((engine) => engine.id === (id as EngineId) && engine.available) ?? undefined
}

export async function createWith(engine: NonNullable<ReturnType<typeof requestedEngine>>, input: CreateInput) {
  const created = await engine.create(input)
  const project = await prisma.project.findUniqueOrThrow({
    where: { id: created.project.id },
    select: { id: true, name: true, slug: true, status: true, region: true, engine: true, createdAt: true, organizationId: true },
  })
  return { success: true as const, project, credentials: created.credentials ?? [] }
}

export async function takeBackup(project: EngineProject & { engine: string }) {
  try {
    const { backupId } = await withProjectLock(project.id, () => engineOf(project).backup(project))
    const row = await getBackup(backupId, project.id)
    const pruned = await pruneBackups(project.id, DEFAULT_RETENTION)
    return NextResponse.json({ backup: row ? serializeBackup(row) : null, pruned: pruned.length, retention: DEFAULT_RETENTION })
  } catch (error) {
    return failed(error)
  }
}

export async function restoreOwnBackup(project: EngineProject & { engine: string }, backupId: string) {
  try {
    await withProjectLock(project.id, () => engineOf(project).restore(project, backupId))
    const row = await getBackup(backupId, project.id)
    return NextResponse.json({ success: true, ...(row ? { backup: serializeBackup(row) } : {}) })
  } catch (error) {
    return failed(error)
  }
}

/** The same shapes the log viewer reads from the database stack: one service, the engine itself. */
export async function engineLogs(project: EngineProject & { engine: string }, params: URLSearchParams) {
  const engine = engineOf(project)
  if (!params.get('service')) return NextResponse.json({ services: [engine.id] })
  try {
    const raw = await engine.logs(project, {
      tail: Number(params.get('tail') ?? 200) || 200,
      since: params.get('since') ?? undefined,
      search: params.get('q') ?? undefined,
    })
    const wanted = params.get('severity')
    const lines = raw
      .map((line) => {
        const space = line.indexOf(' ')
        const text = line.slice(space + 1)
        const severity = /error|panic|fatal/i.test(text) ? 'error' : /warn/i.test(text) ? 'warn' : 'info'
        return { at: line.slice(0, space), severity, text }
      })
      .filter((line) => !wanted || wanted === 'info' || wanted === 'debug' || line.severity === wanted || (wanted === 'warn' && line.severity === 'error'))
    return NextResponse.json({ service: engine.id, lines })
  } catch (error) {
    return failed(error)
  }
}

export async function engineUsage(project: EngineProject & { engine: string }) {
  try {
    const usage = await engineOf(project).usage(project)
    return NextResponse.json({ usage: { ...usage, measuredAt: new Date().toISOString() } })
  } catch (error) {
    return failed(error)
  }
}
