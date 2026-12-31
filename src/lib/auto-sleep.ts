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
  /**
   * Last known outside use, from any source; null only until the runtime has recorded a first
   * reading for this project (never derived from `createdAt` - a project created long before
   * auto-sleep shipped, or before anything watched it, must not look idle since then).
   */
  lastActiveAt: Date | null
  /** A project with its own cron jobs or a schedule is exempt - see the module doc. */
  hasScheduleOrCron: boolean
  /**
   * This pass could not fully trust what "used" means for this project this time - a log that
   * could not be read, a source that does not cover the whole window, or the very first reading
   * (nothing yet to compare against). When in doubt, never the reason it sleeps.
   */
  activityUnknown: boolean
}

export const DEFAULT_AUTO_SLEEP_DAYS = 2

/**
 * Projects to put to sleep right now: active, a real last-use reading on hand (never a project
 * still waiting for its first one), the idle window fully elapsed since then, no own schedule or
 * cron jobs, and nothing about this pass's reading left unknown.
 */
export function decideAutoSleep(
  projects: ProjectActivity[],
  options: { now: number; idleDays?: number },
): ProjectActivity[] {
  const idleMs = (options.idleDays ?? DEFAULT_AUTO_SLEEP_DAYS) * 24 * 60 * 60 * 1000
  return projects.filter((project) => {
    if (project.hasScheduleOrCron || project.activityUnknown || project.lastActiveAt === null) return false
    return options.now - project.lastActiveAt.getTime() >= idleMs
  })
}
