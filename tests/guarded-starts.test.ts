/**
 * specs/018: every call that actually starts a project's containers must go through the
 * full-server guard and the account's active-slot limit (`guardedStart`, or the functions built
 * on it: `deployProject`, `resumeProject`). A source scan, not a mocked call, so a new start call
 * added anywhere else fails here rather than quietly skipping both checks.
 *
 * The allowed call sites below are each inside one of:
 *  - `deployProjectLocked` / `resumeProjectLocked` (src/lib/project.ts) — only ever reached
 *    through `deployProject`/`resumeProject`, which wrap them in `guardedStart`.
 *  - `create` / `start` (src/lib/engines/pocketbase/index.ts) — wrapped in `guardedStart` inline.
 *  - `whileClosed` and what it calls (`upgrade`, `restore`; src/lib/engines/pocketbase/index.ts)
 *    — these briefly stop an *already-active* project for maintenance and put it back to
 *    whatever it was before (only if it was already running); they claim no new active slot or
 *    new capacity, so they are exempt on purpose, not by oversight.
 *
 * Add a new entry here, with the same reasoning, only after checking it really does not need the
 * guard — otherwise route it through `guardedStart` instead.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.join(__dirname, '..', 'src')

// A quoted string handed to a shell call, or the PocketBase low-level helper — not a mention in a
// comment or an error message's advice to the person reading it.
const LOW_LEVEL_START = /'docker compose (start|up)[^']*'|\.startAndWait\(/

const ALLOWED: Record<string, number[]> = {
  'lib/project.ts': [701, 874, 877],
  'lib/engines/pocketbase/index.ts': [108, 185, 220, 261, 294],
}

function scan(file: string): number[] {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  return text.split('\n').flatMap((line, i) => (LOW_LEVEL_START.test(line) ? [i + 1] : []))
}

describe('every low-level container start is a reviewed, guarded one', () => {
  it('matches the allowed call sites exactly, file by file', () => {
    for (const [file, allowedLines] of Object.entries(ALLOWED)) {
      expect(scan(file), file).toEqual(allowedLines)
    }
  })

  it('finds no low-level start call outside the files above', () => {
    const files = fs
      .readdirSync(ROOT, { recursive: true })
      .filter((entry): entry is string => typeof entry === 'string' && entry.endsWith('.ts') && !entry.includes('.test.'))
    const unexpected = files
      .map((file) => file.split(path.sep).join('/'))
      .filter((file) => !(file in ALLOWED))
      .filter((file) => scan(file).length > 0)
    expect(unexpected).toEqual([])
  })
})
