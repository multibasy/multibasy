import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { GUARD_SQL } from '@/lib/extension-guard'
import { dropRoutesTo } from '@/lib/gateway'
import { separateServices } from '@/lib/private-network'
import { parseServiceBlocks, splitComposeDocument } from '@/lib/shared-plane'

const CORES = ['core-live', 'core-current']
const template = (core: string, file: string) => readFileSync(`tests/fixtures/${core}/${file}`, 'utf8')

const service = (compose: string, name: string) => parseServiceBlocks(compose).find((block) => block.name === name)?.lines.join('\n') ?? ''
/** The networks of one service; none named means the project's default network. */
function networks(compose: string, name: string): string[] {
  const block = service(compose, name)
  const inline = block.match(/^ {4}networks: \[(.*)\]$/m)
  if (inline) return inline[1].split(',').map((n) => n.trim())
  const map = block.match(/^ {4}networks:\n((?: {6}.*\n?)+)/m)
  return map ? [...map[1].matchAll(/^ {6}([A-Za-z0-9_-]+):/gm)].map((m) => m[1]) : ['default']
}

describe.each(CORES)('services are separated (%s)', (core) => {
  const before = template(core, 'docker-compose.yml')
  const after = separateServices(before)

  it('puts each service on its networks', () => {
    for (const name of ['studio', 'imgproxy']) expect(networks(after, name), name).toEqual(['private'])
    for (const name of ['meta', 'storage', 'api-gw']) expect(networks(after, name), name).toEqual(['default', 'private'])
    for (const name of ['db', 'functions', 'auth', 'rest', 'realtime']) {
      expect(networks(after, name), name).toEqual(['default'])
      expect(service(after, name), name).toBe(service(before, name))
    }
    expect(splitComposeDocument(after).trailer).toMatch(/^networks:\n {2}private: \{\}/m)
  })

  it('has meta listen on its private address, and ask itself there', () => {
    const meta = service(after, 'meta')
    expect(meta).toContain('PG_META_HOST: meta-private')
    expect(meta).toContain('aliases: [meta-private]')
    expect(meta.match(/healthcheck:/g)).toHaveLength(1)
    expect(meta).toContain("fetch('http://meta-private:8080/health')")
    expect(service(after, 'studio')).toContain('STUDIO_PG_META_URL: http://meta-private:8080')
  })

  it('changes nothing the second time', () => {
    expect(separateServices(after)).toBe(after)
  })

  it('refuses a service that has a network mode of its own', () => {
    const host = before.replace(/^ {2}meta:\n/m, '  meta:\n    network_mode: host\n')
    expect(host).not.toBe(before)
    expect(() => separateServices(host)).toThrow(/network mode/)
  })
})

describe.each(CORES)('routes are taken out of the gateway template (%s)', (core) => {
  const before = template(core, 'lds.template.yaml')
  const after = dropRoutesTo(before, 'meta')
  const clusters = (text: string) => [...text.matchAll(/^\s*cluster:\s*['"]?([\w.-]+)/gm)].map((m) => m[1])

  it('leaves no route to meta and every other route as it was', () => {
    expect(clusters(before)).toContain('meta')
    expect(clusters(after)).toEqual(clusters(before).filter((name) => name !== 'meta'))
    // Only whole lines were removed, in one block per route.
    const kept = after.split('\n')
    let at = 0
    for (const line of before.split('\n')) if (line === kept[at]) at += 1
    expect(at).toBe(kept.length)
    expect(after).not.toMatch(/match:\s+prefix: \/pg\//)
  })
})

describe('extensions', () => {
  it('are for the postgres role and the platform logins only', () => {
    expect(GUARD_SQL).toContain("session_user <> 'postgres'")
    expect(GUARD_SQL).toContain("session_user not like 'supabase\\_%'")
    expect(GUARD_SQL).toContain('raise exception')
  })
})
