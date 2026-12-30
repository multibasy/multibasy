// The official CLI and MCP server against a running panel: sign-in by token, the lists, secrets,
// refusals. Needs no tenant containers. Run by CI; CLI and MCP name the installed programs.
//   PANEL=http://localhost:3000 DATABASE_URL=... CLI=.../supabase MCP=.../mcp-server-supabase node tests/e2e/official-clients.mjs
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

import { PrismaClient } from '@prisma/client'

const { PANEL, CLI, MCP } = process.env
const prisma = new PrismaClient()
const run = promisify(execFile)
const day = 24 * 60 * 60 * 1000

const letters = () => Array.from(randomBytes(20), (b) => String.fromCharCode(97 + (b % 26))).join('')

async function seed() {
  const user = await prisma.user.create({ data: { email: `e2e-${letters()}@example.test`, role: 'owner' } })
  const org = async (name) =>
    prisma.organization.create({
      data: { name, slug: `${name}-${letters()}`, ownerId: user.id, members: { create: { userId: user.id, role: 'owner' } } },
    })
  const project = async (organization, name) => {
    const made = await prisma.project.create({
      data: {
        name,
        slug: `${name}-${letters()}`,
        ownerId: user.id,
        organizationId: organization.id,
        envVars: { create: [{ key: 'ANON_KEY', value: 'anon-e2e' }, { key: 'SERVICE_ROLE_KEY', value: 'service-e2e' }] },
      },
    })
    const ref = letters()
    await prisma.projectRef.create({ data: { ref, projectId: made.id } })
    return ref
  }
  const mine = await org('mine')
  const other = await org('other')
  const ref = await project(mine, 'shown')
  const hidden = await project(other, 'hidden')
  const token = async (access, expiresAt = new Date(Date.now() + day)) => {
    const value = `sbp_${randomBytes(20).toString('hex')}`
    await prisma.accessToken.create({
      data: { name: access, tokenHash: createHash('sha256').update(value).digest('hex'), prefix: value.slice(0, 8), access, userId: user.id, organizationId: mine.id, expiresAt },
    })
    return value
  }
  return { ref, hidden, full: await token('full'), read: await token('read'), expired: await token('full', new Date(Date.now() - day)) }
}

const home = mkdtempSync(path.join(tmpdir(), 'e2e-'))
writeFileSync(path.join(home, 'profile.yaml'), `name: e2e\napi_url: ${PANEL}\ndashboard_url: ${PANEL}\nproject_host: example.test\n`)

async function cli(token, ...args) {
  const env = { ...process.env, HOME: home, SUPABASE_PROFILE: path.join(home, 'profile.yaml'), SUPABASE_ACCESS_TOKEN: token, SUPABASE_NO_KEYRING: '1', SUPABASE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' }
  try {
    const done = await run(CLI, args, { env, cwd: home, timeout: 60_000 })
    return { ok: true, out: done.stdout + done.stderr }
  } catch (error) {
    return { ok: false, out: `${error.stdout}${error.stderr}` }
  }
}

async function mcp(token) {
  const child = spawn(MCP, ['--access-token', token, '--api-url', PANEL], { stdio: ['pipe', 'pipe', 'inherit'] })
  const waiting = new Map()
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line)
    waiting.get(message.id)?.(message)
  })
  let id = 0
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const mine = ++id
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 30_000)
      waiting.set(mine, (message) => (clearTimeout(timer), resolve(message)))
      send({ id: mine, method, params })
    })
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  send({ method: 'notifications/initialized' })
  return {
    call: async (name, args = {}) => {
      const answer = await ask('tools/call', { name, arguments: args })
      return { ok: !answer.error && !answer.result?.isError, out: JSON.stringify(answer.result ?? answer.error) }
    },
    close: () => child.kill(),
  }
}

const step = (name) => console.log(`- ${name}`)
const { ref, hidden, full, read, expired } = await seed()

step('CLI: organizations and projects, of the token’s organization only')
for (const token of [full, read]) {
  const orgs = await cli(token, 'orgs', 'list')
  assert.ok(orgs.ok && orgs.out.includes('mine'), orgs.out)
  assert.ok(!orgs.out.includes('other'), orgs.out)
  const projects = await cli(token, 'projects', 'list')
  assert.ok(projects.ok && projects.out.includes(ref), projects.out)
  assert.ok(!projects.out.includes(hidden), projects.out)
}

step('CLI: keys; a read token is not given the service key')
const fullKeys = await cli(full, 'projects', 'api-keys', '--project-ref', ref, '--reveal')
assert.ok(fullKeys.ok && fullKeys.out.includes('service-e2e'), fullKeys.out)
const readKeys = await cli(read, 'projects', 'api-keys', '--project-ref', ref, '--reveal')
assert.ok(readKeys.ok && readKeys.out.includes('anon-e2e') && !readKeys.out.includes('service-e2e'), readKeys.out)

step('CLI: refusals')
assert.ok(!(await cli(expired, 'projects', 'list')).ok, 'an expired token')
assert.ok(!(await cli(`sbp_${'0'.repeat(40)}`, 'projects', 'list')).ok, 'an unknown token')
assert.ok(!(await cli(full, 'projects', 'api-keys', '--project-ref', hidden)).ok, 'another organization’s project')
assert.ok(!(await cli(read, 'secrets', 'set', 'A=b', '--project-ref', ref, '--yes')).ok, 'a read token setting a secret')

step('MCP: the same lists and refusals')
const server = await mcp(read)
const listed = await server.call('list_projects')
assert.ok(listed.ok && listed.out.includes(ref) && !listed.out.includes(hidden), listed.out)
assert.ok(!(await server.call('get_project', { project_id: hidden })).ok, 'another organization’s project')
assert.ok(!(await server.call('query_logs', { project_id: ref, sql: 'select 1' })).ok, 'logs with a read token')
server.close()

step('every route of the API is in the build, and what is not says so in words')
const answer = (route, init) => fetch(`${PANEL}/v1/projects/${ref}${route}`, { ...init, headers: { Authorization: `Bearer ${full}` } })
for (const route of ['', '/api-keys', '/api-keys/legacy', '/config/storage', '/config/database/pooler', '/secrets', '/functions']) {
  const got = await answer(route)
  assert.equal(got.status, 200, `${route}: ${got.status}`)
}
const logs = await answer('/analytics/endpoints/logs?sql=select+1')
assert.equal(logs.status, 400)
assert.match((await logs.json()).message, /postgres_logs/)
for (const [route, method, status] of [
  ['/types/typescript', 'GET', 501],
  ['/database/query', 'POST', 400],
  ['/database/migrations', 'POST', 400],
  ['/functions/deploy', 'POST', 400],
  ['/functions/none', 'GET', 404],
  ['/functions/none/body', 'GET', 404],
  ['/cli/login-role', 'POST', 400],
  ['/network-bans/retrieve', 'POST', 201],
  ['/advisors/security', 'GET', 404],
]) {
  const got = await answer(route, { method })
  assert.equal(got.status, status, `${method} ${route}: ${got.status}`)
  assert.match(got.headers.get('content-type'), /json/, route)
}
const asked = await mcp(full)
const refused = await asked.call('query_logs', { project_id: ref, sql: 'select 1' })
assert.ok(!refused.ok && refused.out.includes('postgres_logs'), refused.out)
asked.close()

step('the activity log holds no token')
const logged = JSON.stringify(await prisma.auditLog.findMany())
for (const token of [full, read, expired]) assert.ok(!logged.includes(token))

await prisma.$disconnect()
console.log('passed')
