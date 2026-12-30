import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { fill, foreignNames, gatewayConfig, keptSecrets, makeSecrets as make, secretsLost, serviceFiles as filesFor } from '../system/init.mjs'

// The script is plain JavaScript; these are the shapes the tests read.
const makeSecrets = make as () => Record<string, string>
const serviceFiles = filesFor as unknown as (templates: unknown, secrets: Record<string, string>, foreign?: string[]) => Record<string, Record<string, string>>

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

  it('start rest like every other service, dropping the host settings first', () => {
    const files = serviceFiles(templates, makeSecrets(), ['NEXTAUTH_SECRET'])
    expect(files.rest['run.sh']).toBe(files.auth['run.sh'])
    expect(files.rest.env).toBe('unset NEXTAUTH_SECRET\n')
    expect(files.gateway).toEqual({ env: 'unset NEXTAUTH_SECRET\n', 'run.sh': files.auth['run.sh'] })
  })

  it('forget what the host adds to every container, and name the database administrator', () => {
    const host = { PATH: '/bin', PORT: '3000', POSTGRES_USER: 'someone', NEXTAUTH_SECRET: 'x', 'BASH_FUNC_x%%': '() { :; }' }
    const names = foreignNames(host)
    expect(names).toEqual(['NEXTAUTH_SECRET', 'POSTGRES_USER'])
    const dir = temp()
    const files = serviceFiles(templates, makeSecrets(), names)
    const read = (service: string) => {
      fs.writeFileSync(path.join(dir, 'env'), files[service].env)
      return execFileSync('sh', ['-c', `. ${dir}/env; echo "$POSTGRES_USER|$NEXTAUTH_SECRET"`], { env: { ...process.env, ...host }, encoding: 'utf8' }).trim()
    }
    expect(read('db')).toBe('supabase_admin|')
    expect(read('functions')).toBe('|')
    // The panel is where these settings belong.
    expect(files.panel.env).not.toContain('unset')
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

  it('refuses new secrets where a database already exists', () => {
    const [store, data] = [temp(), temp()]
    expect(secretsLost(store, data)).toBe(false)
    fs.writeFileSync(path.join(data, 'PG_VERSION'), '17')
    expect(secretsLost(store, data)).toBe(true)
    keptSecrets(path.join(store, 'secrets.json'))
    expect(secretsLost(store, data)).toBe(false)
  })

  it('copies the database aside when its image changes, keeps earlier copies, and says when it could not', () => {
    const [data, config, store] = [temp(), temp(), temp()]
    fs.writeFileSync(path.join(data, 'PG_VERSION'), '17')
    const run = (image: string, env: Record<string, string> = {}) =>
      execFileSync('sh', ['system/copy-before-upgrade.sh', data, config, store, image], { env: { ...process.env, ...env }, stdio: 'pipe' })
    const copies = () => fs.readdirSync(store).filter((name) => name.startsWith('before-'))
    run('postgres:a')
    run('postgres:a')
    expect(copies()).toHaveLength(0)
    run('postgres:b')
    expect(copies()).toHaveLength(1)
    expect(fs.readFileSync(path.join(store, copies()[0], 'image'), 'utf8').trim()).toBe('postgres:a')
    run('postgres:c', { FREE_KB: '0' })
    expect(copies()).toHaveLength(1)
    expect(fs.readFileSync(path.join(store, 'warning.txt'), 'utf8')).toContain('without a copy first')
    expect(fs.readFileSync(path.join(store, 'db-image'), 'utf8').trim()).toBe('postgres:c')
  })

  it('records the image the compose file runs', () => {
    const image = fs.readFileSync('system/db-image', 'utf8').trim()
    expect(fs.readFileSync('docker-compose.yml', 'utf8')).toContain(`\n  master-db:\n    networks: [master]\n    image: ${image}\n`)
  })
})
