import type { Engine } from '../types'

/**
 * Placeholder. The PocketBase engine is built here (specs/015-pocketbase-engine); replace these
 * with the real operations and set `available` when it can create projects.
 */
const notYet = async (): Promise<never> => {
  throw new Error('The PocketBase engine is not built yet')
}

export const pocketbaseEngine: Engine = {
  id: 'pocketbase',
  label: 'PocketBase',
  description: 'One small container per project, ready in seconds, asleep when idle.',
  available: false,
  capabilities: new Set(['realtime', 'storage', 'sleep']),
  settingsSections: [],
  versions: async () => [],
  create: notYet,
  start: notYet,
  stop: notYet,
  delete: notYet,
  status: notYet,
  upgrade: notYet,
  backup: notYet,
  restore: notYet,
  logs: notYet,
  usage: notYet,
  adminUrl: notYet,
  connection: notYet,
  domainChanged: notYet,
  settingsChanged: notYet,
}
