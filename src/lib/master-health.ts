import { connect } from 'node:net'

/**
 * Whether each service of the master database stack answers. A look only: the stack is part of the
 * installation, and nothing in the panel starts, stops or removes it.
 *
 * A service with a health address must answer it well; for the others the port being open is all
 * that can be asked without a key.
 */
export const MASTER_CHECKS: { name: string; host: string; port: number; path?: string }[] = [
  { name: 'Database', host: 'master-db', port: 5432 },
  { name: 'Auth', host: 'auth', port: 9999, path: '/health' },
  { name: 'REST', host: 'rest', port: 3000 },
  { name: 'Realtime', host: 'realtime', port: 4000 },
  { name: 'Storage', host: 'storage', port: 5000, path: '/status' },
  { name: 'Image processing', host: 'imgproxy', port: 5001 },
  { name: 'Edge functions', host: 'functions', port: 9000 },
  { name: 'Database API', host: 'meta-private', port: 8080, path: '/health' },
  { name: 'Studio', host: 'studio', port: 3000 },
  { name: 'Gateway', host: 'system-gateway', port: 8000 },
]

export type MasterCheck = (typeof MASTER_CHECKS)[number]

export async function answers({ host, port, path }: MasterCheck, timeoutMs = 3000): Promise<boolean> {
  if (path) {
    try {
      return (await fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })).ok
    } catch {
      return false
    }
  }
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export async function masterHealth(probe: (check: MasterCheck) => Promise<boolean> = answers) {
  return Promise.all(MASTER_CHECKS.map(async (check) => ({ name: check.name, up: await probe(check) })))
}
