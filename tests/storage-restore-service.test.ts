/**
 * `restoreStorageBackup` pauses Storage for the moment of a restore (see `backup.ts`): it must
 * restart only a service that was actually running before, and a failed restart must be reported
 * back, not swallowed — the project's files landing with nobody told Storage never came back up.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  home: '',
  archive: '',
  running: new Set<string>(),
  stopServices: vi.fn(async (_dir: string, services: string[]) => services),
  startServices: vi.fn(async (_dir: string, services: string[]) => services),
}))

vi.mock('child_process', async (original) => {
  const real = await original<typeof import('child_process')>()
  return {
    ...real,
    exec: ((command: string, options: unknown, callback?: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      const cb = typeof options === 'function' ? options : callback
      const match = /docker ps -q --filter name=\^(.+)\$/.exec(command)
      if (match) return cb?.(null, { stdout: state.running.has(match[1]) ? 'abc123\n' : '', stderr: '' })
      return real.exec(command, options as never, callback as never)
    }) as typeof real.exec,
  }
})
vi.mock('@/lib/service-groups', () => ({ stopServices: state.stopServices, startServices: state.startServices }))
vi.mock('@/lib/paths', async (original) => ({
  ...(await original<typeof import('@/lib/paths')>()),
  getProjectVolumesPath: (slug: string) => path.join(state.home, slug, 'docker', 'volumes'),
}))
vi.mock('@/lib/db', () => ({
  prisma: {
    projectBackup: {
      findUnique: async () => ({ id: 'b', kind: 'storage', status: 'completed', fileName: 'b.tar.gz', filePath: state.archive }),
      update: async () => ({}),
    },
    projectEnvVar: { findFirst: async () => null },
  },
}))

import { restoreStorageBackup } from '@/lib/backup'

beforeEach(async () => {
  state.home = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-svc-'))
  state.running = new Set()
  state.stopServices.mockClear().mockImplementation(async (_dir: string, services: string[]) => services)
  state.startServices.mockClear().mockImplementation(async (_dir: string, services: string[]) => services)
  const { execFileSync } = await import('node:child_process')
  const folder = await fs.mkdtemp(path.join(state.home, 'src-'))
  state.archive = `${folder}.tgz`
  execFileSync('tar', ['-czf', state.archive, '-C', folder, '.'])
})
afterEach(() => fs.rm(state.home, { recursive: true, force: true }))

const restore = () => restoreStorageBackup('b', { id: 'mine', slug: 'mine' })

describe('restoreStorageBackup and the storage service', () => {
  it('leaves an already-stopped Storage stopped', async () => {
    await restore()
    expect(state.stopServices).not.toHaveBeenCalled()
    expect(state.startServices).not.toHaveBeenCalled()
  })

  it('stops and restarts only the services that were running', async () => {
    state.running.add('mine-storage')
    await restore()
    expect(state.stopServices).toHaveBeenCalledWith(expect.any(String), ['storage'])
    expect(state.startServices).toHaveBeenCalledWith(expect.any(String), ['storage'])
  })

  it('reports it, and logs it, when Storage does not start again', async () => {
    state.running.add('mine-storage')
    state.running.add('mine-imgproxy')
    state.startServices.mockRejectedValueOnce(new Error('container failed to start'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await restore()
    expect(result.warning).toMatch(/Storage did not start again/)
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('Storage did not start again'))
    logged.mockRestore()
  })

  it('does not fail the restore itself when Storage does not start again', async () => {
    state.running.add('mine-storage')
    state.startServices.mockRejectedValueOnce(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(restore()).resolves.toMatchObject({ target: 'mine' })
    vi.restoreAllMocks()
  })
})
