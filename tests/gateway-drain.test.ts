/**
 * What a change to the shared gateway does to connections that are open, in the Envoy image
 * install.sh ships: only a listener that changed is drained. Needs Docker, like gateway-envoy.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { buildSharedGateway, type TenantGatewayInput } from '@/lib/gateway'

const run = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const name = `mbgw-${randomBytes(4).toString('hex')}`

describe.skipIf(!process.env.ENVOY_TEST)('which open connections a gateway change closes', () => {
  let dir = ''
  let admin = 0
  const ports: Record<string, number> = {}
  const template = () => readFileSync(process.env.LDS_TEMPLATE!, 'utf8')
  const of = (slug: string, port: number, extra: Partial<TenantGatewayInput> = {}): TenantGatewayInput => ({
    slug, host: `${slug}.example.test`, port,
    secrets: { anonKey: `anon-${slug}-key-0123456789`, serviceRoleKey: `service-${slug}-key-0123456789`, publicUrl: `https://${slug}.example.test` },
    ...extra,
  })
  const write = (tenants: TenantGatewayInput[]) => {
    const built = buildSharedGateway(tenants, template())
    for (const [f, text] of [['cds.yaml', built.cds], ['lds.yaml', built.lds]] as const) {
      writeFileSync(path.join(dir, f + '.tmp'), text, { mode: 0o644 })
      chmodSync(path.join(dir, f + '.tmp'), 0o644)
      renameSync(path.join(dir, f + '.tmp'), path.join(dir, f))
    }
  }
  /** A connection that stays open, sending an unfinished request, and says when it is closed. */
  const hold = (port: number) => {
    const state = { closed: false }
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /rest/v1/ HTTP/1.1\r\nhost: x\r\n'))
    socket.on('data', () => undefined)
    socket.on('error', () => undefined)
    socket.on('close', () => (state.closed = true))
    return { state, socket }
  }
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms))

  beforeAll(async () => {
    const image = readFileSync('install.sh', 'utf8').match(/^ENVOY_IMAGE=(\S+)$/m)![1]
    dir = mkdtempSync(path.join(tmpdir(), 'drain-'))
    chmodSync(dir, 0o755)
    process.env.SHARED_GATEWAY_BASIC_AUTH = Buffer.from('test:test').toString('base64')
    write([of('a', 8100), of('b', 8101)])
    writeFileSync(path.join(dir, 'envoy.yaml'), `admin: { address: { socket_address: { address: 0.0.0.0, port_value: 9901 } } }
dynamic_resources:
  cds_config: { path_config_source: { path: /etc/envoy/dyn/cds.yaml }, resource_api_version: V3 }
  lds_config: { path_config_source: { path: /etc/envoy/dyn/lds.yaml }, resource_api_version: V3 }
node: { cluster: test, id: test }
`, { mode: 0o644 })
    chmodSync(path.join(dir, 'envoy.yaml'), 0o644)
    run('docker', ['run', '-d', '--name', `${name}-drain`, '-p', '127.0.0.1::8100', '-p', '127.0.0.1::8101', '-p', '127.0.0.1::9901',
      '-v', `${dir}:/etc/envoy/dyn`, '-v', `${dir}/envoy.yaml:/etc/envoy/envoy.yaml:ro`, image, '--config-path', '/etc/envoy/envoy.yaml', '--log-level', 'warn', '--drain-time-s', '8', '--drain-strategy', 'immediate'])
    const port = (p: number) => Number(run('docker', ['port', `${name}-drain`, `${p}/tcp`]).split(':').pop())
    ports.a = port(8100)
    ports.b = port(8101)
    admin = port(9901)
    for (let i = 0; i < 40; i++) { if (await fetch(`http://127.0.0.1:${admin}/ready`).then((r) => r.ok, () => false)) break; await later(500) }
    await later(1000)
  }, 120_000)
  afterAll(() => {
    try {
      run('docker', ['rm', '-f', `${name}-drain`])
    } catch {}
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('a new project leaves the others\' connections alone; a changed one closes only its own', async () => {
    const a = hold(ports.a)
    const b = hold(ports.b)
    await later(1000)
    expect([a.state.closed, b.state.closed]).toEqual([false, false])
    write([of('a', 8100), of('b', 8101), of('c', 8102)])
    await later(13_000)
    expect([a.state.closed, b.state.closed]).toEqual([false, false])
    write([of('a', 8100, { customDomains: ['more.example.test'] }), of('b', 8101), of('c', 8102)])
    await later(13_000)
    expect([a.state.closed, b.state.closed]).toEqual([true, false])
    a.socket.destroy()
    b.socket.destroy()
  }, 60_000)
})
