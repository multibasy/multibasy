/**
 * Does a full token's POST /v1/projects/<ref>/database/query run several statements as ONE
 * transaction? The route sends a full token's query through `writeQuery` (src/lib/v1-sql.ts →
 * src/lib/readonly-sql.ts), which hands the whole string to `pg` as a simple query with no
 * parameters. Postgres wraps a multi-statement simple query in an implicit transaction unless
 * explicit transaction control appears. These tests prove the two cases against the real image:
 * an error in the middle leaves nothing, with or without explicit `begin ... commit`.
 *
 * Needs Docker, like the read-only SQL suite: PG_TEST=1 npx vitest run tests/database-query-transactions.test.ts
 */
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { writeQuery } from '@/lib/readonly-sql'

const IMAGE = process.env.PG_IMAGE ?? 'supabase/postgres:17.6.1.136'
const NAME = `mb-tx-test-${process.pid}`
const docker = (args: string[], input?: string) =>
  execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
const admin = (sql: string) =>
  docker(['exec', '-i', NAME, 'psql', '-h', '127.0.0.1', '-U', 'supabase_admin', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'], sql).trim()

describe.runIf(process.env.PG_TEST === '1')('several statements in one full-token query', { timeout: 90_000 }, () => {
  beforeAll(async () => {
    docker(['run', '-d', '--rm', '--name', NAME, '--cpus', '2', '-e', 'POSTGRES_PASSWORD=test-only-password', IMAGE])
    for (let i = 0; ; i++) {
      try {
        // Ready for good only once the init scripts have run and the server has restarted.
        if (admin('select 1') === '1' && docker(['logs', NAME]).includes('PostgreSQL init process complete')) break
      } catch {}
      if (i > 90) throw new Error('database did not start')
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    admin('create table public.tx_log(n int);')
  }, 180_000)

  afterAll(() => {
    try {
      docker(['rm', '-f', NAME])
    } catch {}
  })

  const count = () => Number(admin('select count(*) from public.tx_log'))
  const write = (sql: string) => writeQuery(NAME, 'postgres', sql)

  it('an error in the middle leaves nothing (implicit transaction)', async () => {
    expect(count()).toBe(0)
    await expect(
      write(
        'insert into public.tx_log values (1); insert into public.tx_log values (2); ' +
          'insert into public.missing_table values (3); insert into public.tx_log values (4);',
      ),
    ).rejects.toThrow()
    expect(count()).toBe(0)
  })

  it('the same with explicit begin ... commit leaves nothing either', async () => {
    await expect(
      write(
        'begin; insert into public.tx_log values (1); insert into public.tx_log values (2); ' +
          'insert into public.missing_table values (3); commit;',
      ),
    ).rejects.toThrow()
    expect(count()).toBe(0)
  })

  it('a commit of its own ends the transaction: what was before it stays', async () => {
    const before = count()
    await expect(
      write('insert into public.tx_log values (20); commit; insert into public.missing_table values (21)'),
    ).rejects.toThrow()
    expect(count()).toBe(before + 1)
  })

  it('a successful multi-statement query commits as one, and explicit begin/commit works too', async () => {
    const before = count()
    await write('insert into public.tx_log values (10); insert into public.tx_log values (11)')
    expect(count()).toBe(before + 2)
    await write('begin; insert into public.tx_log values (12); commit')
    expect(count()).toBe(before + 3)
  })
})
