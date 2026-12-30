/**
 * specs/018, against a real database — the mocked-count tests elsewhere in this suite could not
 * have caught the self-counting bug (a just-created or just-redeployed row counting itself), since
 * the mock decides what `project.count` returns; only a real query over real rows does. Same
 * pattern as the PocketBase engine's own real-Docker test:
 *   DATABASE_URL=<throwaway database> ACCOUNT_CAPACITY_INTEGRATION=1 npx vitest run tests/account-capacity-real-db
 *
 * Walks exactly the coordinator's scenario: make 1, make 2, refuse 3, pause 1, start 3, redeploy
 * one of two.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const wanted = process.env.ACCOUNT_CAPACITY_INTEGRATION === '1'

describe.skipIf(!wanted)('account capacity against a real database', async () => {
  const { prisma } = await import('../src/lib/db')
  const { claimActiveSlot, writeAccountLimits } = await import('../src/lib/account-capacity')

  let ownerId = ''
  const projectIds: string[] = []

  const makeRow = async (status: 'stopped' | 'paused' = 'stopped') =>
    (
      await prisma.project.create({
        data: { name: 'p', slug: `acct-cap-${Date.now()}-${Math.random().toString(36).slice(2)}`, ownerId, status },
      })
    ).id

  beforeAll(async () => {
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    const owner = await prisma.user.create({ data: { email: `acct-cap-${Date.now()}@example.test`, projectLimit: 2 } })
    ownerId = owner.id
  })

  afterAll(async () => {
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } })
    await prisma.user.delete({ where: { id: ownerId } }).catch(() => undefined)
  })

  it('make 1, make 2, refuse 3, pause 1, start 3, redeploy one of two', async () => {
    const p1 = await makeRow()
    projectIds.push(p1)
    const p2 = await makeRow()
    projectIds.push(p2)

    // Make 1: claiming the first active slot must not be refused by counting the row itself.
    expect(await claimActiveSlot(ownerId, p1)).toEqual({ ok: true })
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p1 } })).status).toBe('provisioning')

    // Make 2: the second slot, same thing — p1 (now provisioning) must count against the limit,
    // but p2 must not count against itself.
    expect(await claimActiveSlot(ownerId, p2)).toEqual({ ok: true })
    await prisma.project.update({ where: { id: p2 }, data: { status: 'active' } })

    // Refuse 3: a third row, both others active/provisioning, must be refused.
    const p3 = await makeRow()
    projectIds.push(p3)
    const refused = await claimActiveSlot(ownerId, p3)
    expect(refused).toEqual(expect.objectContaining({ ok: false, status: 403 }))

    // Pause 1: p1 goes dormant, freeing a slot.
    await prisma.project.update({ where: { id: p1 }, data: { status: 'paused' } })

    // Start 3: now admitted.
    expect(await claimActiveSlot(ownerId, p3)).toEqual({ ok: true })
    await prisma.project.update({ where: { id: p3 }, data: { status: 'active' } })

    // Redeploy one of two: p3 (already active) claiming again must not be refused for counting
    // itself alongside the other active one (p2).
    expect(await claimActiveSlot(ownerId, p3)).toEqual({ ok: true })
  })
})
