/**
 * "Not running on purpose" (specs/018): `paused` (the owner stopped it) and `asleep` (the
 * account's active limit put it down, or it will once auto-sleep lands) both mean the same thing
 * to every place that offers a way back — Resume, settings guards, the project-progress banner.
 * Only this says so, so a status added later needs one line, not a grep across the panel.
 */
const DORMANT_ON_PURPOSE = new Set(['paused', 'asleep'])

export function isDormantOnPurpose(status: string): boolean {
  return DORMANT_ON_PURPOSE.has(status)
}
