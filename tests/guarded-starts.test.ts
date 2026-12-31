/**
 * specs/018: every call that actually starts a project's containers must go through the
 * full-server guard and the account's active-slot limit (`guardedStart`, or the functions built
 * on it: `deployProject`, `resumeProject`, PocketBase's `create`/`start`). A source scan, not a
 * mocked call, so a new start call added anywhere else fails here rather than quietly skipping
 * both checks. Allowed by the enclosing function's name, not by line number, so an edit above a
 * call site does not itself break this test.
 *
 * Catches a quoted shell string ('docker compose start ...'), a template-built one
 * (`docker compose ${...}`), an argument-list one (['up', ...] / ['start', ...]), and the
 * PocketBase low-level helper (.startAndWait(). A prose mention in a comment or an error message
 * is not any of these.
 *
 * The allowed functions, and why each needs no guard of its own:
 *  - `deployProjectLocked` / `resumeProjectLocked` (project.ts) — only ever reached through
 *    `deployProject`/`resumeProject`, which wrap them in `guardedStart`.
 *  - `create` / `start` (pocketbase/index.ts) — wrapped in `guardedStart` inline.
 *  - `whileClosed`, `upgrade`, `restore` (pocketbase/index.ts) — briefly stop an *already-active*
 *    project for maintenance and put it back to whatever it was before (only if it was already
 *    running); they claim no new active slot or new capacity.
 *  - `compose`, `startServices`, `recreateServices`, `applyServiceGroups` (service-groups.ts) —
 *    start, stop or recreate individual *services* of an already-active project (storage/imgproxy
 *    during a restore, the per-project service toggle, picking up a changed environment
 *    variable); none of them change whether the project itself is active, so none claim a slot.
 *  - `restoreTo` (pitr.ts), `upgradeProject` (upgrade.ts) — the Supabase-engine equivalents of
 *    `whileClosed`/`upgrade` above: PITR and an in-place version upgrade both restart an
 *    already-active project's own containers, claiming nothing new.
 *  - `addToPooler` (pooler.ts), `ensureRouter` (pocketbase/docker.ts) — restart shared platform
 *    infrastructure (the connection pooler, the PocketBase router), not any one project's
 *    containers; there is no per-account slot to claim here at all.
 *  - `startAndWait` (pocketbase/docker.ts) — the low-level primitive itself, only ever reached
 *    through one of the guarded or already-exempt functions above.
 *
 * Add a new entry here, with the same reasoning, only after checking it really does not need the
 * guard — otherwise route it through `guardedStart` instead.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.join(__dirname, '..', 'src')

const LOW_LEVEL_START =
  /'docker compose (start|up)[^']*'|`docker compose \$\{|\[\s*['"](?:up|start)['"]|\.startAndWait\(/

const ALLOWED: Record<string, string[]> = {
  'lib/project.ts': ['deployProjectLocked', 'resumeProjectLocked'],
  'lib/engines/pocketbase/index.ts': ['create', 'start', 'whileClosed', 'upgrade', 'restore'],
  'lib/service-groups.ts': ['compose', 'startServices', 'recreateServices', 'applyServiceGroups'],
  'lib/pitr.ts': ['restoreTo'],
  'lib/upgrade.ts': ['upgradeProject'],
  'lib/pooler.ts': ['addToPooler'],
  // Replaces only what was running; what was stopped is created and left stopped.
  'lib/private-network-apply.ts': ['recreate'],
  'lib/engines/pocketbase/docker.ts': ['ensureRouter', 'startAndWait'],
}

// Matches both a standalone function and an object/class method's shorthand definition — never a
// control-flow keyword that happens to look the same (if/for/while/switch/catch/function-as-a-call).
const CONTROL_FLOW = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return'])
const FUNCTION_HEADER = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)|^\s*(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{?\s*$/

function enclosingFunction(lines: string[], matchIndex: number): string | null {
  for (let i = matchIndex; i >= 0; i--) {
    const found = lines[i].match(FUNCTION_HEADER)
    const name = found?.[1] ?? found?.[2]
    if (name && !CONTROL_FLOW.has(name)) return name
  }
  return null
}

function scan(file: string): { line: number; fn: string | null }[] {
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n')
  return lines.flatMap((line, i) => (LOW_LEVEL_START.test(line) ? [{ line: i + 1, fn: enclosingFunction(lines, i) }] : []))
}

describe('every low-level container start is a reviewed, guarded one', () => {
  it('matches the allowed functions exactly, file by file, and finds at least one real call site each', () => {
    for (const [file, allowedFns] of Object.entries(ALLOWED)) {
      const found = scan(file)
      expect(found.length, `${file}: expected at least one low-level start call`).toBeGreaterThan(0)
      for (const { line, fn } of found) {
        expect(fn, `${file}:${line} is a low-level start call outside any of ${allowedFns.join(', ')}`).not.toBeNull()
        expect(allowedFns, `${file}:${line} (in ${fn}) is not on the allowed list`).toContain(fn)
      }
    }
  })

  it('finds no low-level start call outside the files above', () => {
    const files = fs
      .readdirSync(ROOT, { recursive: true })
      .filter((entry): entry is string => typeof entry === 'string' && entry.endsWith('.ts') && !entry.includes('.test.'))
      .map((file) => file.split(path.sep).join('/'))
    const unexpected = files.filter((file) => !(file in ALLOWED) && scan(file).length > 0)
    expect(unexpected).toEqual([])
  })
})
