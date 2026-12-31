/**
 * Not part of CI, and never will be: this needs real Docker, root (to move the VM's own clock),
 * and several real minutes, none of which CI gives it. Run it only inside the throwaway VM built
 * by run-auto-sleep-vm-proof.sh at the repo root, which provisions all three and tears the VM down
 * after. Skipped everywhere else unless asked:
 *   DATABASE_URL=<throwaway database> AUTO_SLEEP_VM_PROOF=1 npx vitest run tests/auto-sleep-vm-proof
 *
 * specs/018's auto-sleep (PR 48), against real Docker, a real database, and the real proxy ->
 * internal-wake-server -> panel wake path, inside a throwaway VM only.
 *
 * The multi-day idle window is never simulated by editing a row and never by mocking a clock:
 * every case moves the whole VM's own real clock forward with `date -s`, after disabling NTP so
 * nothing corrects it back. Panel code, the real proxy, the real controller and Postgres all move
 * together - nothing in the product is changed or mocked, and no `lastActiveAt` is ever written by
 * this file. `decideAutoSleep`'s selection and `stillSafeToSleep`'s own re-check both read
 * whatever the real code already wrote, with the real (now jumped) `Date.now()`.
 *
 * After every jump this waits for status.json to carry a `generatedAt` at or after the jump -
 * proxy.mjs's own heartbeat (2 minutes) is what produces it; before that the reading is stale by
 * design and must count as unknown, so calling runOnce() too early would prove nothing.
 *
 * Only ever inside the designated throwaway VM: refuseUnlessThrowawayVm() below stops this file
 * cold otherwise, and jumping this process's own clock is itself only possible as root, which the
 * run script grants only inside that VM.
 *
 * Every "stays awake" case carries a control: an identically-jumped sibling with no protection,
 * put through the very same runOnce() call, that does fall asleep - so a case that is green only
 * because nothing in that pass ever sleeps is caught, not mistaken for a pass.
 *
 * A real external client, never decideWake() called directly, wakes a sleeping project: this
 * starts the panel's own internal-wake-server (src/lib/internal-wake-server.ts, real, on its real
 * port 3001) and points the proxy at it with PANEL_WAKE_URL, so a plain HTTP request to the
 * project's public address genuinely crosses proxy -> that listener -> decideWake -> the engine's
 * own start, the same path a real visitor's request takes in production.
 */
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

function refuseUnlessThrowawayVm(): void {
  let marker = false
  try { execFileSync('test', ['-f', '/etc/multibasy-throwaway-vm']); marker = true } catch { /* absent */ }
  if (!marker) throw new Error('refusing: /etc/multibasy-throwaway-vm is not present - this is not the designated throwaway VM')

  try { execFileSync('test', ['-d', '/data/system']); throw new Error('refusing: /data/system exists - this looks like a real installation') } catch (error) {
    if (error instanceof Error && error.message.startsWith('refusing:')) throw error
  }
  let names = ''
  try { names = execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}']).toString() } catch { /* no docker, fine */ }
  if (/(^|\n)coolify/i.test(names) || /(^|\n)smbt-shared-gateway(\n|$)/.test(names)) {
    throw new Error('refusing: a coolify* or smbt-shared-gateway container is running here - this looks like a real installation')
  }
}

const wanted = process.env.AUTO_SLEEP_VM_PROOF === '1'
if (wanted) refuseUnlessThrowawayVm()

process.env.POCKETBASE_PREFIX = 'mbpb-as'
process.env.POCKETBASE_PROXY_BIND = '127.0.0.1:18954'
delete process.env.SMBT_PROJECT_DOMAIN
delete process.env.AUTH_URL
delete process.env.NEXTAUTH_URL

// The front network, pre-created with a fixed subnet so its gateway is known before the proxy
// container is ever made - PANEL_WAKE_URL has to be set before that first creation, and the
// gateway is the one address on that bridge the VM host (where internal-wake-server.ts binds
// 0.0.0.0) is reachable at from inside a container on it.
const FRONT_NETWORK = 'mbpb-as-front'
const FRONT_GATEWAY = '192.168.231.1'
if (wanted) {
  try { execFileSync('docker', ['network', 'create', '--subnet', '192.168.231.0/24', FRONT_NETWORK]) } catch { /* already there from a previous run */ }
  process.env.PANEL_WAKE_URL = `http://${FRONT_GATEWAY}:3001`
}

const mailSpy = vi.fn().mockResolvedValue({ id: null })
vi.mock('@/lib/panel-mail', () => ({ sendAutoSleepMail: mailSpy }))
// Same reason pocketbase-wake-integration.test.ts mocks this: @/lib/access pulls in next-auth,
// which this Vitest/Next version combination cannot resolve - unrelated to specs/018. Wraps
// through to a real Prisma row, so what runOnce does around it is still exercised for real.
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

describe.skipIf(!wanted)('auto-sleep (specs/018) against real Docker and the real clock, in a throwaway VM', async () => {
  const { pocketbaseEngine: engine, syncRoutes } = await import('../src/lib/engines/pocketbase')
  const { containerState, stateDir } = await import('../src/lib/engines/pocketbase/docker')
  const { prisma } = await import('../src/lib/db')
  const { run } = await import('../src/lib/shell')
  const { writeAccountLimits, writeAutoSleepDays, readAutoSleepDays } = await import('../src/lib/account-capacity')
  const { runOnce } = await import('../src/lib/auto-sleep-runtime')
  const { putProjectToSleep } = await import('../src/lib/auto-sleep-action')
  const { recordProjectActivity } = await import('../src/lib/project-activity')
  const { getProjectsBasePath } = await import('../src/lib/paths')
  const internalWake = await import('../src/lib/internal-wake-server')
  const { freeMemoryGb, totalMemoryGb, readCapacityFloors, ESTIMATED_START_MEMORY_GB, __pendingMemoryGbForTests } = await import('../src/lib/server-capacity')

  // Logged before every project creation and after every cleanup, so a case 3-6-style refusal can
  // be told apart: leftover containers of this test's own making (a cleanup bug) from the real
  // reserveCapacity() numbers still counting something that is gone (a product bug) from the VM
  // genuinely being this full.
  async function logCapacity(label: string): Promise<void> {
    const freeMem = execFileSync('free', ['-m']).toString().trim()
    const containers = execFileSync('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.Status}}']).toString().trim()
    const [freeGb, totalGb, floors] = await Promise.all([freeMemoryGb(), totalMemoryGb(), readCapacityFloors()])
    console.log(`[capacity ${label}] freeMemoryGb=${freeGb.toFixed(3)} totalMemoryGb=${totalGb.toFixed(3)} memoryFloorGb=${floors.memoryFloorGb} pendingGb=${__pendingMemoryGbForTests().toFixed(3)} pocketbaseEstimateGb=${ESTIMATED_START_MEMORY_GB.pocketbase}\n${freeMem}\ndocker ps -a:\n${containers || '(none)'}`)
  }

  const PROJECT_PORT = 18954
  // A real hang here (the container never coming up, a wake stuck waiting on something) must fail
  // fast and loud, not silently eat the whole test's own timeout and leave the next test to find
  // the wreckage (an un-restored spy, a lock still held) - 45s is generous for even a cold start.
  const call = (host: string, reqPath = '/api/health', timeoutMs = 45_000) =>
    new Promise<number>((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: PROJECT_PORT, path: reqPath, headers: { host }, agent: false }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode ?? 0))
      })
      request.on('error', reject)
      request.setTimeout(timeoutMs, () => request.destroy(new Error(`call(${host}, ${reqPath}) did not answer within ${timeoutMs}ms`)))
      request.end()
    })

  // PocketBase's own /api/realtime: a real Server-Sent-Events stream that stays open until
  // closed, the real stand-in for a Realtime subscription or a long poll. Resolves once the
  // stream's first event (PB_CONNECT) has actually arrived. isOpen() reflects whether the
  // connection is still up at the moment it is called - PocketBase may close a quiet one after
  // about 5 minutes, and a case relying on it staying open has to check, not assume.
  const openRealtimeStream = (host: string, connectTimeoutMs = 45_000) =>
    new Promise<{ close: () => void; isOpen: () => boolean }>((resolve, reject) => {
      let open = true
      let settled = false
      const request = http.request({ host: '127.0.0.1', port: PROJECT_PORT, path: '/api/realtime', headers: { host, accept: 'text/event-stream' }, agent: false })
      request.setTimeout(connectTimeoutMs, () => { if (!settled) request.destroy(new Error(`openRealtimeStream(${host}) never connected within ${connectTimeoutMs}ms`)) })
      request.on('response', (response) => {
        response.on('data', (chunk: Buffer) => {
          if (!settled && chunk.toString('utf8').includes('PB_CONNECT')) {
            settled = true
            resolve({ close: () => request.destroy(), isOpen: () => open })
          }
        })
        response.on('close', () => { open = false })
        response.on('end', () => { open = false })
        response.on('error', () => { open = false })
      })
      request.on('close', () => { open = false })
      request.on('error', (error) => { open = false; if (!settled) reject(error) })
      request.flushHeaders()
    })

  const row = (id: string) => prisma.project.findUniqueOrThrow({ where: { id } })

  // `date -s` moves the realtime clock only - CLOCK_MONOTONIC (process.hrtime) never moves with
  // it, so the true current time is always recoverable from how much real, monotonic time has
  // actually passed since this baseline, captured once, before this file's very first jump.
  const monotonicBaselineNs = process.hrtime.bigint()
  const realBaselineMs = Date.now()
  const trueNow = (): Date => new Date(realBaselineMs + Number(process.hrtime.bigint() - monotonicBaselineNs) / 1e6)

  // Without this, "+N days" on each call compounds on whatever the last test already jumped to,
  // not on real time - by the sixth or seventh case the system clock would be weeks past real
  // time, old enough to break Docker's and PocketBase's own unrelated timeouts and TLS checks,
  // not just this feature's idle window. Resets to the true time (see trueNow above) at the start
  // of every test; calling it more than once within one test is never needed, since jumpClock's
  // own "+N days" is always relative to whatever the clock already is within that same test.
  function resetClock(): void {
    execFileSync('date', ['-s', trueNow().toISOString()])
  }

  // The real clock of the whole VM, moved forward - never a row, never Date.now() mocked.
  function jumpClock(days: number): Date {
    execFileSync('date', ['-s', `+${days} days`])
    return new Date()
  }

  const statusFilePath = () => path.join(stateDir(), 'status', 'status.json')
  async function currentGeneratedAt(): Promise<Date | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(statusFilePath(), 'utf8')) as { generatedAt?: string }
      return parsed.generatedAt ? new Date(parsed.generatedAt) : null
    } catch { return null }
  }
  // Waits for the real proxy's own heartbeat (2 minutes) to rewrite status.json with a reading at
  // or after `after` - before that it is stale by design (readProxyStatusChecked) and calling
  // runOnce() would only prove that everyone looked unknown, not what the case is actually about.
  async function waitForFreshStatus(after: Date, timeoutMs = 170_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const generatedAt = await currentGeneratedAt()
      if (generatedAt && generatedAt.getTime() >= after.getTime()) return
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    throw new Error(`status.json never produced a reading at or after ${after.toISOString()} within ${timeoutMs}ms`)
  }

  const owners: string[] = []
  const slugs: string[] = []
  const composeFiles: string[] = []

  async function makeOwner(projectLimit: number | null): Promise<string> {
    const email = `as-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`
    const owner = await prisma.user.create({ data: { email, projectLimit } })
    owners.push(owner.id)
    return owner.id
  }

  async function makePocketbase(ownerId: string, name: string): Promise<{ id: string; slug: string; host: string }> {
    await logCapacity(`before creating "${name}"`)
    const created = await engine.create({ name, ownerId, organizationId: null })
    slugs.push(created.project.slug)
    const host = new URL(created.credentials!.find((d) => d.label === 'Admin page')!.value).hostname
    return { id: created.project.id, slug: created.project.slug, host }
  }

  async function makeSupabaseRow(ownerId: string, cron: boolean): Promise<string> {
    const slug = `as-sb-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const project = await prisma.project.create({
      data: { name: slug, slug, engine: 'supabase', status: 'active', ownerId, lastActiveAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) },
    })
    if (cron) {
      const dir = path.join(getProjectsBasePath(), slug, 'docker')
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(
        path.join(dir, 'docker-compose.yml'),
        ['services:', '  db:', '    command:', '      - "config_file=/etc/postgresql/postgresql.conf",', '      - "-c",', '      - "cron.database_name=supabase_multitenant",', '      - "-c",', '      - "pg_net.database_name=supabase_multitenant",'].join('\n')
      )
      composeFiles.push(path.join(getProjectsBasePath(), slug))
    }
    return project.id
  }

  beforeAll(async () => {
    internalWake.startOnce() // the real listener the proxy's askPanel() calls, on its real port
    try { execFileSync('timedatectl', ['set-ntp', 'false']) } catch { /* no systemd-timesyncd here, fine */ }
    await writeAutoSleepDays(1) // the smallest real value the setting accepts
  })

  // Every test starts from the true time, not from wherever the last test's own jump(s) left the
  // clock - see resetClock's own comment above for why that matters.
  beforeEach(resetClock)

  // Deletes everything this file has created so far and clears the tracking arrays - run after
  // every test, not only at the end, because this VM's memory is small (--no-heavy: 4G) and the
  // product's own container memory caps add up fast across 6+ cases' worth of projects if none
  // of them are ever torn down until the whole file finishes.
  async function cleanupOwnedProjects(): Promise<void> {
    for (const id of owners.splice(0)) {
      for (const project of await prisma.project.findMany({ where: { ownerId: id } })) {
        if (project.engine === 'pocketbase') await engine.delete(project).catch((error) => console.error(error))
        else await prisma.project.delete({ where: { id: project.id } }).catch(() => {})
      }
      await prisma.user.delete({ where: { id } }).catch(() => {})
    }
    for (const dir of composeFiles.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    slugs.length = 0
    await logCapacity('after cleanup')
  }

  afterEach(cleanupOwnedProjects, 180_000)

  afterAll(async () => {
    resetClock() // leaves the VM (about to be torn down regardless) on a sane clock either way
    await cleanupOwnedProjects() // a safety net - afterEach already does this per test
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    await writeAutoSleepDays(2)
    await run('docker', ['rm', '-f', 'mbpb-as-proxy', 'mbpb-as-controller'])
    await run('docker', ['network', 'rm', 'mbpb-as-front', 'mbpb-as-ctl'])
  }, 180_000)

  it('1. an unused PocketBase project sleeps (one mail), its slot frees, a real request keeps its sibling awake, and a real outside request wakes the sleeper', async () => {
    const idleDays = await readAutoSleepDays()
    const ownerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    const a = await makePocketbase(ownerId, 'Quiet A')
    const b = await makePocketbase(ownerId, 'Quiet B')
    await runOnce() // both just created: nothing to sleep yet, only a first reading seeded
    expect((await row(a.id)).status).toBe('active')
    expect((await row(b.id)).status).toBe('active')

    const jumpedAt = jumpClock(idleDays + 1)
    await waitForFreshStatus(jumpedAt)

    await syncRoutes()
    const requestedAt = new Date()
    expect(await call(b.host)).toBe(200) // the one real request - to B only, never to A
    // The proxy only rewrites status.json on its next tick (every 1s by default), not
    // synchronously when the request closes - wait for that tick, or runOnce() right now would
    // still see B's pre-jump entry and sleep it too.
    await waitForFreshStatus(requestedAt)

    mailSpy.mockClear()
    await runOnce()

    expect((await row(a.id)).status).toBe('asleep') // no request since the jump: really idle
    expect((await containerState(a.slug))?.running).toBe(false)
    expect((await row(b.id)).status).toBe('active') // the real request just before kept it current
    expect(await prisma.auditLog.findFirst({ where: { action: 'project.auto_sleep', targetId: a.id } })).not.toBeNull()
    expect(mailSpy).toHaveBeenCalledTimes(1) // only A slept - one mail, not two
    expect(mailSpy).toHaveBeenCalledWith(expect.objectContaining({ engine: 'pocketbase', idleDays, projectName: 'Quiet A' }))

    // Nothing from here on needs the jumped clock - only the idle decision just made did. Reset
    // now, not at the next test's own beforeEach: vitest's own "did this test finish in time" check
    // reads the real Date.now() at the moment this test's promise actually resolves, not only a
    // monotonic clock - so a test still left idleDays+1 days in the future when it returns measures
    // as having taken that many days, however few real seconds its own code actually ran for, and
    // is failed on that alone. Every test below that jumps the clock resets it again, right after
    // the last step that still needs the jump, for the same reason.
    resetClock()

    // The freed slot: with A asleep (B still active), a genuinely new second-active project fits.
    // Raised to 3 here, and only here - waking A next needs room for B + third + A all at once,
    // one more than the slot A's own sleep just freed back up.
    await writeAccountLimits({ activeLimit: 3, totalLimit: 12 })
    await makePocketbase(ownerId, 'Quiet third')
    expect((await prisma.project.count({ where: { ownerId, status: 'active' } }))).toBe(2) // B + third

    // A real outside HTTP request, not decideWake() called in-process: proxy -> PANEL_WAKE_URL
    // (the real internal-wake-server, started above) -> decideWake -> the engine's own real start.
    await syncRoutes()
    expect(await call(a.host)).toBe(200)
    expect((await row(a.id)).status).toBe('active')
    expect((await containerState(a.slug))?.running).toBe(true)
  }, 600_000)

  // putProjectToSleep (auto-sleep-action.ts) and stillSafeToSleep (auto-sleep-runtime.ts) now
  // never stop a container themselves: a PocketBase candidate must already be RESTING (a direct
  // Docker query, immune to the proxy's or the panel's own restart, and to status.json's own
  // write lag) before anything is written, and the write is undone with no mail and no audit note
  // if a request woke it in the moment right after. So a request that is still being answered
  // when the pass runs is never cut off - either the container was never stopped in the first
  // place (1b, 1c), or it was woken back up before the pass finished and nothing else ran (1d).

  it('1b. a request in the last second keeps the container running, not merely stale in the database - the project stays active and the answer completes in full', async () => {
    const idleDays = await readAutoSleepDays()
    const ownerId = await makeOwner(1)
    await writeAccountLimits({ activeLimit: 1, totalLimit: 12 })
    const target = await makePocketbase(ownerId, 'Request in the last second')
    await runOnce()
    const jumpedAt = jumpClock(idleDays + 1)
    await waitForFreshStatus(jumpedAt)

    await syncRoutes()
    // Deliberately does not wait for status.json's own next tick here: lastActiveAt can still
    // look idleDays+1 old to this pass's own snapshot, while the container is genuinely running
    // right now purely because of this request - that, not the stale column, is what must matter.
    expect(await call(target.host)).toBe(200) // the answer completes, in full
    await runOnce()
    // Nothing from here needs the jump any more - see case 1's own comment on why this cannot
    // wait for the next test's beforeEach.
    resetClock()

    expect((await row(target.id)).status).toBe('active') // never touched - seen running, not resting
    expect((await containerState(target.slug))?.running).toBe(true)
  }, 300_000)

  it('1c. a request still open 10 real seconds into the pass, and a separate open stream, are both left alone', async () => {
    const idleDays = await readAutoSleepDays()
    const ownerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    const slow = await makePocketbase(ownerId, 'Still open 10 seconds in')
    const streaming = await makePocketbase(ownerId, 'Open stream 10 seconds in')
    await runOnce()
    const jumpedAt = jumpClock(idleDays + 1)
    await waitForFreshStatus(jumpedAt)
    await syncRoutes()

    // PocketBase has no built-in endpoint that is simply slow to answer - from the proxy's own
    // s.inflight, a request genuinely still open 10 seconds in and a stream genuinely open 10
    // seconds in are the identical case (an in-flight count above zero), so both use the same
    // real, long-lived connection (/api/realtime) to stand in for "still being answered."
    const held = await openRealtimeStream(slow.host)
    const stream = await openRealtimeStream(streaming.host)
    try {
      await new Promise((resolve) => setTimeout(resolve, 10_000)) // genuinely 10 real seconds, both still open
      expect(held.isOpen()).toBe(true)
      expect(stream.isOpen()).toBe(true)
      await runOnce()
      resetClock() // see case 1's own comment on why this cannot wait for the next test
      expect((await row(slow.id)).status).toBe('active')
      expect((await containerState(slow.slug))?.running).toBe(true)
      expect((await row(streaming.id)).status).toBe('active')
      expect((await containerState(streaming.slug))?.running).toBe(true)
    } finally {
      held.close()
      stream.close()
    }
  }, 300_000)

  it('1d. a real request landing exactly between the asleep write and the recheck: reverted to active, no mail, no audit note', async () => {
    const ownerId = await makeOwner(1)
    await writeAccountLimits({ activeLimit: 1, totalLimit: 12 })
    const target = await makePocketbase(ownerId, 'Woken between the write and the recheck')
    await prisma.project.update({ where: { id: target.id }, data: { idleMinutes: 1 } })
    await syncRoutes() // the proxy's own, much shorter idle reap needs the new idleMinutes value

    // Genuinely RESTING - the proxy's own reap, not a reading aged by hand - same as every other
    // case here relies on for a candidate that really is quiet. No clock jump needed: this calls
    // putProjectToSleep directly, bypassing runOnce's own age-based candidate selection entirely,
    // to land the real request in the exact window putProjectToSleep's own doc describes.
    let resting = false
    for (let i = 0; i < 40; i++) {
      if ((await containerState(target.slug))?.running === false) { resting = true; break }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    expect(resting).toBe(true)

    mailSpy.mockClear()
    const didSleep = await putProjectToSleep(target.id, undefined, async () => {
      // The DB write has landed but syncRoutes() has not run yet - the route file still shows
      // this project's pre-sleep entry, so this wakes it exactly as an ordinary visitor's request
      // would wake any other RESTING project: the proxy's own doing, the panel never consulted.
      expect(await call(target.host)).toBe(200)
    })

    expect(didSleep).toBe(false)
    expect((await row(target.id)).status).toBe('active') // reverted: woken in the gap
    expect((await containerState(target.slug))?.running).toBe(true)
    expect(mailSpy).not.toHaveBeenCalled()
    expect(await prisma.auditLog.findFirst({ where: { action: 'project.auto_sleep', targetId: target.id } })).toBeNull()
  }, 300_000)

  it('2. a real request landing between selection and the final check keeps it awake, while an identically jumped sibling sleeps in the same pass', async () => {
    const idleDays = await readAutoSleepDays()
    const ownerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    const target = await makePocketbase(ownerId, 'Raced')
    const sibling = await makePocketbase(ownerId, 'Raced sibling control')
    await runOnce()
    const jumpedAt = jumpClock(idleDays + 1)
    await waitForFreshStatus(jumpedAt)

    // The real gap the module doc for putProjectToSleep describes ("deciding and acting on many
    // projects can take minutes"): runOnce's own test-only seam calls this for every candidate
    // this pass has already decided to sleep, right before stillSafeToSleep's own fresh re-read
    // for that one project - no mock of Prisma itself. A real request alone would not be enough:
    // this pass's own syncPocketbaseActivity already ran, so it would not feed lastActiveAt until
    // the next pass, too late for this one's own decision - recordProjectActivity stands in for
    // that, the same real, unchanged write a real request eventually causes. The request itself
    // still has to happen too, for a different reason: otherwise the proxy's own, much shorter
    // idle reap - which only ever watches its own real in-flight tracking, never this column - has
    // no idea anything happened and stops the container anyway on this exact jump, regardless of
    // what the database decides.
    await runOnce({
      beforeSleepAttempt: async (candidate) => {
        if (candidate.id === target.id) {
          await call(target.host)
          await recordProjectActivity(target.id)
        }
      },
    })
    resetClock() // see case 1's own comment on why this cannot wait for the next test

    expect((await row(sibling.id)).status).toBe('asleep') // control: no race, sleeps as normal
    expect((await row(target.id)).status).toBe('active') // the raced write landed in the gap
    expect((await containerState(target.slug))?.running).toBe(true)
  }, 300_000)

  it('3. a stream open since before the window started keeps it awake, but only while it stays open', async () => {
    const idleDays = await readAutoSleepDays()
    const ownerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    const target = await makePocketbase(ownerId, 'Streaming')
    const control = await makePocketbase(ownerId, 'Streaming control')
    await runOnce()
    await syncRoutes()

    const stream = await openRealtimeStream(target.host)
    try {
      const jumpedAt = jumpClock(idleDays + 1)
      await waitForFreshStatus(jumpedAt)
      expect(stream.isOpen()).toBe(true) // still open at the moment of the real check

      await runOnce()
      resetClock() // see case 1's own comment on why this cannot wait for the next test - and
      // before jumping again below: a second jump not reset first would compound on this one.
      expect((await row(control.id)).status).toBe('asleep') // no stream: really idle
      expect((await row(target.id)).status).toBe('active') // its own last request is just as old - only the open stream kept it current
    } finally {
      stream.close()
    }

    await new Promise((resolve) => setTimeout(resolve, 500)) // let the close register
    // Twice the usual jump, not idleDays + 1 again: while the stream was open, the first pass's
    // own syncPocketbaseActivity recorded target as active right then (inflight > 0, not merely a
    // stale s.last), at phase one's own jumped "now" - only seconds before this phase's real
    // baseline. Jumping by the usual amount a second time would land barely past that already-
    // jumped reading, not idleDays past it; jumping by twice as much does.
    const jumpedAgain = jumpClock(2 * (idleDays + 1))
    await waitForFreshStatus(jumpedAgain)

    // Genuinely RESTING - the proxy's own reap, not merely a status.json whose generatedAt moved -
    // before trusting it: a status write and the reap it triggers are not the same tick, and the
    // new PocketBase safeguard in stillSafeToSleep only ever sleeps a container already down.
    let resting = false
    for (let i = 0; i < 40; i++) {
      if ((await containerState(target.slug))?.running === false) { resting = true; break }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
    expect(resting).toBe(true)

    await runOnce()
    resetClock() // see case 1's own comment on why this cannot wait for the next test
    expect((await row(target.id)).status).toBe('asleep') // closed, aged again, nothing new: now it sleeps too
  }, 300_000)

  it('4. a broken or missing proxy status leaves every project unknown and awake, and recovers once it is readable again', async () => {
    const idleDays = await readAutoSleepDays()
    const ownerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
    const p1 = await makePocketbase(ownerId, 'Status p1')
    const p2 = await makePocketbase(ownerId, 'Status p2')
    await runOnce()
    const jumpedAt = jumpClock(idleDays + 1)
    await waitForFreshStatus(jumpedAt)

    const file = statusFilePath()

    // Broken content, right before runOnce() - chmod 000 proves nothing as root, which this runs
    // as, so the file is corrupted instead. status.json is one file shared by every project this
    // proxy tracks, so there is no "control that still sleeps" within this one broken-file pass -
    // both must stay unknown, which is itself the proof it is read, not ignored.
    await fs.writeFile(file, 'not valid json {{{')
    await runOnce()
    expect((await row(p1.id)).status).toBe('active')
    expect((await row(p2.id)).status).toBe('active')

    // Second variant: the file missing outright.
    await fs.rm(file, { force: true })
    await runOnce()
    expect((await row(p1.id)).status).toBe('active')
    expect((await row(p2.id)).status).toBe('active')

    // The control: nothing broken now, no new request to either project, only waiting for the
    // real proxy's own heartbeat to rewrite a fresh, valid file - both correctly sleep once it is
    // readable and current again, proving the two "active" results above were really about the
    // file, not some other reason nothing ever sleeps.
    await waitForFreshStatus(new Date())
    await runOnce()
    resetClock() // see case 1's own comment on why this cannot wait for the next test
    expect((await row(p1.id)).status).toBe('asleep')
    expect((await row(p2.id)).status).toBe('asleep')
  }, 300_000)

  it('5. a "keep awake" PocketBase project and an invited account stay awake, with a sleeping control in the same pass', async () => {
    const idleDays = await readAutoSleepDays()
    const selfOwnerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 3, totalLimit: 12 })
    const keepAwake = await makePocketbase(selfOwnerId, 'Keep awake')
    const control = await makePocketbase(selfOwnerId, 'Keep awake control')
    const invitedOwnerId = await makeOwner(null)
    const invited = await makePocketbase(invitedOwnerId, 'Invited')
    await runOnce()
    await prisma.project.update({ where: { id: keepAwake.id }, data: { idleMinutes: 0 } })

    const jumpedAt = jumpClock(idleDays + 1)
    await waitForFreshStatus(jumpedAt)
    await runOnce()
    resetClock() // see case 1's own comment on why this cannot wait for the next test

    expect((await row(control.id)).status).toBe('asleep') // same account, same age, no protection
    expect((await row(keepAwake.id)).status).toBe('active')
    expect((await row(invited.id)).status).toBe('active') // never a candidate: owner.projectLimit is null

    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })
  }, 300_000)

  // Supabase is never put to sleep by this PR regardless of its own cron file - syncSupabaseActivity
  // marks every Supabase candidate unknown unconditionally (specs/018, point 2's own gateway-wide
  // count is not built yet). This proves only that hasScheduleOrCron's compose-reading branch
  // itself still reads a real file correctly, nothing about Supabase ever sleeping - named as such,
  // not as a sleep proof.
  it('5b. hasScheduleOrCron reads a real Supabase compose file correctly (Supabase is never slept by this PR either way)', async () => {
    const selfOwnerId = await makeOwner(2)
    const cronSupabaseId = await makeSupabaseRow(selfOwnerId, true)
    const plainSupabaseId = await makeSupabaseRow(selfOwnerId, false)
    await runOnce()
    expect((await row(cronSupabaseId)).status).toBe('active')
    expect((await row(plainSupabaseId)).status).toBe('active') // unknown either way - not a cron proof
  }, 60_000)

  it('6. with no free slot, the real external path gets 503 with a once-a-day note; a resting sibling then frees a slot and the same request gets 200', async () => {
    const ownerId = await makeOwner(2)
    await writeAccountLimits({ activeLimit: 3, totalLimit: 12 })
    const x = await makePocketbase(ownerId, 'Wake X')
    await makePocketbase(ownerId, 'Wake Y')
    const z = await makePocketbase(ownerId, 'Wake Z')
    await writeAccountLimits({ activeLimit: 2, totalLimit: 12 })

    const zId = (await prisma.project.findFirstOrThrow({ where: { slug: z.slug } })).id
    await prisma.project.update({ where: { id: zId }, data: { status: 'asleep' } })
    await run('docker', ['stop', `${z.slug}-pb`])
    await syncRoutes()

    // No resting sibling yet: a real outside request gets a real 503, and it is noted once.
    expect(await call(z.host)).toBe(503)
    expect((await row(zId)).status).toBe('asleep')
    const refusals = () => prisma.auditLog.findMany({ where: { action: 'pocketbase.wake_refused', targetId: zId } })
    expect((await refusals()).length).toBe(1)
    expect(await call(z.host)).toBe(503) // a second refusal the same day adds nothing new
    expect((await refusals()).length).toBe(1)

    // X goes RESTING (its own idle reap, simulated directly): a slot can now be freed from it.
    await run('docker', ['stop', `${x.slug}-pb`])
    const xId = (await prisma.project.findFirstOrThrow({ where: { slug: x.slug } })).id
    expect((await row(xId)).status).toBe('active') // RESTING is a container fact, not a row change

    expect(await call(z.host)).toBe(200)
    expect((await row(xId)).status).toBe('asleep')
    expect((await row(zId)).status).toBe('active')
    expect((await containerState(z.slug))?.running).toBe(true)
  }, 300_000)
})
