import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const script = readFileSync('install.sh', 'utf8')
const compose = readFileSync('docker-compose.yml', 'utf8')
const block = (name: string) => compose.slice(compose.indexOf(`\n${name}:\n`) + name.length + 3).split(/\n(?=\S)/)[0]
const names = (text: string) => [...text.matchAll(/^ {2}([a-z][a-z0-9_-]*):/gm)].map((m) => m[1])
const listed = (variable: string) => script.match(new RegExp(`^${variable}='([^']*)'`, 'm'))![1].split(' ')

describe('install.sh and the master database', () => {
  it('takes every service and volume of the stack from the compose file', () => {
    // system-init has its own block in the installer; the panel is the installer's own.
    expect(['system-init', 'db', ...listed('MASTER_SERVICES'), 'panel'].sort()).toEqual(names(block('services')).sort())
    // postgres_data is the old panel database, which the installer keeps in a folder.
    expect([...listed('MASTER_VOLUMES'), 'postgres_data'].sort()).toEqual(names(block('volumes')).sort())
  })

  it('keeps the database of earlier releases as it was, for the panel to copy from', () => {
    expect(script).toContain('POSTGRES_DIR:-$DATA_DIR/postgres}:/var/lib/postgresql/data')
    expect(script).toContain('@postgres:5432/supabase_multitenant')
    expect(script).not.toContain('old-database')
  })
})
