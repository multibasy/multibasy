import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const script = readFileSync('install.sh', 'utf8')
const compose = readFileSync('docker-compose.yml', 'utf8')
const block = (name: string) => compose.slice(compose.indexOf(`\n${name}:\n`) + name.length + 3).split(/\n(?=\S)/)[0]
const names = (text: string) => [...text.matchAll(/^ {2}([a-z][a-z0-9_-]*):/gm)].map((m) => m[1])
const listed = (variable: string) => script.match(new RegExp(`^${variable}='([^']*)'`, 'm'))![1].split(' ')

describe('install.sh and the master database', () => {
  it('takes every service and volume of the stack from the compose file', () => {
    // system-init has its own block in the installer; the panel is the installer's own.
    expect(['system-init', ...listed('MASTER_SERVICES'), 'panel'].sort()).toEqual(names(block('services')).sort())
    // postgres_data is the old panel database, which the installer keeps in a folder.
    expect([...listed('MASTER_VOLUMES'), 'postgres_data'].sort()).toEqual(names(block('volumes')).sort())
  })

  const guard = script.match(/^old_data=[\s\S]*?^fi$/m)![0]
  const run = (data: string, oldContainer = false) =>
    spawnSync('sh', ['-c', `set -eu\nDATA_DIR=${data}\ndocker() { return ${oldContainer ? 0 : 1}; }\nfail() { echo "Error: $*" >&2; exit 1; }\n${guard}\necho went-on`], { encoding: 'utf8' })

  it('goes on for a new installation and stops for one with a database of an earlier release', () => {
    const data = mkdtempSync(path.join(os.tmpdir(), 'install-'))
    expect(run(data).stdout).toContain('went-on')
    expect(run(data, true).stderr).toContain('nothing was changed')
    spawnSync('mkdir', ['-p', `${data}/postgres`])
    writeFileSync(`${data}/postgres/PG_VERSION`, '16')
    expect(run(data).status).toBe(1)
    spawnSync('mkdir', ['-p', `${data}/system`])
    writeFileSync(`${data}/system/migrated`, '')
    expect(run(data).stdout).toContain('went-on')
  })

  it('looks before anything on the server is changed', () => {
    expect(script.indexOf('old_data=')).toBeLessThan(script.indexOf('docker build'))
    expect(script.indexOf('old_data=')).toBeLessThan(script.indexOf('docker stop'))
  })
})
