/** An archive may be an upload and the storage folder is writable by containers: neither is trusted. */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ home: '', archive: '' }))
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

const made: string[] = []
const at = (...parts: string[]) => path.join(state.home, ...parts)
const storage = (slug: string, ...parts: string[]) => at(slug, 'docker', 'volumes', 'storage', ...parts)
const restore = () => restoreStorageBackup('b', { id: 'mine', slug: 'mine' })

/** An archive of what `fill` puts into an empty folder. */
async function archive(fill: (folder: string) => Promise<void>, names = ['.']) {
  const folder = await fs.mkdtemp(at('src-'))
  await fill(folder)
  state.archive = `${folder}.tgz`
  execFileSync('tar', ['-czf', state.archive, '-C', folder, ...names])
}
const put = async (folder: string, name: string, text: string) => {
  await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true })
  await fs.writeFile(path.join(folder, name), text)
}

beforeEach(async () => {
  state.home = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-'))
  made.push(state.home)
  await put(storage('theirs'), 'stub/theirs/file', 'theirs')
  await fs.mkdir(storage('mine'), { recursive: true })
})
afterAll(() => Promise.all(made.map((dir) => fs.rm(dir, { recursive: true, force: true }))))

const untouched = async () => {
  expect((await fs.readdir(storage('theirs'), { recursive: true })).sort()).toEqual(['stub', 'stub/theirs', 'stub/theirs/file'])
  expect(await fs.readFile(storage('theirs', 'stub/theirs/file'), 'utf8')).toBe('theirs')
}
const volumes = async () => (await fs.readdir(at('mine', 'docker', 'volumes'))).sort()

describe('restoring a storage archive', () => {
  it('puts a good backup of another project under this one, beside what is there', async () => {
    await put(storage('mine'), 'stub/mine/kept', 'kept')
    await archive((dir) => put(dir, 'stub/source/bucket/a.txt', 'A'))
    await restore()
    expect(await fs.readFile(storage('mine', 'stub/mine/bucket/a.txt'), 'utf8')).toBe('A')
    expect(await fs.readFile(storage('mine', 'stub/mine/kept'), 'utf8')).toBe('kept')
    expect(await volumes()).toEqual(['storage'])
  })

  it.each([
    ['a symbolic link', (dir: string) => fs.symlink(storage('theirs'), path.join(dir, 'out'))],
    ['the bucket folder as a link', (dir: string) => fs.symlink(storage('theirs', 'stub'), path.join(dir, 'stub'))],
    ['a hard link', async (dir: string) => (await put(dir, 'a', 'x'), fs.link(path.join(dir, 'a'), path.join(dir, 'b')))],
    ['a named pipe', async (dir: string) => void execFileSync('mkfifo', [path.join(dir, 'pipe')])],
  ])('refuses %s and changes nothing', async (_what, fill) => {
    await archive(async (dir) => void (await fill(dir)))
    await expect(restore()).rejects.toThrow(/Nothing was changed/)
    expect(await fs.readdir(storage('mine'))).toEqual([])
    expect(await volumes()).toEqual(['storage'])
    await untouched()
  })

  it('refuses a name that climbs out', async () => {
    const folder = await fs.mkdtemp(at('src-'))
    await put(folder, 'inner/x', 'x')
    state.archive = `${folder}.tgz`
    execFileSync('tar', ['-czf', state.archive, '-P', '-C', path.join(folder, 'inner'), '../inner/x'])
    await expect(restore()).rejects.toThrow(/leave its folder/)
  })

  it('writes through no link a container left in the storage folder', async () => {
    await fs.symlink(storage('theirs', 'stub'), storage('mine', 'stub'))
    await archive((dir) => put(dir, 'stub/theirs/file', 'replaced'))
    await expect(restore()).rejects.toThrow(/is a link/)
    await untouched()
  })
})
