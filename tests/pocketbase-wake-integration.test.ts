/**
 * specs/018's wake-on-request (ACTIVE/RESTING/ASLEEP), against real Docker and a real database.
 * Skipped unless asked:
 *   DATABASE_URL=<throwaway database> POCKETBASE_WAKE_INTEGRATION=1 npx vitest run tests/pocketbase-wake-integration
 *
 * What this proves that the mocked unit tests (pocketbase-wake.test.ts) could not: real siblings
 * really are RESTING or really are running (not a mock saying so), the real router really does
 * nothing for a RESTING wake, and a real backup/restore of an ASLEEP project really leaves it
 * asleep afterward with its container really stopped.
 *
 * Deliberately not re-proven here, because nothing about real Docker changes them (already proven
 * against the real protocol code in engines/pocketbase/test/proxy.test.mjs):
 *   - an ASLEEP project's wake refusing with 503 when the panel is unreachable
 *   - 20 concurrent requests to one ASLEEP project reaching the panel exactly once
 * Both happen entirely in the proxy, before any container is ever touched.
 */
import http from 'node:http'

import { afterAll, describe, expect, it, vi } from 'vitest'

// @/lib/access pulls in next-auth, which this Vitest/Next version combination cannot resolve
// ('next/server' from next-auth's own code) - unrelated to specs/018. decideWake's throttle check
// reads prisma.auditLog directly, not through here, so a real row still lands for this test to see.
vi.mock('@/lib/access', async () => {
  const { prisma } = await import('../src/lib/db')
  return {
    recordAudit: async (entry: { action: string; organizationId?: string | null; targetType?: string | null; targetId?: string | null; metadata?: unknown }) =>
      void (await prisma.auditLog.create({
        data: {
          action: entry.action, organizationId: entry.organizationId ?? null, targetType: entry.targetType ?? null,
          targetId: entry.targetId ?? null, metadata: (entry.metadata ?? undefined) as never,
        },
      })),
  }
})

const wanted = process.env.POCKETBASE_WAKE_INTEGRATION === '1'
process.env.POCKETBASE_PREFIX = 'mbpb-w'
process.env.POCKETBASE_PROXY_BIND = '127.0.0.1:18953'
delete process.env.SMBT_PROJECT_DOMAIN
delete process.env.AUTH_URL
delete process.env.NEXTAUTH_URL

describe.skipIf(!wanted)('PocketBase wake-on-request against real Docker', async () => {
  const { pocketbaseEngine: engine, syncRoutes } = await import('../src/lib/engines/pocketbase')
  const { decideWake } = await import('../src/lib/engines/pocketbase/wake')
  const { containerState } = await import('../src/lib/engines/pocketbase/docker')
  const { prisma } = await import('../src/lib/db')
  const { run } = await import('../src/lib/shell')
  const { writeAccountLimits } = await import('../src/lib/account-capacity')

  const email = `wake-${Date.now()}@example.com`
  let owner = ''
  const slugs: Record<string, string> = {}
  const hosts: Record<string, string> = {}

  const call = (host: string, path = '/api/health') =>
    new Promise<number>((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: 18953, path, headers: { host }, agent: false }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode ?? 0))
      })
      request.on('error', reject)
      request.end()
    })

  const row = (id: string) => prisma.project.findUniqueOrThrow({ where: { id } })
  const stopDirectly = (slug: string) => run('docker', ['stop', `${slug}-pb`])

  afterAll(async () => {
    for (const project of await prisma.project.findMany({ where: { ownerId: owner } })) {
      await engine.delete(project).catch((error) => console.error(error))
    }
    await prisma.user.deleteMany({ where: { id: owner } })
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    await run('docker', ['rm', '-f', 'mbpb-w-proxy', 'mbpb-w-controller'])
    await run('docker', ['network', 'rm', 'mbpb-w-front', 'mbpb-w-ctl'])
  }, 180_000)

  it('ACTIVE/RESTING/ASLEEP: sleeps the right sibling, refuses when none qualify, and leaves an asleep project asleep through a backup and restore', async () => {
    owner = (await prisma.user.create({ data: { email, projectLimit: 2 } })).id

    // Raised just long enough to get a real third database onto the account - this account's
    // real fleet, not a faked count - then put back to the real limit below.
    await writeAccountLimits({ activeLimit: 3, totalLimit: 12 })
    for (const name of ['A', 'B', 'C']) {
      const created = await engine.create({ name: `Wake ${name}`, ownerId: owner, organizationId: null })
      slugs[name] = created.project.slug
      hosts[name] = new URL(created.credentials!.find((d) => d.label === 'Admin page')!.value).hostname
    }
    expect((await prisma.project.count({ where: { ownerId: owner, status: 'active' } }))).toBe(3)

    // The real limit, same as every other account - B is now one too many.
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })

    // B is put to sleep directly (today's stand-in for auto-sleep, item 2, not built yet): a real
    // ASLEEP project, not merely RESTING - its container is down and its row says so.
    const bId = (await prisma.project.findFirstOrThrow({ where: { slug: slugs.B } })).id
    await prisma.project.update({ where: { id: bId }, data: { status: 'asleep' } })
    await stopDirectly(slugs.B)
    await syncRoutes()

    // A and C both genuinely running: no slot free, and nothing RESTING to free one from.
    expect(await decideWake(slugs.B)).toEqual({ ok: false })
    expect((await row(bId)).status).toBe('asleep')
    expect(
      await prisma.auditLog.findFirst({ where: { action: 'pocketbase.wake_refused', targetId: bId } })
    ).not.toBeNull()

    // A goes RESTING - the proxy's own idle reap, simulated directly, exactly what it would do.
    await stopDirectly(slugs.A)
    const aId = (await prisma.project.findFirstOrThrow({ where: { slug: slugs.A } })).id
    expect((await row(aId)).status).toBe('active') // RESTING is a container fact, not a row change

    // Now a slot can be freed: A sleeps (status only - its container was already down), B wakes.
    expect(await decideWake(slugs.B)).toEqual({ ok: true })
    expect((await row(aId)).status).toBe('asleep')
    expect((await row(bId)).status).toBe('active')
    expect((await containerState(slugs.B))?.running).toBe(true)

    // B, now active again, answers through the real router with no further panel call needed.
    expect(await call(hosts.B)).toBe(200)

    // A backup and a restore of A - genuinely ASLEEP, not merely RESTING - must leave it exactly
    // as asleep as it was, container included: whileClosed only ever restarts what it found
    // running when it began (specs/018's "ends in the state it started in").
    const { backupId } = await engine.backup(await row(aId))
    expect((await row(aId)).status).toBe('asleep')
    expect((await containerState(slugs.A))?.running).toBe(false)
    await engine.restore(await row(aId), backupId)
    expect((await row(aId)).status).toBe('asleep')
    expect((await containerState(slugs.A))?.running).toBe(false)
  }, 600_000)
})
