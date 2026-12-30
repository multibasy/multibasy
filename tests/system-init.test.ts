import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { fill, gatewayConfig, keptSecrets, makeSecrets as make, serviceFiles as filesFor, unmigratedDatabase } from '../system/init.mjs'

// The script is plain JavaScript; these are the shapes the tests read.
const makeSecrets = make as () => Record<string, string>
const serviceFiles = filesFor as unknown as (templates: unknown, secrets: Record<string, string>) => Record<string, Record<string, string>>

const templates = JSON.parse(fs.readFileSync('system/env.json', 'utf8'))
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'system-init-'))

describe('the master database secrets', () => {
  it('are new each time, with keys signed by their own JWT secret', () => {
    const [a, b] = [makeSecrets(), makeSecrets()]
    for (const name of Object.keys(a)) expect(a[name]).not.toBe(b[name])
    for (const key of [a.ANON_KEY, a.SERVICE_ROLE_KEY]) {
      const [head, body, signature] = key.split('.')
      expect(createHmac('sha256', a.JWT_SECRET).update(`${head}.${body}`).digest('base64url')).toBe(signature)
    }
  })

  it('are never a value from the published Supabase example', () => {
    const published = [/^your-super-secret/, /^this_password_is_insecure/, /supabase-demo/, /^UpNVntn3cDxHJpq99YMc1T1AQgQpc8kfYTuRgBiYa15BLrx8etQoXz3gZv1/, /^your-encryption-key/, /^supabaserealtime$/]
    for (const value of Object.values(makeSecrets()) as string[]) {
      for (const pattern of published) expect(value).not.toMatch(pattern)
      expect(value.length).toBeGreaterThanOrEqual(16)
    }
  })

  it('are made once, kept after that, and stored for the owner only', () => {
    const file = path.join(temp(), 'secrets.json')
    const first = keptSecrets(file)
    expect(keptSecrets(file)).toEqual(first)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it('are never replaced when the store cannot be read', () => {
    const file = path.join(temp(), 'secrets.json')
    fs.writeFileSync(file, 'half a fi')
    expect(() => keptSecrets(file)).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('half a fi')
  })

  it('give each service its own variables and nothing left unfilled', () => {
    const secrets = makeSecrets()
    const files = serviceFiles(templates, secrets)
    expect(JSON.stringify(files)).not.toContain('@@')
    expect(files.imgproxy.env).not.toContain(secrets.POSTGRES_PASSWORD)
    expect(files.panel.env).toContain('?schema=multibasy')
    expect(files.panel.env).not.toContain(secrets.POSTGRES_PASSWORD)
    for (const service of ['auth', 'rest', 'storage', 'realtime']) expect(JSON.stringify(files[service])).not.toContain(secrets.MULTIBASY_DB_PASSWORD)
    expect(() => fill('@@NOT_THERE@@', secrets)).toThrow('NOT_THERE')
  })

  it('keeps sign-up off in the stack and exposes no panel schema', () => {
    expect(templates.auth.GOTRUE_DISABLE_SIGNUP).toBe('true')
    expect(templates.rest.PGRST_DB_SCHEMAS).not.toContain('multibasy')
  })

  it('gives the gateway no way to the service that asks for no key', () => {
    const config = gatewayConfig()
    expect(config).not.toContain('meta')
    expect(config).not.toContain('studio')
    expect(config).toContain('/graphql/v1')
  })

  it('refuses to start beside an old panel database that was not migrated', () => {
    const [old, marker] = [temp(), path.join(temp(), 'migrated')]
    expect(unmigratedDatabase(old, marker)).toBe(false)
    fs.writeFileSync(path.join(old, 'PG_VERSION'), '16')
    expect(unmigratedDatabase(old, marker)).toBe(true)
    fs.writeFileSync(marker, '')
    expect(unmigratedDatabase(old, marker)).toBe(false)
  })
})
