/**
 * A project's ref: the 20 lowercase letters the official CLI and MCP server know it by.
 *
 * Given once, never changed, never reused: the row stays when the project is deleted, and a rename
 * does not touch it.
 */
import { randomInt } from 'node:crypto'

import { prisma } from './db'

const LETTERS = 'abcdefghijklmnopqrstuvwxyz'

export const REF_PATTERN = /^[a-z]{20}$/

export const newRef = (): string => Array.from({ length: 20 }, () => LETTERS[randomInt(26)]).join('')

/** Every project's ref, giving one to each project that has none yet. */
export async function ensureRefs(): Promise<Map<string, string>> {
  const [projects, rows] = await Promise.all([
    prisma.project.findMany({ select: { id: true } }),
    prisma.projectRef.findMany({ select: { ref: true, projectId: true } }),
  ])
  const refs = new Map(rows.map((row) => [row.projectId, row.ref]))
  const missing = projects.filter((project) => !refs.has(project.id))
  if (missing.length === 0) return refs
  // Two callers may arrive together: the first row for a project wins, and both read it back.
  await prisma.projectRef.createMany({ data: missing.map((p) => ({ ref: newRef(), projectId: p.id })), skipDuplicates: true })
  const all = await prisma.projectRef.findMany({ select: { ref: true, projectId: true } })
  return new Map(all.map((row) => [row.projectId, row.ref]))
}

/** The ref of the project with this slug, or null: a router file is still written without one. */
export async function refForSlug(slug: string): Promise<string | null> {
  try {
    const project = await prisma.project.findUnique({ where: { slug }, select: { id: true } })
    return project ? ((await ensureRefs()).get(project.id) ?? null) : null
  } catch (error) {
    console.error(`No ref for ${slug}: ${error instanceof Error ? error.message : error}`)
    return null
  }
}
