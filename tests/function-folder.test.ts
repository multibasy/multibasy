/** The functions folder is not trusted: nothing the panel does there may follow a link. */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const home = vi.hoisted(() => ({ dir: '' }))
vi.mock('@/lib/paths', async (original) => ({ ...(await original<typeof import('@/lib/paths')>()), getProjectsBasePath: () => home.dir }))

import { ensureFunctionsReadOnly } from '@/lib/compose'
import { deleteFunction, deployFiles, deployFunction, functionFiles, listFunctions, readFunctionSource } from '@/lib/edge-functions'

const functions = (slug: string) => path.join(home.dir, slug, 'docker', 'volumes', 'functions')
const file = (filename: string, text = 'new') => ({ filename, content: Buffer.from(text) })
const made: string[] = []

/** `mine` is the project being worked on, `theirs` another one with a function and a shared file. */
beforeEach(async () => {
  home.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fnlink-'))
  made.push(home.dir)
  for (const slug of ['mine', 'theirs']) await fs.mkdir(path.join(functions(slug), '_shared'), { recursive: true })
  await fs.mkdir(path.join(functions('theirs'), 'f'))
  await fs.writeFile(path.join(functions('theirs'), 'f', 'index.ts'), 'theirs')
  await fs.writeFile(path.join(functions('theirs'), '_shared', 'x.ts'), 'theirs')
})
afterAll(() => Promise.all(made.map((dir) => fs.rm(dir, { recursive: true, force: true }))))

const untouched = async () => {
  expect(await fs.readFile(path.join(functions('theirs'), 'f', 'index.ts'), 'utf8')).toBe('theirs')
  expect(await fs.readFile(path.join(functions('theirs'), '_shared', 'x.ts'), 'utf8')).toBe('theirs')
  expect((await fs.readdir(functions('theirs'), { recursive: true })).sort()).toEqual(['_shared', '_shared/x.ts', 'f', 'f/index.ts'])
}
const link = (at: string, to: string) => fs.symlink(to, path.join(functions('mine'), at))

describe('a link planted in the functions folder', () => {
  it('as a shared folder, a shared file or a folder below it, takes no write', async () => {
    const deploy = (shared: string) => deployFiles('mine', 'g', [file('index.ts'), file(`_shared/${shared}`)])
    await link('_shared/dir', path.join(functions('theirs'), '_shared'))
    await expect(deploy('dir/x.ts')).rejects.toMatchObject({ status: 409 })
    await link('_shared/x.ts', path.join(functions('theirs'), '_shared', 'x.ts'))
    await expect(deploy('x.ts')).rejects.toMatchObject({ status: 409 })
    await fs.rm(path.join(functions('mine'), '_shared'), { recursive: true })
    await link('_shared', path.join(functions('theirs'), '_shared'))
    await expect(deploy('y.ts')).rejects.toMatchObject({ status: 409 })
    await untouched()
    expect(await listFunctions('mine')).toEqual([])
  })

  it('as a function folder, takes no deploy, read, listing or delete', async () => {
    await link('f', path.join(functions('theirs'), 'f'))
    await expect(deployFunction('mine', 'f', 'new')).rejects.toMatchObject({ status: 409 })
    await expect(deployFiles('mine', 'f', [file('index.ts')])).rejects.toMatchObject({ status: 409 })
    await expect(readFunctionSource('mine', 'f')).rejects.toMatchObject({ status: 409 })
    await expect(functionFiles('mine', 'f')).rejects.toMatchObject({ status: 409 })
    await expect(deleteFunction('mine', 'f')).rejects.toMatchObject({ status: 409 })
    expect(await listFunctions('mine')).toEqual([])
    await untouched()
  })

  it('as index.ts or a file beside it, is not read, listed or written through', async () => {
    await fs.mkdir(path.join(functions('mine'), 'g'))
    await link('g/index.ts', path.join(functions('theirs'), 'f', 'index.ts'))
    await link('g/more', functions('theirs'))
    await expect(readFunctionSource('mine', 'g')).rejects.toMatchObject({ status: 409 })
    await expect(deployFunction('mine', 'g', 'new')).rejects.toMatchObject({ status: 409 })
    expect(await functionFiles('mine', 'g')).toEqual([])
    expect(await listFunctions('mine')).toEqual([])
    await untouched()
  })
})

describe('the mount in a project compose', () => {
  it.each([
    ['      - ./volumes/functions:/home/deno/functions:Z', '      - ./volumes/functions:/home/deno/functions:ro,Z'],
    ['      - ./volumes/functions:/home/deno/functions', '      - ./volumes/functions:/home/deno/functions:ro'],
    ['      - "./volumes/functions:/home/deno/functions:rw,z"', '      - "./volumes/functions:/home/deno/functions:ro,z"'],
    ['      - ./volumes/functions:/app/edge-functions:ro,z', '      - ./volumes/functions:/app/edge-functions:ro,z'],
  ])('%s', (before, after) => {
    expect(ensureFunctionsReadOnly(before)).toBe(after)
    expect(ensureFunctionsReadOnly(after)).toBe(after)
  })
})
