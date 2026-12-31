/**
 * The live half of auto-sleep (specs/018). One describe block covers the reconciliation step
 * added for the transfer route's own best-effort stop; the other covers what runOnce actually
 * decides to sleep - the pure decision itself (decideAutoSleep) is covered in auto-sleep.test.ts,
 * this is about feeding it a trustworthy reading per engine.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ project: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() }, user: { findUnique: vi.fn() } }))
vi.mock('@/lib/db', () => ({ prisma: db }))

const docker = vi.hoisted(() => ({ containerState: vi.fn(), readProxyStatusChecked: vi.fn(), stopContainer: vi.fn() }))
vi.mock('@/lib/engines/pocketbase/docker', () => docker)

const capacity = vi.hoisted(() => ({ readAutoSleepDays: vi.fn() }))
vi.mock('@/lib/account-capacity', () => capacity)

const action = vi.hoisted(() => ({ putProjectToSleep: vi.fn() }))
vi.mock('@/lib/auto-sleep-action', () => action)
const access = vi.hoisted(() => ({ recordAudit: vi.fn() }))
vi.mock('@/lib/access', () => access)
vi.mock('@/lib/project-lock', () => ({ withProjectLock: (_key: string, work: () => unknown) => work() }))
const pb = vi.hoisted(() => ({ syncRoutes: vi.fn() }))
vi.mock('@/lib/engines/pocketbase', () => pb)
const mail = vi.hoisted(() => ({ sendAutoSleepMail: vi.fn() }))
vi.mock('@/lib/panel-mail', () => mail)
const cron = vi.hoisted(() => ({ hasCronDatabase: vi.fn() }))
vi.mock('@/lib/cron-database', () => cron)
vi.mock('@/lib/paths', () => ({ getProjectsBasePath: () => '/data/projects' }))
const requests = vi.hoisted(() => ({ readProjectRequestActivity: vi.fn() }))
vi.mock('@/lib/project-requests', () => requests)
const fsp = vi.hoisted(() => ({ readFile: vi.fn() }))
vi.mock('node:fs/promises', () => ({ default: fsp, ...fsp }))

import { runOnce } from '@/lib/auto-sleep-runtime'

type FindManyArgs = { where: { status?: string; owner?: { projectLimit?: null | { not: null } } } }
// stopStrandedAsleepContainers (any owner but a self-registered one) and repairAutoSleepRace (only
// a self-registered one) share the same status: 'asleep' filter now - told apart here by the one
// thing that differs between their two queries, same as the product code itself tells them apart.
const isStrandedQuery = (where: FindManyArgs['where']) => where.status === 'asleep' && where.owner?.projectLimit === null
const isRepairQuery = (where: FindManyArgs['where']) => where.status === 'asleep' && typeof where.owner?.projectLimit === 'object'

describe('runOnce: reconciling an asleep row whose container is still running', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capacity.readAutoSleepDays.mockResolvedValue(2)
    docker.readProxyStatusChecked.mockResolvedValue({ entries: {}, generatedAt: new Date() })
    // Right before acting, a fresh read of the row: still asleep, unless a test says otherwise.
    db.project.findUnique.mockResolvedValue({ status: 'asleep' })
  })

  it('stops a container left running under an asleep row (a transfer whose own stop failed)', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isStrandedQuery(where) ? [{ id: 'stranded-id', slug: 'stranded-slug' }] : [])
    docker.containerState.mockResolvedValue({ running: true })

    await runOnce()

    expect(db.project.findUnique).toHaveBeenCalledWith({ where: { id: 'stranded-id' }, select: { status: true } })
    expect(docker.stopContainer).toHaveBeenCalledWith('stranded-slug')
  })

  it('leaves an asleep project alone once its container is already stopped', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isStrandedQuery(where) ? [{ id: 'already-down-id', slug: 'already-down-slug' }] : [])
    docker.containerState.mockResolvedValue({ running: false })

    await runOnce()

    expect(db.project.findUnique).not.toHaveBeenCalled() // never running: no need to re-check at all
    expect(docker.stopContainer).not.toHaveBeenCalled()
  })

  it('a wake lands in the gap: the row is active by the time it is re-checked, so it is left running', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isStrandedQuery(where) ? [{ id: 'woken-id', slug: 'woken-slug' }] : [])
    docker.containerState.mockResolvedValue({ running: true })
    db.project.findUnique.mockResolvedValue({ status: 'active' }) // decideWake already claimed it

    await runOnce()

    expect(docker.stopContainer).not.toHaveBeenCalled()
  })

  it('one project failing to check or stop does not break the pass for the rest, or auto-sleep itself', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isStrandedQuery(where) ? [{ id: 'broken-id', slug: 'broken-slug' }] : [])
    docker.containerState.mockRejectedValue(new Error('docker unreachable'))

    await expect(runOnce()).resolves.toBeUndefined()
  })
})

describe('runOnce: repairing a self-registered account\'s own asleep-but-running race', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capacity.readAutoSleepDays.mockResolvedValue(2)
    docker.readProxyStatusChecked.mockResolvedValue({ entries: {}, generatedAt: new Date() })
    db.project.findUnique.mockResolvedValue({ status: 'asleep' })
  })

  it('a self-registered candidate missed by putProjectToSleep own recheck: row goes back to active, routes resync, one audit note, no mail', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isRepairQuery(where) ? [{ id: 'raced-id', slug: 'raced-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue({ running: true })

    await runOnce()

    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'raced-id' }, data: { status: 'active' } })
    expect(pb.syncRoutes).toHaveBeenCalled()
    expect(access.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'project.auto_sleep_repair', targetId: 'raced-id' }))
    expect(mail.sendAutoSleepMail).not.toHaveBeenCalled()
  })

  it('never touches it when the container is not running, or unknown', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isRepairQuery(where) ? [{ id: 'resting-id', slug: 'resting-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue(null) // unknown: never guess

    await runOnce()

    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('leaves it asleep if the row already changed (resumed or re-slept) by the time of the re-check', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isRepairQuery(where) ? [{ id: 'changed-id', slug: 'changed-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue({ running: true })
    db.project.findUnique.mockResolvedValue({ status: 'active' }) // already repaired or resumed since

    await runOnce()

    expect(db.project.update).not.toHaveBeenCalled()
  })
})

const candidate = (overrides: Record<string, unknown> = {}) => ({
  id: 'p1', slug: 'p1-slug', name: 'Project One', engine: 'pocketbase', organizationId: 'org1',
  lastActiveAt: null, idleMinutes: null, owner: { id: 'owner1', email: 'owner@x.test', projectLimit: 2 },
  ...overrides,
})

describe('runOnce: deciding whom to sleep', () => {
  const DAY = 24 * 60 * 60 * 1000
  const now = new Date('2027-02-01T00:00:00Z')

  beforeEach(() => {
    vi.clearAllMocks()
    capacity.readAutoSleepDays.mockResolvedValue(2)
    docker.readProxyStatusChecked.mockResolvedValue({ entries: {}, generatedAt: now })
    requests.readProjectRequestActivity.mockResolvedValue({ totalRequests: 0, coveredTo: null })
    db.project.update.mockResolvedValue({})
    db.project.findUnique.mockResolvedValue({ status: 'asleep' }) // the stranded-container re-check; none stranded in these tests
    action.putProjectToSleep.mockResolvedValue(true)
    mail.sendAutoSleepMail.mockResolvedValue({})
    process.env.AUTH_URL = 'https://panel.example.test'
  })

  const run = (rows: ReturnType<typeof candidate>[]) => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) => (where.status === 'active' ? rows : []))
    return runOnce({ now })
  }

  it('never sleeps a PocketBase project with "sleep when idle" turned off, however long its proxy says it has been idle', async () => {
    docker.readProxyStatusChecked.mockResolvedValue({
      entries: { 'p1-slug-pb': { running: false, lastActiveAt: new Date(now.getTime() - 100 * DAY).toISOString() } },
      generatedAt: now,
    })
    await run([candidate({ idleMinutes: 0 })])
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('sleeps a PocketBase project once its real idle reading clears the window, mailed as pocketbase', async () => {
    docker.readProxyStatusChecked.mockResolvedValue({
      entries: { 'p1-slug-pb': { running: false, lastActiveAt: new Date(now.getTime() - 3 * DAY).toISOString() } },
      generatedAt: now,
    })
    await run([candidate()])
    expect(action.putProjectToSleep).toHaveBeenCalledWith('p1', expect.any(Function))
    expect(mail.sendAutoSleepMail).toHaveBeenCalledWith(expect.objectContaining({ engine: 'pocketbase', projectUrl: 'https://panel.example.test/project/p1' }))
    expect(access.recordAudit).toHaveBeenCalled()
  })

  it('a PocketBase project never yet seen by this feature is seeded now, not slept on this pass or measured from creation', async () => {
    docker.readProxyStatusChecked.mockResolvedValue({ entries: {}, generatedAt: now }) // no entry at all: never tracked before
    await run([candidate({ lastActiveAt: null })])
    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { lastActiveAt: now } })
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('the PocketBase proxy status being missing, unreadable or stale sleeps nobody this pass, instead of crashing it', async () => {
    // The real reader never throws - it returns null for all three cases (docker.ts).
    docker.readProxyStatusChecked.mockResolvedValue(null)
    await run([candidate({ lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('a Supabase project used only over REST (not counted by Auth/Storage logs) is never slept', async () => {
    requests.readProjectRequestActivity.mockResolvedValue({ totalRequests: 0, coveredTo: null }) // all its traffic was REST, so this sees nothing
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('no Supabase project is ever slept yet, even one that looks fully idle to Auth/Storage - the reading is never complete (specs/018, point 1)', async () => {
    requests.readProjectRequestActivity.mockResolvedValue({ totalRequests: 3, coveredTo: new Date(now.getTime() - 100 * DAY).toISOString() })
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('a Supabase request log that cannot be read sleeps nobody, rather than treat the project as idle', async () => {
    requests.readProjectRequestActivity.mockRejectedValue(new Error('log unreadable'))
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('an unreadable compose file leaves a Supabase project unknown rather than crash the pass', async () => {
    fsp.readFile.mockRejectedValue(new Error('ENOENT'))
    requests.readProjectRequestActivity.mockResolvedValue({ totalRequests: 3, coveredTo: new Date(now.getTime() - 100 * DAY).toISOString() })
    await expect(run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])).resolves.toBeUndefined()
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('one project failing does not stop the rest of the pass from being decided', async () => {
    docker.readProxyStatusChecked.mockResolvedValue({
      entries: { 'p1-slug-pb': { running: false, lastActiveAt: new Date(now.getTime() - 3 * DAY).toISOString() } },
      generatedAt: now,
    })
    action.putProjectToSleep.mockRejectedValueOnce(new Error('docker unreachable'))
    await run([
      candidate({ id: 'p1', slug: 'p1-slug' }),
    ])
    await expect(run([candidate({ id: 'p1', slug: 'p1-slug' })])).resolves.toBeUndefined()
  })
})
