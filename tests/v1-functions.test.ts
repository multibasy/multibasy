import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const home = vi.hoisted(() => ({ dir: '' }))

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/api-auth', () => ({}))
vi.mock('@/lib/project', () => ({}))
vi.mock('@/lib/paths', async (original) => ({ ...(await original<typeof import('@/lib/paths')>()), getProjectsBasePath: () => home.dir }))

import { deployFiles, functionFiles, listFunctions, uploadTarget } from '@/lib/edge-functions'
import { assertVerifyJwt, functionShape, setSecrets, unsetSecrets } from '@/lib/v1-functions'
import type { TokenActor } from '@/lib/access-tokens'

const file = (filename: string, text = 'x') => ({ filename, content: Buffer.from(text) })
const at = (...parts: string[]) => path.join(home.dir, 'p', 'docker', 'volumes', 'functions', ...parts)

beforeAll(async () => {
  home.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-'))
})
afterAll(() => fs.rm(home.dir, { recursive: true, force: true }))

describe('a function sent by the CLI or the MCP server', () => {
  it('goes into its folder, shared files beside it, and a second deploy replaces it whole', async () => {
    const first = await deployFiles('p', 'hello', [file('supabase/functions/hello/index.ts', 'one'), file('supabase/functions/hello/old.ts'), file('supabase/functions/_shared/x.ts', 'shared')])
    expect(first.replaced).toBe(false)
    const second = await deployFiles('p', 'hello', [file('index.ts', 'two'), file('lib/a.ts')])
    expect(second.replaced).toBe(true)
    expect(await fs.readFile(at('hello', 'index.ts'), 'utf8')).toBe('two')
    await expect(fs.access(at('hello', 'old.ts'))).rejects.toThrow()
    expect(await fs.readFile(at('_shared', 'x.ts'), 'utf8')).toBe('shared')
    expect((await listFunctions('p')).map((f) => f.name)).toEqual(['hello'])
    expect((await fs.readdir(at())).sort()).toEqual(['_shared', 'hello'])
  })

  it('gives a function’s own files back', async () => {
    expect((await functionFiles('p', 'hello')).map((f) => f.filename)).toEqual(['index.ts', 'lib/a.ts'])
    await expect(functionFiles('p', 'none')).rejects.toMatchObject({ status: 404 })
  })

  it.each([
    '../main/index.ts',
    'supabase/functions/main/index.ts',
    'supabase/functions/other/index.ts',
    'supabase/functions/_shared/../main/index.ts',
    '/etc/passwd',
    'a\\b.ts',
    '.env',
    'x/.hidden',
  ])('refuses the path %s', (filename) => {
    expect(() => uploadTarget('hello', filename)).toThrow()
  })

  it('refuses a function without index.ts, and the runtime\'s own name', async () => {
    await expect(deployFiles('p', 'x', [file('other.ts')])).rejects.toThrow(/index\.ts/)
    await expect(deployFiles('p', 'main', [file('index.ts')])).rejects.toThrow()
  })

  it('is refused when it asks for a token check the project does not make, and the other way round', () => {
    expect(() => assertVerifyJwt(true, {})).toThrow(/--no-verify-jwt/)
    expect(() => assertVerifyJwt(false, { FUNCTIONS_VERIFY_JWT: 'true' })).toThrow()
    expect(() => assertVerifyJwt(undefined, {})).not.toThrow()
    expect(() => assertVerifyJwt(true, { FUNCTIONS_VERIFY_JWT: 'true' })).not.toThrow()
    expect(functionShape({ name: 'f', updatedAt: '2026-01-01T00:00:00Z', sizeBytes: 1 }, {}).verify_jwt).toBe(false)
  })

  it('takes only well-formed secrets, before anything is written', () => {
    const actor = {} as TokenActor
    expect(() => setSecrets(actor, 'r', { A: 'b' })).toThrow(/list/)
    expect(() => setSecrets(actor, 'r', [{ name: 'SUPABASE_X', value: '1' }])).toThrow(/reserved/)
    expect(() => setSecrets(actor, 'r', [{ name: 'A', value: 'one\ntwo' }])).toThrow(/line breaks/)
    expect(() => unsetSecrets(actor, 'r', 'A')).toThrow(/names/)
  })
})
