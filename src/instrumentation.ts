/**
 * Started once when the server boots (Next.js instrumentation hook).
 *
 * The idle reaper lives here rather than in a scheduler outside the app: what it stops are this
 * app's own service groups, so it belongs to the app's lifetime. A panel that is not running has no
 * services to reap, and there is no second moving part to secure, monitor or discover later.
 */
export async function register(): Promise<void> {
  // The instrumentation hook also runs for the edge runtime, where there is no database client and
  // no docker socket. The reaper only makes sense in the node server.
  //
  // Written as `if (process.env.NEXT_RUNTIME === 'nodejs') { ... }` and not as an early return: the
  // value is inlined per compilation, and only this shape lets the bundler drop the branch — and
  // with it the import — from the edge bundle. With an early return the import survives into the
  // edge compilation, which then fails on the node-only modules it pulls in.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    if (process.env.NODE_ENV === 'production') {
      const { publishedSecrets } = await import('./lib/published-secrets')
      const open = publishedSecrets(process.env)
      if (open.length > 0) {
        console.error(`[instrumentation] not starting: ${open.join(', ')} still holds a value printed in the repository. Set your own.`)
        process.exit(1)
      }
    }
    try {
      const { startOnce } = await import('./lib/idle-reaper-runtime')
      startOnce()
    } catch (error) {
      // Never let optional housekeeping prevent the server from starting: a panel that boots without
      // the reaper is degraded, a panel that does not boot is down.
      console.error(
        `[instrumentation] idle reaper did not start: ${error instanceof Error ? error.message : error}`
      )
    }

    try {
      const { startBackupSchedulerOnce } = await import('./lib/backup-scheduler-runtime')
      startBackupSchedulerOnce()
    } catch (error) {
      console.error(
        `[instrumentation] backup scheduler did not start: ${error instanceof Error ? error.message : error}`
      )
    }

    try {
      const { startRetentionOnce } = await import('./lib/retention')
      startRetentionOnce()
    } catch (error) {
      console.error(`[instrumentation] retention did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      const { startIssuerRefreshOnce } = await import('./lib/third-party-auth')
      startIssuerRefreshOnce()
    } catch (error) {
      console.error(`[instrumentation] issuer key refresh did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      const { removeLeftoverBridges } = await import('./lib/readonly-sql')
      void removeLeftoverBridges().catch((error) => console.error(`[instrumentation] SQL bridges were not cleaned up: ${error instanceof Error ? error.message : error}`))
    } catch (error) {
      console.error(`[instrumentation] SQL bridge cleanup did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      const { mountAllFunctionsReadOnly } = await import('./lib/functions-mount')
      void mountAllFunctionsReadOnly().catch((error) => console.error(`[instrumentation] functions folders were not checked: ${error instanceof Error ? error.message : error}`))
    } catch (error) {
      console.error(`[instrumentation] functions folder check did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      const { separateAllProjects } = await import('./lib/private-network-apply')
      void separateAllProjects().catch((error) => console.error(`[instrumentation] project networks were not checked: ${error instanceof Error ? error.message : error}`))
    } catch (error) {
      console.error(`[instrumentation] project network check did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      const { publishRefs } = await import('./lib/project-refs-publish')
      void publishRefs().catch((error) => console.error(`[instrumentation] project refs were not published: ${error instanceof Error ? error.message : error}`))
    } catch (error) {
      console.error(`[instrumentation] project refs did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      const { reconcile } = await import('./lib/engines/pocketbase')
      void Promise.resolve(reconcile()).catch((error) => console.error(`[instrumentation] PocketBase projects were not reconciled: ${error instanceof Error ? error.message : error}`))
    } catch (error) {
      console.error(`[instrumentation] PocketBase engine did not start: ${error instanceof Error ? error.message : error}`)
    }

    try {
      // A redeploy brings a new image; the relay follows it.
      const { syncMailRelay } = await import('./lib/mail-relay')
      void syncMailRelay()
    } catch (error) {
      console.error(`[instrumentation] mail relay was not started: ${error instanceof Error ? error.message : error}`)
    }

    try {
      // The panel's own host as a file-provider route, so a redeploy needs no Docker re-discovery
      // and does not answer 503 for minutes (#108).
      const { ensurePanelFileRoute } = await import('./lib/traefik')
      const file = await ensurePanelFileRoute()
      if (file) console.log(`[instrumentation] panel file route written: ${file}`)
    } catch (error) {
      console.error(
        `[instrumentation] panel file route could not be written: ${error instanceof Error ? error.message : error}`
      )
    }

    try {
      // The proxy's only call into the panel (specs/018's wake-on-request) - its own listener,
      // not a Next.js route, so it is never on the path Traefik routes to and never sees the
      // x-forwarded-* headers Next's own server fills in on every request (see the module).
      const { startOnce: startInternalWakeServer } = await import('./lib/internal-wake-server')
      startInternalWakeServer()
    } catch (error) {
      console.error(`[instrumentation] internal wake listener did not start: ${error instanceof Error ? error.message : error}`)
    }
  }
}
