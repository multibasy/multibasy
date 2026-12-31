import { readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { MASTER_CHECKS, answers, masterHealth } from '@/lib/master-health'

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(path.join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [path.join(dir, entry.name)] : []
  )

describe('the master database in the system view', () => {
  it('asks every service the stack runs', () => {
    const compose = readFileSync('docker-compose.yml', 'utf8')
    for (const { host } of MASTER_CHECKS) expect(compose).toContain(`\n  ${host.replace(/-private$/, '')}:\n`)
    expect(MASTER_CHECKS).toHaveLength(10)
  })

  it('reports one that is down without failing the others', async () => {
    const report = await masterHealth(async (check) => check.host !== 'storage')
    expect(report.filter((s) => !s.up).map((s) => s.name)).toEqual(['Storage'])
  })

  it('tells an open port from a closed one', async () => {
    const server = createServer().listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as { port: number }
    expect(await answers({ name: 'x', host: '127.0.0.1', port })).toBe(true)
    await new Promise((resolve) => server.close(resolve))
    expect(await answers({ name: 'x', host: '127.0.0.1', port })).toBe(false)
  })

  // It has no row in `projects`, so the routes that delete, pause, rename or idle projects cannot
  // reach it. This keeps it that way: the code that knows of it only shows it, opens its Studio and
  // copies it to the vault.
  it('is known only to code that shows it, opens its Studio or backs it up', () => {
    const known = sources('src').filter((file) => /from '(@\/lib|\.)\/master(-health)?'/.test(readFileSync(file, 'utf8')))
    expect(known.sort()).toEqual([
      'src/app/api/studio-auth/finish/route.ts',
      'src/app/api/studio-auth/start/route.ts',
      'src/app/gateway/studio/[slug]/[[...rest]]/route.ts',
      'src/components/master-database-card.tsx',
      'src/lib/backup-scheduler-runtime.ts',
      'src/lib/studio-access.ts',
      'src/lib/traefik.ts',
      'src/lib/vault.ts',
      'src/lib/wal.ts',
    ])
  })
})
