/**
 * The engine contract against real Docker and a real panel database. Skipped unless asked:
 *   DATABASE_URL=<throwaway database> POCKETBASE_INTEGRATION=1 npx vitest run tests/pocketbase-engine
 */
import http from 'node:http'

import { afterAll, describe, expect, it, vi } from 'vitest'

type Answer = { token?: string; items?: { title: string }[]; trustedProxy?: { headers: string[] } }

const wanted = process.env.POCKETBASE_INTEGRATION === '1'
process.env.POCKETBASE_PREFIX = 'mbpb-t'
process.env.POCKETBASE_PROXY_BIND = '127.0.0.1:18952'
delete process.env.SMBT_PROJECT_DOMAIN
delete process.env.AUTH_URL
delete process.env.NEXTAUTH_URL

// One start can be made to fail, to see the way back.
const fault = vi.hoisted(() => ({ starts: 0 }))
vi.mock('../src/lib/engines/pocketbase/docker', async (original) => {
  const actual = await original<typeof import('../src/lib/engines/pocketbase/docker')>()
  return {
    ...actual,
    startAndWait: async (slug: string) => {
      if (fault.starts > 0) { fault.starts -= 1; throw new Error('made to fail') }
      return actual.startAndWait(slug)
    },
  }
})

describe.skipIf(!wanted)('PocketBase engine on real Docker', async () => {
  const { pocketbaseEngine: engine } = await import('../src/lib/engines/pocketbase')
  const { prisma } = await import('../src/lib/db')
  const { run } = await import('../src/lib/shell')
  const email = `engine-${Date.now()}@example.com`
  let owner = ''
  let slug = ''

  const call = (host: string, path: string, options: { method?: string; token?: string; body?: unknown } = {}) =>
    new Promise<{ status: number; body: Answer }>((resolve, reject) => {
      const headers: Record<string, string> = { host, 'content-type': 'application/json' }
      if (options.token) headers.authorization = options.token
      const request = http.request({ host: '127.0.0.1', port: 18952, path, method: options.method ?? 'GET', headers, agent: false }, (response) => {
        let text = ''
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => {
          let body = {} as Answer
          try { body = JSON.parse(text) as Answer } catch {}
          resolve({ status: response.statusCode ?? 0, body })
        })
      })
      request.on('error', reject)
      request.end(options.body ? JSON.stringify(options.body) : undefined)
    })

  afterAll(async () => {
    for (const project of await prisma.project.findMany({ where: { ownerId: owner } })) {
      await engine.delete(project).catch((error) => console.error(error))
    }
    await prisma.user.deleteMany({ where: { id: owner } })
    await run('docker', ['rm', '-f', 'mbpb-t-proxy', 'mbpb-t-controller'])
    await run('docker', ['network', 'rm', 'mbpb-t-front', 'mbpb-t-ctl'])
  }, 120_000)

  it('creates, signs in, stops, starts, backs up, restores and deletes a project', async () => {
    owner = (await prisma.user.create({ data: { email } })).id
    const began = Date.now()
    const created = await engine.create({ name: 'Engine Test', ownerId: owner, organizationId: null })
    console.log(`created in ${Date.now() - began} ms`)
    slug = created.project.slug
    const row = () => prisma.project.findUniqueOrThrow({ where: { id: created.project.id } })
    const value = (label: string) => created.credentials!.find((detail) => detail.label === label)!.value
    const host = new URL(value('Admin page')).hostname
    expect(host).toBe('engine-test.localhost')
    expect(await engine.adminUrl(await row())).toBe(value('Admin page'))

    const signIn = async () => {
      const answer = await call(host, '/api/collections/_superusers/auth-with-password', { method: 'POST', body: { identity: email, password: value('Admin password') } })
      expect(answer.status).toBe(200)
      return answer.body.token!
    }
    let token = await signIn()
    expect((await call(host, '/_/')).status).toBe(200)
    const settings = await call(host, '/api/settings', { token })
    expect(settings.body.trustedProxy?.headers).toEqual(['X-Real-IP'])
    expect((await call(host, '/api/collections', { method: 'POST', token, body: { name: 'notes', type: 'base', fields: [{ name: 'title', type: 'text' }] } })).status).toBe(200)
    const add = (title: string) => call(host, '/api/collections/notes/records', { method: 'POST', token, body: { title } })
    const titles = async () => (await call(host, '/api/collections/notes/records', { token })).body.items!.map((item) => item.title).sort()
    await add('kept')
    expect(await engine.status(await row())).toBe('running')

    await engine.stop(await row())
    expect(await engine.status(await row())).toBe('paused')
    expect((await call(host, '/api/health')).status).toBe(503)

    // A resume that fails: the row goes back to paused, not stuck on provisioning, and the
    // container stays down - so the slot it would have claimed is freed, not held (specs/018).
    fault.starts = 1
    await expect(engine.start(await row())).rejects.toThrow('made to fail')
    expect((await row()).status).toBe('paused')
    expect((await run('docker', ['inspect', '-f', '{{.State.Running}}', `${slug}-pb`])).stdout.trim()).toBe('false')

    await engine.start(await row())
    expect(await engine.status(await row())).toBe('running')

    // A redeploy refused by the full-server guard touches nothing: the row stays active, and the
    // database everyone is already using keeps running right through the refusal.
    const { writeCapacityFloors } = await import('../src/lib/server-capacity')
    await writeCapacityFloors({ memoryFloorGb: 999_999, diskFloorGb: 0 })
    await expect(engine.start(await row())).rejects.toThrow(/memory/i)
    expect((await row()).status).toBe('active')
    expect((await call(host, '/api/health')).status).toBe(200)
    await writeCapacityFloors({ memoryFloorGb: 6, diskFloorGb: 100 })

    const { backupId } = await engine.backup(await row())
    token = await signIn()
    await add('later')
    expect(await titles()).toEqual(['kept', 'later'])
    await engine.restore(await row(), backupId)
    token = await signIn()
    expect(await titles()).toEqual(['kept'])

    // Asleep (stopped, not paused): a backup leaves it asleep and a request wakes it.
    await run('docker', ['stop', `${slug}-pb`])
    expect(await engine.status(await row())).toBe('sleeping')
    await engine.backup(await row())
    expect(await engine.status(await row())).toBe('sleeping')
    expect((await call(host, '/api/health')).status).toBe(200)

    const usage = await engine.usage(await row())
    expect(usage.diskBytes).toBeGreaterThan(0)
    expect(usage.memoryBytes).toBeGreaterThan(0)
    expect((await engine.logs(await row(), { tail: 5 })).length).toBeGreaterThan(0)
    expect(await engine.upgrade(await row(), null)).toEqual({ upgraded: false, rolledBack: false })

    // An older release exists in this test's catalogue only.
    const catalogue = (await import('../engines/pocketbase/versions.json')).default as { versions: Record<string, { sha256: string }> }
    const older = (await import('../engines/pocketbase/test/older-release.json')).default
    catalogue.versions[older.version] = { sha256: older.sha256 }
    const version = async () => (await run('docker', ['exec', `${slug}-pb`, '/pb/pocketbase', '--version'])).stdout.trim().split(' ').pop()
    expect(await engine.upgrade(await row(), older.version)).toEqual({ upgraded: true, rolledBack: false })
    expect((await row()).engineVersion).toBe(older.version)
    expect(await version()).toBe(older.version)

    fault.starts = 1
    expect(await engine.upgrade(await row(), null)).toEqual({ upgraded: false, rolledBack: true })
    expect((await row()).engineVersion).toBe(older.version)
    expect(await version()).toBe(older.version)
    token = await signIn()
    expect(await titles()).toEqual(['kept'])

    expect(await engine.upgrade(await row(), null)).toEqual({ upgraded: true, rolledBack: false })
    expect(await version()).not.toBe(older.version)
    token = await signIn()
    expect(await titles()).toEqual(['kept'])

    await engine.delete(await row())
    expect((await call(host, '/api/health')).status).toBe(404)
    for (const [kind, name] of [['container', `${slug}-pb`], ['volume', `${slug}-pbdata`], ['network', `${slug}_default`]]) {
      expect((await run('docker', [kind, 'inspect', name])).code, kind).not.toBe(0)
    }
    expect(await prisma.project.findUnique({ where: { id: created.project.id } })).toBeNull()
  }, 600_000)
})
