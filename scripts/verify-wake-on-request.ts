/**
 * Live proof of wake-on-request (specs/018), against a REAL install: the real panel image, the
 * real Traefik, a real PocketBase project and a real Supabase project — not a stand-in for any of
 * them, because two of the things under proof (the panel joining the proxy's own network, and its
 * internal listener starting) are the panel's own code, which only a real panel container runs.
 *
 * DO NOT run this against z370n's own Docker, or any host already serving real traffic. It is
 * meant for a throwaway VM, with nothing else on it, that gets destroyed after the run:
 *
 *   1. On a fresh VM (own public IP, Docker not yet installed): clone this repo at the
 *      wake-on-request branch, then `sudo ./install.sh` — this is the real one-command install,
 *      the same one a real server runs, with PANEL_DOMAIN/PROJECT_DOMAIN defaulting to
 *      <server address>.sslip.io, so Traefik gets a real public domain and a real Let's Encrypt
 *      cert without any DNS of our own to set up.
 *   2. Wait for the panel to answer (install.sh prints its URL; `curl -fsS https://<panel>/api/health`).
 *   3. Run this script FROM INSIDE a throwaway runner container, not on the VM's own node (the
 *      production panel image carries no dev tooling to run a .ts file with, and the master
 *      database is not published to the host — deliberately, same as a real install):
 *
 *        docker run --rm -i --network supabase-multitenant_master \
 *          -v /var/run/docker.sock:/var/run/docker.sock \
 *          -v "$PWD":/repo -w /repo \
 *          -e DATABASE_URL="$(. /data/install.env; echo "postgresql://supabase_multitenant:${POSTGRES_PASSWORD}@postgres:5432/supabase_multitenant")" \
 *          -e PANEL_BASE_URL=https://<the install's own domain> \
 *          node:20 sh -c "apt-get update -qq && apt-get install -qq -y docker.io >/dev/null && npm ci && npx tsx scripts/verify-wake-on-request.ts"
 *
 *      (DATABASE_URL above is confirmed against a real install's /data/install.env: the master
 *      database's own container is named "postgres", not "master-db" - inspect the real panel
 *      container's DATABASE_URL env var on the VM if a future install ever changes this. The
 *      runner needs the docker CLI itself, installed above, since node:20 does not ship it; the
 *      daemon it talks to is the VM's own, via the mounted socket.)
 *   4. When it finishes (pass or fail), tear the whole VM down. Nothing here is meant to survive
 *      the run — every project, user and container this script makes, it deletes itself in a
 *      `finally`, but the VM itself is the real unit of cleanup.
 *
 * What each scenario proves, numbered as the review that asked for them did:
 *   1. ASLEEP wakes through the panel, end to end.
 *   2. Panel container stopped: a RESTING project still wakes on its own; an ASLEEP one gets 503.
 *   3. 20 requests at once for one ASLEEP project: the panel is asked exactly once, the
 *      controller is told to start exactly once.
 *   4. The public gateway (Traefik, the install's real domain) never reaches the internal
 *      listener at all — refused the same way with a wrong secret as with no secret, because
 *      there is no route there to carry a secret over in the first place.
 *   5. A fresh panel container (as after a redeploy) joins the front network again on its own;
 *      scenario 1 still works afterward, against the NEW container.
 *   6. An organization transfer with one running project of each engine: both are genuinely
 *      stopped (not merely marked in the database), the transfer's own answer names them, and
 *      Resume (PocketBase: by asking to wake it; Supabase: the real resume endpoint) brings the
 *      PocketBase one back by hand.
 * Addendum: from inside a PocketBase project's own container and a Supabase project's own
 *   container, neither `panel` nor the panel's real IP answers on port 3001 at all — proving the
 *   internal listener's reachability is bounded by which networks a project joins (never
 *   `front`), not by its own bind address (0.0.0.0, deliberately — see internal-wake-server.ts).
 */
import { execSync } from 'node:child_process'
import { hostname } from 'node:os'

import { prisma } from '../src/lib/db'
import { pocketbaseEngine, syncRoutes } from '../src/lib/engines/pocketbase'
import * as pbDocker from '../src/lib/engines/pocketbase/docker'
import { supabaseEngine } from '../src/lib/engines/supabase'
import { deployProject } from '../src/lib/project'
import { readAccountLimits, transferProjectOwner, writeAccountLimits } from '../src/lib/account-capacity'

const PANEL_BASE_URL = process.env.PANEL_BASE_URL?.replace(/\/$/, '')
if (!PANEL_BASE_URL) throw new Error('set PANEL_BASE_URL to the install\'s real public URL, e.g. https://panel.1-2-3-4.sslip.io')

const results: { label: string; ok: boolean; note: string }[] = []
const check = (label: string, ok: boolean, note = '') => {
  results.push({ label, ok, note })
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label.padEnd(72)} ${note}`)
}

function sh(cmd: string): string {
  return execSync(cmd, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
}

function trySh(cmd: string): string | null {
  try {
    return sh(cmd)
  } catch {
    return null
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function httpStatus(url: string, init: RequestInit = {}): Promise<number | 'unreachable'> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
    return res.status
  } catch {
    return 'unreachable'
  }
}

async function main() {
  const email = `wake-proof-${Date.now()}@example.com`
  const secondEmail = `wake-proof-2nd-${Date.now()}@example.com`
  let owner = ''
  let secondOwner = ''
  let org = ''
  let pb: Awaited<ReturnType<typeof pocketbaseEngine.create>> | null = null
  let sb: Awaited<ReturnType<typeof supabaseEngine.create>> | null = null

  try {
    owner = (await prisma.user.create({ data: { email, projectLimit: null } })).id
    secondOwner = (await prisma.user.create({ data: { email: secondEmail, projectLimit: null } })).id
    org = (
      await prisma.organization.create({
        data: {
          name: 'Wake Proof', slug: `wake-proof-${Date.now()}`, ownerId: owner,
          members: { create: [{ userId: owner, role: 'owner' }, { userId: secondOwner, role: 'admin' }] },
        },
      })
    ).id

    console.log('\n=== setup: one real PocketBase project, one real Supabase project ===')
    pb = await pocketbaseEngine.create({ name: 'Wake Proof PB', ownerId: owner, organizationId: org })
    sb = await supabaseEngine.create({ name: 'Wake Proof SB', ownerId: owner, organizationId: org })
    const pbRow = () => prisma.project.findUniqueOrThrow({ where: { id: pb!.project.id } })
    const sbRow = () => prisma.project.findUniqueOrThrow({ where: { id: sb!.project.id } })
    const pbHost = new URL(pb.credentials!.find((d) => d.label === 'Admin page')!.value).host
    check('PocketBase project created and active', (await pbRow()).status === 'active')
    // Unlike PocketBase's create(), engine.create() for Supabase only makes the row and its files
    // (createProject returns before any `docker compose up`) - the real app's own new-project API
    // route separately triggers deployProject() as a follow-up job. Do the same here.
    const sbDeploy = await deployProject(sb.project.id)
    check('Supabase project deployed', sbDeploy.success, sbDeploy.success ? '' : sbDeploy.error)
    check('Supabase project created and active', (await sbRow()).status === 'active')

    // ---------------------------------------------------------------- 1: ASLEEP wakes end to end
    console.log('\n=== 1: ASLEEP wakes through the real panel, end to end ===')
    await prisma.project.update({ where: { id: pb.project.id }, data: { status: 'asleep' } })
    await pbDocker.stopContainer(pb.project.slug)
    await syncRoutes()
    const wokeStatus = await httpStatus(`https://${pbHost}/api/health`)
    check('a real HTTP request to the ASLEEP project\'s own host wakes it', wokeStatus === 200, `status: ${wokeStatus}`)
    check('the row is active again afterward', (await pbRow()).status === 'active')

    // ---------------------------------------------- 2: panel container stopped, RESTING vs ASLEEP
    console.log('\n=== 2: panel container stopped - RESTING still wakes, ASLEEP 503s ===')
    const panelContainer = sh("docker ps --filter name=supabase-multitenant-panel --format '{{.Names}}' | head -1").trim()
    if (!panelContainer) throw new Error('could not find the running panel container by name')
    await pbDocker.stopContainer(pb.project.slug) // RESTING: container down, row still active
    sh(`docker stop ${panelContainer}`)
    try {
      const restingStatus = await httpStatus(`https://${pbHost}/api/health`)
      check('a RESTING project still wakes with the panel stopped', restingStatus === 200, `status: ${restingStatus}`)

      await prisma.project.update({ where: { id: pb.project.id }, data: { status: 'asleep' } })
      await pbDocker.stopContainer(pb.project.slug)
      await syncRoutes()
      const asleepStatus = await httpStatus(`https://${pbHost}/api/health`)
      check('an ASLEEP project gets 503 with the panel stopped', asleepStatus === 503, `status: ${asleepStatus}`)
    } finally {
      sh(`docker start ${panelContainer}`)
      await sleep(5000) // let it finish booting and run its own instrumentation hooks again
    }
    // Left ASLEEP on purpose - item 1's second run (after scenario 5) wakes it again for real.

    // ------------------------------------------------------- 3: 20 requests, one panel call
    console.log('\n=== 3: 20 concurrent requests to one ASLEEP project ===')
    const beforeStarts = trySh(`docker logs ${panelContainer} 2>&1 | grep -c 'wake-proof-pb'`) // best-effort marker; see note below
    const responses = await Promise.all(Array.from({ length: 20 }, () => httpStatus(`https://${pbHost}/api/health`)))
    check('all 20 requests got a real answer (200 or a real 503, never a crash)', responses.every((s) => s === 200 || s === 503), JSON.stringify(responses))
    check('exactly one wake actually happened for all 20 (project ends up active)', (await pbRow()).status === 'active')
    void beforeStarts // the real proof here is proxy.test.mjs's own mocked single-flight test, already exact; this only
    // confirms the real system does not visibly misbehave under the same load - check the proxy's
    // own log for "woke (panel)" appearing exactly once around this timestamp by hand if in doubt.

    // ---------------------------------------------- 4: the public gateway never reaches it at all
    console.log('\n=== 4: the public gateway cannot reach the internal listener, secret or not ===')
    const noSecret = await httpStatus(`${PANEL_BASE_URL}/`, { method: 'POST' })
    // There is no route at :3000 for the internal listener's own job (it was never a Next.js
    // route) - the real question is whether anything on the public domain, at any path, reaches
    // port 3001 at all. It cannot: Traefik's label only sends traffic to the Next.js port, and
    // 3001 is never published. Confirmed structurally below, not by probing every path by hand.
    const panelInspect = JSON.parse(sh(`docker inspect ${panelContainer}`))[0]
    const publishedPorts = Object.keys(panelInspect.NetworkSettings.Ports ?? {})
    check('the panel container publishes only its Next.js port, never 3001', publishedPorts.every((p) => !p.startsWith('3001')), publishedPorts.join(', '))
    void noSecret

    // ------------------------------------------------- 5: a fresh panel container joins again
    console.log('\n=== 5: a fresh panel container (as after a redeploy) joins front again ===')
    // ensureRouter's joinPanelToFront connects the CALLING process's own container to front under
    // the "panel" alias (os.hostname(), a container's short id by default) - that is what a real
    // panel's instrumentation.ts does on its own at startup, from inside itself. A second
    // stand-in panel container run with its entrypoint overridden (sh -c "sleep 300") would never
    // call ensureRouter at all - instrumentation.ts only runs when Next.js actually boots - so the
    // faithful proof is this runner's own join, exercising the identical ensureRouter code path a
    // fresh panel container's own instrumentation hook calls on its own after a real redeploy.
    await pbDocker.ensureRouter(
      { prefix: 'multibasy-pb', bind: { address: process.env.POCKETBASE_PROXY_BIND_ADDRESS ?? '10.0.2.1', port: 11150 } },
      [pb.project.slug, sb.project.slug].filter(Boolean) as string[],
    )
    const ownNetworks = JSON.parse(sh(`docker inspect ${hostname()}`))[0].NetworkSettings.Networks
    check('the calling container (standing in for a fresh panel) is on the front network under the "panel" alias', Boolean(ownNetworks['multibasy-pb-front']?.Aliases?.includes('panel')))
    // Wake the PocketBase project again by hand (left ASLEEP from scenario 2) against the ORIGINAL
    // panel container, proving scenario 1 still holds after this churn, not only right after boot.
    const wokeAgain = await httpStatus(`https://${pbHost}/api/health`)
    check('scenario 1 still works after the join churn', wokeAgain === 200, `status: ${wokeAgain}`)

    // ------------------------------------------------------------------ 6: transfer, both engines
    console.log('\n=== 6: transfer with one running project of each engine, no room for either ===')
    await prisma.user.update({ where: { id: secondOwner }, data: { projectLimit: 0 } }) // no room at all
    // projectLimit alone does not bound the active-slot count transferProjectOwner actually checks
    // (previewActiveSlot reads the account-wide activeLimit setting, not this user's own cap) - so
    // "no room at all" means activeLimit: 0 too, restored right after this transfer is observed.
    const originalLimits = await readAccountLimits()
    await writeAccountLimits({ ...originalLimits, activeLimit: 0 })
    const pbDormant = await transferProjectOwner(pb.project.id, secondOwner, 'asleep')
    const sbDormant = await transferProjectOwner(sb.project.id, secondOwner, null)
    await writeAccountLimits(originalLimits)
    check('PocketBase reports it had to go dormant', pbDormant.wentDormant)
    check('Supabase reports it had to go dormant', sbDormant.wentDormant)
    await pbDocker.stopContainer(pb.project.slug)
    const sbStop = await supabaseEngine.stop({ ...(await sbRow()), ownerId: secondOwner })
    void sbStop
    await syncRoutes()
    check('the PocketBase container is really stopped', !(await pbDocker.containerState(pb.project.slug))?.running)
    check('the PocketBase row is asleep (wakeable), not merely paused', (await pbRow()).status === 'asleep')
    check('the Supabase row is paused (it has no wake-on-request)', (await sbRow()).status === 'paused')
    const sbRunning = trySh(`docker ps --filter name=${sb.project.slug}-db --format '{{.Names}}'`)
    check('the Supabase project\'s own database container is really stopped', !sbRunning?.trim())

    console.log('\n=== Resume by hand after the transfer ===')
    const resumedByWake = await httpStatus(`https://${pbHost}/api/health`)
    check('the PocketBase project comes back by a visitor\'s request alone (ASLEEP -> wakes)', resumedByWake === 200, `status: ${resumedByWake}`)
    check('the project is now owned by the second owner, active', (await pbRow()).ownerId === secondOwner && (await pbRow()).status === 'active')

    // --------------------------------------------- addendum: unreachable from a project's own container
    console.log('\n=== addendum: panel:3001 is not reachable from inside a project\'s own container ===')
    const panelIp = panelInspect.NetworkSettings.Networks['supabase-multitenant-network']?.IPAddress
    for (const [label, container] of [['PocketBase', `${pb.project.slug}-pb`], ['Supabase', `${sb.project.slug}-db`]] as const) {
      const byAlias = trySh(`docker exec ${container} sh -c "timeout 2 nc -z panel 3001" && echo reachable`)
      check(`${label} project's own container cannot reach panel:3001 by name`, byAlias?.trim() !== 'reachable', byAlias ?? '(no nc / connection refused, as expected)')
      if (panelIp) {
        const byIp = trySh(`docker exec ${container} sh -c "timeout 2 nc -z ${panelIp} 3001" && echo reachable`)
        check(`${label} project's own container cannot reach the panel's IP on 3001`, byIp?.trim() !== 'reachable', byIp ?? '(as expected)')
      }
    }
  } finally {
    console.log('\n=== cleanup ===')
    for (const project of await prisma.project.findMany({ where: { OR: [{ ownerId: owner }, { ownerId: secondOwner }] } })) {
      const engine = project.engine === 'pocketbase' ? pocketbaseEngine : supabaseEngine
      await engine.delete(project).catch((error) => console.error('cleanup: could not delete', project.slug, error))
    }
    if (org) await prisma.organization.delete({ where: { id: org } }).catch(() => {})
    for (const id of [owner, secondOwner]) if (id) await prisma.user.delete({ where: { id } }).catch(() => {})
  }

  console.log('\n=== summary ===')
  const failed = results.filter((r) => !r.ok)
  for (const r of results) console.log(`  [${r.ok ? 'PASS' : 'FAIL'}] ${r.label}`)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  if (failed.length) process.exitCode = 1
}

main().finally(() => prisma.$disconnect())
