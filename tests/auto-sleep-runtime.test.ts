/**
 * The live half of auto-sleep (specs/018). One describe block covers repairAsleepButRunning - the
 * single rule for every owner, self-registered or not, that a PocketBase project found asleep with
 * its container genuinely running goes back to active rather than being stopped; the other covers
 * what runOnce actually decides to sleep - the pure decision itself (decideAutoSleep) is covered in
 * auto-sleep.test.ts, this is about feeding it a trustworthy reading per engine.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  project: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  user: { findUnique: vi.fn() },
  // Default: every gateway-counted service enabled, so existing tests exercise all five clusters
  // unless a test asks otherwise.
  projectEnvVar: { findFirst: vi.fn(async () => ({ value: 'core,storage,realtime,functions' })) },
}))
vi.mock('@/lib/db', () => ({ prisma: db }))

const docker = vi.hoisted(() => ({ containerState: vi.fn(), readProxyStatusChecked: vi.fn() }))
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
const gateway = vi.hoisted(() => ({ gatewayAdminRequest: vi.fn() }))
vi.mock('@/lib/tenant-gateway-apply', () => gateway)
const pooler = vi.hoisted(() => ({
  readSupavisorTenantMetrics: vi.fn(),
  // Default: the pooler is on, and its catalog is recognized, for every test that doesn't say
  // otherwise - matches how "poolerOn"/"poolerRecognized" below are computed once per pass.
  poolerEnabled: vi.fn(async () => true),
  readSupavisorGlobalMetrics: vi.fn(async () => '# TYPE supavisor_tenants_active gauge\nsupavisor_prom_ex_application_uptime_milliseconds_count{az="nil"} 999999000\n'),
}))
vi.mock('@/lib/pooler', () => pooler)
// Default: 'p2-slug' (every Supabase candidate below but the foreign-container tests, which set
// their own) has one network and nothing on it, so checkForeignContainers reads as "nothing to
// report" (used: false, unknown: false) for every test that does not care about this signal - a
// slug absent from the map entirely is unknown instead (see checkForeignContainers's own doc).
const shell = vi.hoisted(() => ({
  run: vi.fn(async (_cmd: string, args: string[]) => {
    if (args[0] === 'network') return { code: 0, stdout: 'p2-slug_default|com.docker.compose.project=p2-slug\n', stderr: '' }
    if (args[0] === 'ps') return { code: 0, stdout: '', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }),
}))
vi.mock('@/lib/shell', () => shell)
const fsp = vi.hoisted(() => ({ readFile: vi.fn() }))
vi.mock('node:fs/promises', () => ({ default: fsp, ...fsp }))

import { runOnce } from '@/lib/auto-sleep-runtime'

type FindManyArgs = { where: { status?: string } }
const isAsleepQuery = (where: FindManyArgs['where']) => where.status === 'asleep'

describe('runOnce: repairAsleepButRunning - the one rule for every owner', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capacity.readAutoSleepDays.mockResolvedValue(2)
    docker.readProxyStatusChecked.mockResolvedValue({ entries: {}, generatedAt: new Date() })
    // Right before acting, a fresh read of the row: still asleep, unless a test says otherwise.
    db.project.findUnique.mockResolvedValue({ status: 'asleep' })
  })

  it('a transfer whose own stop failed: the row goes back to active, routes resync, one audit note, no mail', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isAsleepQuery(where) ? [{ id: 'stranded-id', slug: 'stranded-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue({ running: true })

    await runOnce()

    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'stranded-id' }, data: { status: 'active' } })
    expect(pb.syncRoutes).toHaveBeenCalled()
    expect(access.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'project.auto_sleep_repair', targetId: 'stranded-id' }))
    expect(mail.sendAutoSleepMail).not.toHaveBeenCalled()
  })

  it('an owner with no active-slot limit at all is treated the same way - this rule never checks it', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isAsleepQuery(where) ? [{ id: 'invited-id', slug: 'invited-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue({ running: true })

    await runOnce()

    expect(db.project.update).toHaveBeenCalledWith({ where: { id: 'invited-id' }, data: { status: 'active' } })
  })

  it('leaves an asleep project alone once its container is already stopped', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isAsleepQuery(where) ? [{ id: 'already-down-id', slug: 'already-down-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue({ running: false })

    await runOnce()

    expect(db.project.findUnique).not.toHaveBeenCalled() // never running: no need to re-check at all
    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('never touches it when the container cannot be found - unknown is never running', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isAsleepQuery(where) ? [{ id: 'gone-id', slug: 'gone-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue(null)

    await runOnce()

    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('leaves it asleep if the row already changed (resumed or re-slept) by the time of the re-check', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isAsleepQuery(where) ? [{ id: 'changed-id', slug: 'changed-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockResolvedValue({ running: true })
    db.project.findUnique.mockResolvedValue({ status: 'active' }) // already repaired, resumed, or re-slept since

    await runOnce()

    expect(db.project.update).not.toHaveBeenCalled()
  })

  it('one project failing to check does not break the pass for the rest, or auto-sleep itself', async () => {
    db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
      isAsleepQuery(where) ? [{ id: 'broken-id', slug: 'broken-slug', organizationId: 'org1' }] : [])
    docker.containerState.mockRejectedValue(new Error('docker unreachable'))

    await expect(runOnce()).resolves.toBeUndefined()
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
    gateway.gatewayAdminRequest.mockResolvedValue('server.uptime: 999999\n') // no candidate clusters in it: every Supabase candidate's gateway reading is "missing"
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

  // specs/018, "counting Supabase activity", step 1: syncSupabaseActivity now reads real gateway
  // and Supavisor signals (supabase-activity.ts has the pure diffing, unit-tested on its own) -
  // but `activityUnknown` stays forced true below regardless of what they find, so no Supabase
  // project becomes eligible for auto-sleep from this alone. That invariant, not the specific
  // counters, is what every test here is really checking.
  const gatewayStatsText = (slug: string, total: number, uptime = 999999) =>
    `server.uptime: ${uptime}\n` +
    ['auth', 'rest', 'storage', 'realtime', 'functions']
      .map((s) => `cluster.${slug}-${s}.upstream_rq_total: ${total}\ncluster.${slug}-${s}.upstream_rq_active: 0\ncluster.${slug}-${s}.upstream_cx_active: 0\n`)
      .join('')

  it('a Supabase project\'s real gateway traffic is stored (lastActiveAt once it changes across passes), but never slept', async () => {
    gateway.gatewayAdminRequest.mockResolvedValue(gatewayStatsText('p2-slug', 5))
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    const firstCall = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(firstCall[0].data.lastActiveAt).toBeUndefined() // first reading: unknown, never "used"
    expect(firstCall[0].data.lastActivityUnknownReason).toMatch(/first reading/)
    expect(action.putProjectToSleep).not.toHaveBeenCalled()

    vi.clearAllMocks()
    capacity.readAutoSleepDays.mockResolvedValue(2)
    db.project.update.mockResolvedValue({})
    gateway.gatewayAdminRequest.mockResolvedValue(gatewayStatsText('p2-slug', 8)) // changed since the stored reading
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY), activityCounters: firstCall[0].data.activityCounters })])
    const secondCall = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(secondCall[0].data.lastActiveAt).toEqual(now)
    expect(secondCall[0].data.lastActivityUnknownReason).toBeNull()
    expect(action.putProjectToSleep).not.toHaveBeenCalled() // still never slept - this is step 1
  })

  it('a project without realtime or functions (most of them - both are opt-in) is never unknown just because those clusters have no numbers', async () => {
    db.projectEnvVar.findFirst.mockResolvedValue({ value: 'core,storage' })
    // Only auth/rest/storage in the stats text - no realtime or functions cluster at all, as a
    // real project without those groups would actually look.
    const coreAndStorage = ['auth', 'rest', 'storage']
      .map((s) => `cluster.p2-slug-${s}.upstream_rq_total: 5\ncluster.p2-slug-${s}.upstream_rq_active: 0\ncluster.p2-slug-${s}.upstream_cx_active: 0\n`)
      .join('') + 'server.uptime: 999999\n'
    gateway.gatewayAdminRequest.mockResolvedValue(coreAndStorage)
    pooler.readSupavisorGlobalMetrics.mockResolvedValueOnce(
      '# TYPE supavisor_tenants_active gauge\nsupavisor_prom_ex_application_uptime_milliseconds_count{az="nil"} 999999000\nsupavisor_client_queries_count{tenant="p2-slug"} 3\n'
    )
    await run([candidate({
      id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY),
      activityCounters: { gateway: { requestTotal: { auth: 5, rest: 5, storage: 5 } }, supavisor: { queries: 3, networkBytes: 0, lastReadAt: new Date(now.getTime() - 60_000).toISOString() } },
    })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    // Unchanged totals, no realtime/functions to report missing - a clean "nothing happened", not unknown.
    expect(call[0].data.lastActivityUnknownReason).toBeNull()
    expect(call[0].data.activityCounters.gateway.requestTotal.realtime).toBeUndefined()
  })

  it('neither the gateway nor Supavisor\'s own metrics can be read: unknown reason stored, lastActiveAt left alone', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    pooler.readSupavisorGlobalMetrics.mockRejectedValueOnce(new Error('metrics unreachable'))
    const staleSince = new Date(now.getTime() - 100 * DAY)
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: staleSince })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActiveAt).toBeUndefined()
    expect(call[0].data.lastActivityUnknownReason).toMatch(/admin API could not be read/)
    expect(call[0].data.lastActivityUnknownReason).toMatch(/metrics endpoint could not be read/)
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('Supavisor alone seeing a live client is enough to count as used, even with the gateway unreadable - still never slept', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    // Read from the one shared global dump, not a separate per-tenant call (that endpoint cannot
    // be trusted to still show a connection by the time of the next poll - see auto-sleep-runtime.ts).
    pooler.readSupavisorGlobalMetrics.mockResolvedValueOnce(
      '# TYPE supavisor_tenants_active gauge\nsupavisor_prom_ex_application_uptime_milliseconds_count{az="nil"} 999999000\n' +
      'supavisor_connections_active{tenant="p2-slug"} 1\nsupavisor_client_queries_count{tenant="p2-slug"} 10\nsupavisor_client_network_recv{tenant="p2-slug"} 100\n'
    )
    await run([candidate({
      id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY),
      activityCounters: { supavisor: { queries: 10, networkBytes: 100, lastReadAt: new Date(now.getTime() - 60_000).toISOString() } },
    })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActiveAt).toEqual(now)
    expect(call[0].data.lastActivityUnknownReason).toBeNull()
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('the pooler is off for the whole installation: "not there", not unknown - never even reads its metrics', async () => {
    pooler.poolerEnabled.mockResolvedValueOnce(false)
    gateway.gatewayAdminRequest.mockResolvedValue(gatewayStatsText('p2-slug', 5))
    await run([candidate({
      id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY),
      activityCounters: { gateway: { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 } } },
    })])
    expect(pooler.readSupavisorGlobalMetrics).not.toHaveBeenCalled()
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActivityUnknownReason).toBeNull() // gateway side alone settles it cleanly
  })

  it('the pooler answers but its own catalog is not recognized (renamed or replaced): unknown for every tenant this pass, not read as a quiet one', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    pooler.readSupavisorGlobalMetrics.mockResolvedValueOnce('# EOF\n') // no queries-count declaration at all
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActivityUnknownReason).toMatch(/no longer look like/)
  })

  it('the pooler\'s own uptime is shorter than the poll interval: unknown, "restarted" - a tenant that had real counters before stays unknown, not read as a confirmed drop to zero', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    pooler.readSupavisorGlobalMetrics.mockResolvedValueOnce('# TYPE supavisor_tenants_active gauge\nsupavisor_prom_ex_application_uptime_milliseconds_count{az="nil"} 1000\n') // 1s uptime, well under the poll interval
    await run([candidate({
      id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY),
      activityCounters: { supavisor: { queries: 10, networkBytes: 500, lastReadAt: new Date(now.getTime() - 60_000).toISOString() } },
    })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActivityUnknownReason).toMatch(/restarted/)
  })

  it('this project\'s own pooler reading has not been trustworthy in 26 real minutes (a missed pass, not the configured setting): too stale to read as a confirmed zero, unknown', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    await run([candidate({
      id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY),
      activityCounters: { supavisor: { queries: 10, networkBytes: 500, lastReadAt: new Date(now.getTime() - 26 * 60 * 1000).toISOString() } },
    })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActivityUnknownReason).toMatch(/too long since Supavisor was last read/)
  })

  it('a tenant\'s own line is simply gone (ordinary quiet, not a restart - pooler uptime healthy): a confirmed zero via the pooler, never "restarted"', async () => {
    gateway.gatewayAdminRequest.mockResolvedValue(gatewayStatsText('p2-slug', 5)) // unchanged from the stored reading below - gateway side confirmed quiet too
    await run([candidate({
      id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY),
      activityCounters: {
        gateway: { requestTotal: { auth: 5, rest: 5, storage: 5, realtime: 5, functions: 5 } },
        supavisor: { queries: 10, networkBytes: 500, lastReadAt: new Date(now.getTime() - 60_000).toISOString() },
      },
    })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActivityUnknownReason).toBeNull()
  })

  it('a foreign container attached straight to the project\'s database (past the gateway and the pooler) counts as used, by label not name, on every one of its networks', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    shell.run.mockImplementation(async (_cmd: string, args: string[]) => {
      // Batched once per pass now, not once per candidate - see checkForeignContainers's own doc.
      if (args[0] === 'network') {
        return { code: 0, stdout: 'p2-slug_default|com.docker.compose.project=p2-slug\np2-slug_private|com.docker.compose.project=p2-slug\n', stderr: '' } // both networks, 0.5.0's new one included
      }
      if (args[0] === 'ps') {
        return {
          code: 0,
          stdout: 'p2-slug-db|p2-slug_default\nsmbt-relay-p2-slug|p2-slug_default\nother-app-relay|p2-slug_default\np2-slug-auth|p2-slug_private\n',
          stderr: '',
        }
      }
      if (args[0] === 'inspect') {
        const labelsFor = (name: string) =>
          name === 'p2-slug-db' || name === 'p2-slug-auth' ? { 'com.docker.compose.project': 'p2-slug' }
          : name === 'smbt-relay-p2-slug' ? { 'smbt.relay': 'p2-slug' }
          : {} // other-app-relay: no matching label at all - foreign
        const names = args.slice(1, -2)
        return { code: 0, stdout: names.map((name) => `/${name}|${JSON.stringify(labelsFor(name))}`).join('\n'), stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActiveAt).toEqual(now)
    expect(call[0].data.lastActivityUnknownReason).toBeNull()
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  it('an unreadable network or container list leaves the foreign-container signal unknown, not "none found"', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    shell.run.mockResolvedValue({ code: 1, stdout: '', stderr: 'docker daemon unreachable' })
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActiveAt).toBeUndefined()
    expect(call[0].data.lastActivityUnknownReason).toMatch(/foreign container.*could not be checked/)
  })

  it('an active Supabase project missing from the network list entirely is unknown, not "nothing foreign" - a real project always has at least its own default network', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    shell.run.mockImplementation(async (_cmd: string, args: string[]) => {
      // The network list succeeds, but has no entry at all for p2-slug - unlike a failed call
      // (code !== 0, covered above), which is a different, already-unknown case.
      if (args[0] === 'network') return { code: 0, stdout: 'some-other-slug_default|com.docker.compose.project=some-other-slug\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActiveAt).toBeUndefined()
    expect(call[0].data.lastActivityUnknownReason).toMatch(/foreign container.*could not be checked/)
  })

  it('a label whose own value contains a literal "|" (a Traefik rule such as Host(`a`) || Host(`b`)) is still parsed correctly, not corrupted by splitting on every pipe', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    shell.run.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'network') return { code: 0, stdout: 'p2-slug_default|com.docker.compose.project=p2-slug\n', stderr: '' }
      if (args[0] === 'ps') return { code: 0, stdout: 'other-app-relay|p2-slug_default\n', stderr: '' }
      if (args[0] === 'inspect') {
        // A genuinely foreign container (no compose/smbt label) whose OWN labels still carry a
        // pipe-bearing value - the line as a whole has more than one "|" in it.
        const labels = { 'traefik.http.routers.app.rule': 'Host(`a`) || Host(`b`)' }
        return { code: 0, stdout: `/other-app-relay|${JSON.stringify(labels)}`, stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    await run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])
    const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(call[0].data.lastActiveAt).toEqual(now) // correctly read as foreign, not corrupted into "not there" or a crash
    expect(call[0].data.lastActivityUnknownReason).toBeNull()
  })

  it('a docker inspect line that fails to parse does not crash the pass - every candidate, PocketBase included, is still decided', async () => {
    gateway.gatewayAdminRequest.mockRejectedValue(new Error('admin socket unreachable'))
    docker.readProxyStatusChecked.mockResolvedValue({
      entries: { 'p1-slug-pb': { running: false, lastActiveAt: new Date(now.getTime() - 3 * DAY).toISOString() } },
      generatedAt: now,
    })
    shell.run.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'network') return { code: 0, stdout: 'p2-slug_default|com.docker.compose.project=p2-slug\n', stderr: '' }
      if (args[0] === 'ps') return { code: 0, stdout: 'mystery|p2-slug_default\n', stderr: '' }
      if (args[0] === 'inspect') return { code: 0, stdout: '/mystery|{not valid json at all', stderr: '' } // malformed on purpose
      return { code: 0, stdout: '', stderr: '' }
    })
    await expect(run([candidate(), candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])).resolves.toBeUndefined()
    // The PocketBase candidate in the same pass was still decided - a Supabase-only parsing hazard
    // never stops the rest of the pass, same tolerance as every other per-candidate failure here.
    expect(action.putProjectToSleep).toHaveBeenCalledWith('p1', expect.any(Function))
    const sbCall = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')!
    expect(sbCall[0].data.lastActivityUnknownReason).toMatch(/foreign container.*could not be checked/)
  })

  it('one Supabase project\'s own sync failing does not break the pass for the rest, or auto-sleep itself', async () => {
    gateway.gatewayAdminRequest.mockResolvedValue(gatewayStatsText('p2-slug', 5))
    db.project.update.mockRejectedValueOnce(new Error('database unreachable'))
    await expect(run([candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })])).resolves.toBeUndefined()
  })

  it('an unreadable compose file leaves a Supabase project unknown rather than crash the pass (unrelated to its own activity reading)', async () => {
    fsp.readFile.mockRejectedValue(new Error('ENOENT'))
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

  // Found by accident on the real VM, not designed in: three real projects whose owner's own
  // projectLimit was null (created straight under the install's own account, never self-registered)
  // produced zero candidates, every pass, with nothing printed anywhere to say so - the real query
  // is the only thing that can actually enforce this, so pin its shape down directly.
  it('only ever asks the database for a candidate whose owner has a project limit set - an owner with none is never a candidate, never mailed, never slept', async () => {
    db.project.findMany.mockImplementation(async () => [])
    await expect(runOnce({ now })).resolves.toBeUndefined()
    const activeCall = db.project.findMany.mock.calls.find(([arg]) => (arg as FindManyArgs).where.status === 'active')!
    expect(activeCall[0].where).toMatchObject({ status: 'active', owner: { projectLimit: { not: null } } })
    expect(db.project.update).not.toHaveBeenCalled()
    expect(mail.sendAutoSleepMail).not.toHaveBeenCalled()
    expect(action.putProjectToSleep).not.toHaveBeenCalled()
  })

  // Found on the VM, not designed in: startOnce's own scheduled tick called runOnce() with no
  // options at all, so every real pass fell back to runOnce's own 180-minute default regardless of
  // the real schedule - a gateway restart (ordinary, not rare) then read as "unknown, restarted" for
  // up to three hours, not the real interval's own ~20-30 minutes. 200 seconds of uptime is well
  // under the wrong 180-minute default (would still read "restarted") and well clear of a real
  // 1-minute interval's own margin (should read normally) - the two disagree, which is what pins
  // the fix down.
  it('startOnce schedules the real pass with the real interval as its own window, not runOnce\'s 180-minute default meant for an ad-hoc call', async () => {
    vi.useFakeTimers()
    try {
      process.env.AUTO_SLEEP_INTERVAL_MINUTES = '1'
      db.project.findMany.mockImplementation(async ({ where }: FindManyArgs) =>
        where.status === 'active' ? [candidate({ id: 'p2', slug: 'p2-slug', engine: 'supabase', lastActiveAt: new Date(now.getTime() - 100 * DAY) })] : []
      )
      gateway.gatewayAdminRequest.mockResolvedValue(gatewayStatsText('p2-slug', 5, 200)) // 200s uptime - clear of a real 1-minute interval's margin, under the old 180-minute default
      pooler.poolerEnabled.mockResolvedValue(false) // isolate the gateway signal alone
      const { startOnce } = await import('@/lib/auto-sleep-runtime')
      const stop = startOnce()
      await vi.advanceTimersByTimeAsync(60_000)
      const call = db.project.update.mock.calls.find(([arg]) => arg.where.id === 'p2')
      expect(call).toBeDefined()
      expect(call?.[0].data.lastActivityUnknownReason).not.toMatch(/restarted/)
      stop?.()
    } finally {
      vi.useRealTimers()
      delete process.env.AUTO_SLEEP_INTERVAL_MINUTES
    }
  })
})
