import fs from 'node:fs/promises'

import { badShape, isComposeName } from './env-owned'
import { writeSecretFile } from './secret-file'

/** A value that is one quoted word and nothing after it. */
const QUOTED = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/

/**
 * Compose reads `$name` in this file as a variable and ` #` as a comment, and after a closing
 * quote it reads the rest of the line as further settings. Such a value is quoted as a whole, so it
 * reaches the container as typed. Others are written as they are, and so is one quoted word.
 */
export function envValue(value: string): string {
  if (QUOTED.test(value) || !/\$|\s#|^\s*["']/.test(value)) return value
  // Single quotes make it literal, except for a backslash before a quote or at the end.
  if (!/\\('|$)/.test(value)) return `'${value.replace(/'/g, "\\'")}'`
  return `"${value.replace(/[\\"$]/g, '\\$&')}"`
}

/** One line of a project's `.env`, or an error that says why there is none. */
function assertWritable(name: string, value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name.slice(0, 80)}" is not a setting name`)
  if (isComposeName(name)) throw new Error(`${name} is read by Docker Compose itself and cannot be set on a project`)
  if (/[\r\n\0]/.test(value)) throw new Error(`The value of ${name} must be a single line`)
  const shape = badShape(name, value)
  if (shape) throw new Error(shape)
}

/** A whole new `.env`. */
export function envFileContent(entries: Record<string, string>): string {
  return Object.entries(entries)
    .map(([name, value]) => {
      assertWritable(name, value)
      return `${name}=${envValue(value)}\n`
    })
    .join('')
}

/**
 * Edit individual variables in a `.env` file, leaving everything else alone.
 *
 * The panel's existing writer (`updateProjectEnvVars`) writes the file from only the variables it is
 * handed, so adding one setting through it deletes the project's ports, database password and JWT
 * secret. Any code that touches a `.env` it does not own must preserve the lines it did not name —
 * so that is what this does, and nothing else. A `null` value removes a line, which is different
 * from setting it empty: an empty `OPENAI_BASE_URL` is still a URL as far as the SDK is concerned.
 */
export async function mergeEnvFile(
  envFilePath: string,
  entries: Record<string, string | null>
): Promise<void> {
  // All of them before anything is written.
  for (const [name, value] of Object.entries(entries)) if (value !== null) assertWritable(name, value)

  let existing = ''
  try {
    existing = await fs.readFile(envFilePath, 'utf8')
  } catch {
    existing = ''
  }

  const seen = new Set<string>()
  const lines: string[] = []

  for (const line of existing.split('\n')) {
    // Compose takes `export X=`, `X = ` and `X: ` too. Such a line from before is dropped.
    const named = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/.exec(line)
    if (named && isComposeName(named[1])) continue
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)
    if (!match || !(match[1] in entries)) {
      lines.push(line)
      continue
    }
    const key = match[1]
    seen.add(key)
    const value = entries[key]
    if (value === null) continue
    lines.push(`${key}=${envValue(value)}`)
  }

  for (const [key, value] of Object.entries(entries)) {
    if (seen.has(key) || value === null) continue
    lines.push(`${key}=${envValue(value)}`)
  }

  const content = lines.join('\n').replace(/\n{3,}/g, '\n\n')
  await writeSecretFile(envFilePath, content.endsWith('\n') ? content : `${content}\n`)
}
