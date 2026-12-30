import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/** The entrypoint's choice of database, with the migration and the settings file stood in. */
const script = readFileSync('scripts/docker-entrypoint.sh', 'utf8')
const choice = script.slice(script.indexOf('system_dir='), script.indexOf('if [ -z "$DATABASE_URL" ]'))

function start(marks: string[], settings = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'entry-'))
  mkdirSync(path.join(root, 'system'))
  mkdirSync(path.join(root, 'shared'))
  for (const mark of marks) writeFileSync(path.join(root, mark, 'master-in-use'), '')
  if (settings) writeFileSync(path.join(root, 'env'), "DATABASE_URL='master'\n")
  const run = spawnSync('sh', ['-c', `set -e\nnode() { return 1; }\nDATABASE_URL=old\nSYSTEM_DIR=${root}/system\n${choice.replaceAll('/secrets/env', `${root}/env`)}\necho "$DATABASE_URL"`], { encoding: 'utf8' })
  return { status: run.status, database: run.stdout.trim() }
}

describe('which database the panel starts on', () => {
  it('stays on the old one until the data was moved', () => {
    expect(start([]).database).toBe('old')
  })

  it('never goes back on its own, whichever mark is left', () => {
    for (const marks of [['system', 'shared'], ['system'], ['shared']]) expect(start(marks).database).toBe('master')
  })

  it('stops with an error rather than serve the old data when the settings are gone', () => {
    const run = start(['shared'], false)
    expect(run.status).toBe(1)
    expect(run.database).toBe('')
  })
})
