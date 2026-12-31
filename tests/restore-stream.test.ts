/**
 * A restore that breaks off half way is rolled back.
 *
 * Runs with PG_TEST=1 (needs docker): one container of its own, no published port.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { restoreInOneTransaction } from '@/lib/restore-script'

const IMAGE = process.env.PG_IMAGE ?? 'supabase/postgres:17.6.1.136'
const DB = `mb-stream-${process.pid}-db`
const docker = (args: string[], input?: string) => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
const sql = (query: string) => docker(['exec', '-i', DB, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], query).trim()
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const running = () => docker(['exec', DB, 'sh', '-c', 'cat /proc/[0-9]*/cmdline 2>/dev/null | tr "\\0" " " | grep -c -E "(p)sql -X|(p)g_restore --restrict" || true']).trim()
/** What is still there ten seconds later: a restore leaves no process in a project's database container. */
const leftBehind = async () => {
  for (let i = 0; i < 20 && running() !== '0'; i++) await sleep(500)
  return running()
}
const STATE = "select (select count(*) from public.keep) || ' ' || (select count(*) from public.big) || ' ' || (select count(*) from pg_locks where relation in ('public.keep'::regclass, 'public.big'::regclass) and pid <> pg_backend_pid())"
const UNCHANGED = '1 1 0'
/** Empties a table, then waits, so that pg_restore is still writing when the test acts. */
const BEFORE = 'truncate public.keep;\nselect pg_sleep(5);'
const restore = (dump: string, extra: Partial<Parameters<typeof restoreInOneTransaction>[0]> = {}) =>
  restoreInOneTransaction({ container: DB, database: 'postgres', dump: ['--no-owner', '--no-acl', '--clean', '--if-exists', dump], before: BEFORE, after: '', ...extra })

describe.runIf(process.env.PG_TEST === '1')('a restore that breaks off', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    docker(['run', '-d', '--rm', '--name', DB, '--cpus', '2', '-e', 'POSTGRES_PASSWORD=test-only-password', IMAGE])
    for (let i = 0; ; i++) {
      try {
        if (docker(['logs', DB]).includes('PostgreSQL init process complete') && sql('select 1') === '1') break
      } catch {}
      if (i > 120) throw new Error('database did not start')
      await sleep(1000)
    }
    sql('create table public.big as select g as n, md5(g::text) as m from generate_series(1, 300000) g')
    docker(['exec', DB, 'pg_dump', '-h', '127.0.0.1', '-U', 'postgres', '-Fc', '-t', 'public.big', '-f', '/tmp/big.dump', 'postgres'])
    docker(['exec', DB, 'sh', '-c', 'head -c 1000000 /tmp/big.dump > /tmp/half.dump'])
    sql('truncate public.big; insert into public.big values (1, null); create table public.keep (n int); insert into public.keep values (1)')
  }, 400_000)

  afterAll(() => {
    try {
      docker(['rm', '-f', DB])
    } catch {}
  })

  it('rolls back when pg_restore is killed', async () => {
    const done = expect(restore('/tmp/big.dump')).rejects.toThrow(/pg_restore/)
    await sleep(2000)
    // Not the blocking call: the restore's stream has to keep being read meanwhile.
    await promisify(execFile)('docker', ['exec', DB, 'sh', '-c', 'for p in /proc/[0-9]*; do grep -qa "[p]g_restore" $p/cmdline 2>/dev/null && kill -9 ${p#/proc/}; done; true'])
    await done
    expect(await leftBehind()).toBe('0')
    expect(sql(STATE)).toBe(UNCHANGED)
  })

  it('leaves no pg_restore behind when psql fails early in a large dump', async () => {
    await expect(restore('/tmp/big.dump', { before: 'select 1/0;' })).rejects.toThrow(/division by zero/)
    expect(await leftBehind()).toBe('0')
    expect(sql(STATE)).toBe(UNCHANGED)
  })

  it('rolls back a truncated archive', async () => {
    await expect(restore('/tmp/half.dump')).rejects.toThrow(/pg_restore/)
    expect(sql(STATE)).toBe(UNCHANGED)
  })

  it('ends by itself when the panel dies', async () => {
    const script = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'mb-stream-')), 'panel.ts')
    await fs.writeFile(script, `
      import { restoreInOneTransaction } from '${path.resolve('src/lib/restore-script.ts')}'
      restoreInOneTransaction({ container: '${DB}', database: 'postgres', dump: ['--clean', '--if-exists', '/tmp/big.dump'], before: ${JSON.stringify(BEFORE)}, after: '' })
    `)
    const panel = spawn('npx', ['vite-node', script], { detached: true, stdio: 'ignore' })
    for (let i = 0; i < 100 && running() === '0'; i++) await sleep(200)
    await sleep(1000)
    expect(running()).not.toBe('0')
    process.kill(-panel.pid!, 'SIGKILL')
    for (let i = 0; i < 60 && running() !== '0'; i++) await sleep(500)
    expect(running()).toBe('0')
    expect(sql(STATE)).toBe(UNCHANGED)
  })

  it('stops when told to, and gives the space back', async () => {
    const size = () => Number(sql('select pg_database_size(current_database())'))
    const start = size()
    let asked = 0
    await expect(
      restore('/tmp/big.dump', { before: 'create table public.filler as select repeat(md5(g::text), 30) t from generate_series(1, 100000) g;\nselect pg_sleep(30);', stop: async () => (++asked > 3 ? 'no room' : null), every: 1000 })
    ).rejects.toThrow(/no room/)
    expect(await leftBehind()).toBe('0')
    expect(sql(STATE)).toBe(UNCHANGED)
    expect(size() - start).toBeLessThan(2 * 1024 * 1024)
  })
})
