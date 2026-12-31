/**
 * Auto-sleep (specs/018): a self-registered account's unused database sleeps after N days, so a
 * limited account's 10 dormant slots do not fill up with things nobody is using, and so an
 * account that stops paying attention does not go on holding active slots forever.
 *
 * "Used" is a request that reached the project from outside (a PocketBase project's own router,
 * or a Supabase project's shared gateway) or a person working on it in the panel or Studio — never
 * the database's own internal activity, which never stops on its own. A project with its own cron
 * jobs or a schedule is never put to sleep by this: those keep calling out on their own schedule
 * long after a person last looked at the project, and "idle" would be the wrong word for it.
 *
 * Pure: no database, no docker, no clock of its own, same split as idle-reaper.ts. The wiring
 * lives in auto-sleep-runtime.ts.
 */

export interface ProjectActivity {
  id: string
  slug: string
  /** Last known outside use, from any source; null if never recorded (treated as created now). */
  lastActiveAt: Date | null
  createdAt: Date
  /** A project with its own cron jobs or a schedule is exempt - see the module doc. */
  hasScheduleOrCron: boolean
}

export const DEFAULT_AUTO_SLEEP_DAYS = 2

/**
 * Projects to put to sleep right now: active, unlimited idle window elapsed since the last known
 * use (or since creation, for one never yet recorded as used), and not exempt for having its own
 * schedule or cron jobs.
 */
export function decideAutoSleep(
  projects: ProjectActivity[],
  options: { now: number; idleDays?: number },
): ProjectActivity[] {
  const idleMs = (options.idleDays ?? DEFAULT_AUTO_SLEEP_DAYS) * 24 * 60 * 60 * 1000
  return projects.filter((project) => {
    if (project.hasScheduleOrCron) return false
    const since = (project.lastActiveAt ?? project.createdAt).getTime()
    return options.now - since >= idleMs
  })
}
