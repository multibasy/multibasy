import * as fs from 'node:fs'
import { describe, expect, it } from 'vitest'

import { publishedSecrets } from '@/lib/published-secrets'

const url = (password: string) => `postgresql://panel:${password}@db:5432/panel`

describe('published secrets', () => {
  it('names each setting that holds one, and accepts generated values', () => {
    expect(publishedSecrets({ AUTH_SECRET: 'smt-change-me-please', DATABASE_URL: url('supabase_multitenant') })).toEqual([
      'AUTH_SECRET',
      'DATABASE_URL (password)',
    ])
    expect(publishedSecrets({ NEXTAUTH_SECRET: 'Zq3v9aX0pLr8', DATABASE_URL: url('f4c1d0aa91') })).toEqual([])
  })

  it('knows every value .env.example and the development compose file print', () => {
    const example = fs.readFileSync('.env.example', 'utf8')
    for (const [, name, value] of example.matchAll(/^(AUTH_SECRET|NEXTAUTH_SECRET|DATABASE_URL)="([^"]+)"/gm)) {
      expect(publishedSecrets({ [name]: value }), name).not.toEqual([])
    }
    const password = fs.readFileSync('docker-compose.dev.yml', 'utf8').match(/POSTGRES_PASSWORD:\s*(\S+)/)![1]
    expect(publishedSecrets({ DATABASE_URL: url(password) })).not.toEqual([])
  })

  it('leaves no fallback secret in the compose files', () => {
    for (const file of ['docker-compose.yml', 'deploy/coolify/supabase-multitenant.yml']) {
      expect(fs.readFileSync(file, 'utf8'), file).not.toMatch(/(PASSWORD|SECRET)_[A-Z]+:-/)
    }
  })
})
