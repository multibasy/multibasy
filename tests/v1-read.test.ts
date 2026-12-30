import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))
vi.mock('@/lib/api-auth', () => ({}))

import { isPersonalToken } from '@/lib/access-tokens'
import { apiKeys, storageConfig, typescriptTypes } from '@/lib/v1-project'

const env = { ANON_KEY: 'anon-jwt', SERVICE_ROLE_KEY: 'service-jwt', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_abc', SUPABASE_SECRET_KEY: 'sb_secret_0123456789abcdef' }
const values = (keys: Array<{ api_key: string | null }>) => keys.map((k) => k.api_key)

describe('the keys a token is shown', () => {
  it('a read token gets only the two that row level security holds for', () => {
    expect(values(apiKeys(env, { secrets: false }, true))).toEqual(['anon-jwt', 'sb_publishable_abc'])
  })

  it('a token that may read secrets gets all, the secret key in full only when it asks', () => {
    expect(values(apiKeys(env, { secrets: true }, true))).toEqual(['anon-jwt', 'service-jwt', 'sb_publishable_abc', 'sb_secret_0123456789abcdef'])
    const masked = JSON.stringify(apiKeys(env, { secrets: true }, false))
    expect(masked).not.toContain('sb_secret_0123456789abcdef')
    expect(masked).toContain('sb_secret_01····')
  })
})

describe('other read answers', () => {
  it('reports the storage limit of the project', () => {
    expect(storageConfig({}).fileSizeLimit).toBe(52428800)
    expect(storageConfig({ FILE_SIZE_LIMIT: '1048576' }).fileSizeLimit).toBe(1048576)
  })

  it('takes only schema names for the types, before anything is run', async () => {
    for (const bad of ['public;drop', "a'b", '-e X=1', 'x'.repeat(64)]) {
      await expect(typescriptTypes('p', {}, bad, new AbortController().signal)).rejects.toMatchObject({ status: 400 })
    }
  })

  it('knows a personal token from a platform one', () => {
    const ask = (authorization: string) => isPersonalToken(new Request('https://p.example.test', { headers: { authorization } }))
    expect(ask('Bearer sbp_0123')).toBe(true)
    expect(ask('Bearer smbt_0123')).toBe(false)
  })
})
