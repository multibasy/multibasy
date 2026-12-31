/**
 * "Full does not mean open": with the anon key, a signed-in user's token and the service_role key,
 * ask for the panel's tables through REST, GraphQL and Realtime, and get nothing. Runs inside the
 * panel container of a running installation:
 *
 *   node --experimental-websocket /app/system/check-closed.mjs
 *
 * A control table in `public` shows that each way in does answer, so that "nothing" means refused.
 * The control table is made and removed again; one row is written to the panel's settings and removed.
 * GraphQL is switched on for the run if it is off, so that the check holds when somebody enables it.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mintKey } from './init.mjs'

const secrets = JSON.parse(fs.readFileSync('/data/system/secrets.json', 'utf8'))
const keys = {
  anon: secrets.ANON_KEY,
  authenticated: mintKey(secrets.JWT_SECRET, 'authenticated'),
  service_role: secrets.SERVICE_ROLE_KEY,
}
const GATEWAY = 'http://system-gateway:8000'
const PANEL_TABLES = ['users', 'organizations', 'projects', 'panel_settings', 'audit_logs', 'api_tokens']
const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `  [${detail}]`}`)
  if (!ok) failed.push(label)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** `meta` is the stack's administrator access; only the panel and Studio can reach it. */
async function sql(query) {
  const res = await fetch('http://meta-private:8080/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || data.error || `meta answered ${res.status}`)
  return data
}

const headers = (key, extra = {}) => ({ apikey: keys[key], authorization: `Bearer ${keys[key]}`, ...extra })

async function rest(key, table, profile) {
  const res = await fetch(`${GATEWAY}/rest/v1/${table}?select=*`, { headers: headers(key, profile ? { 'accept-profile': profile } : {}) })
  return { status: res.status, body: await res.text() }
}

async function graphql(key, query) {
  const res = await fetch(`${GATEWAY}/graphql/v1`, { method: 'POST', headers: headers(key, { 'content-type': 'application/json' }), body: JSON.stringify({ query }) })
  return { status: res.status, body: await res.text() }
}

/** Subscribes to a table's changes, runs `write`, and returns the changes that arrived. */
async function changes(key, schema, table, write) {
  const socket = new WebSocket(`${GATEWAY.replace('http', 'ws')}/realtime/v1/websocket?apikey=${keys[key]}&vsn=1.0.0`)
  const messages = []
  socket.addEventListener('message', (event) => messages.push(JSON.parse(event.data)))
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('the Realtime socket did not open')), { once: true })
  })
  socket.send(JSON.stringify({ topic: `realtime:check-${randomUUID()}`, event: 'phx_join', ref: '1', join_ref: '1', payload: { access_token: keys[key], config: { postgres_changes: [{ event: '*', schema, table }] } } }))
  await sleep(5000)
  const joined = messages.find((m) => m.event === 'phx_reply')?.payload?.status === 'ok'
  await write()
  await sleep(8000)
  socket.close()
  return { joined, rows: messages.filter((m) => m.event === 'postgres_changes') }
}

async function main() {
  const require = createRequire('/app/server.js')
  const { PrismaClient } = require('@prisma/client')
  const prisma = new PrismaClient()
  const marker = `closed-check-${randomUUID()}`

  const [{ had }] = await sql(`select exists(select 1 from pg_extension where extname = 'pg_graphql') as had`)
  if (!had) await sql('create extension pg_graphql')
  await sql(`drop table if exists public.closed_control; create table public.closed_control (id serial primary key, note text);
    grant select on public.closed_control to anon, authenticated, service_role;
    alter publication supabase_realtime add table public.closed_control; notify pgrst, 'reload schema';`)
  await sleep(5000)
  try {
    const rights = await sql(`select r, has_schema_privilege(r, 'multibasy', 'USAGE') as usage from unnest(array['anon','authenticated','service_role','authenticator']) r`)
    check('no API role may use the panel schema', rights.every((row) => row.usage === false), JSON.stringify(rights))

    for (const key of Object.keys(keys)) {
      const control = await rest(key, 'closed_control')
      check(`${key}, REST: the control table answers`, control.status === 200, `${control.status} ${control.body.slice(0, 120)}`)
      const open = []
      for (const table of PANEL_TABLES) {
        for (const profile of [undefined, 'multibasy']) {
          const answer = await rest(key, table, profile)
          if (answer.status === 200) open.push(`${profile ?? 'public'}.${table}`)
        }
      }
      check(`${key}, REST: no panel table answers`, open.length === 0, open.join(', '))

      const types = await graphql(key, '{ __schema { types { name } } }')
      const names = (JSON.parse(types.body).data?.__schema.types ?? []).map((t) => t.name.toLowerCase())
      check(`${key}, GraphQL: the control table is listed`, names.includes('closed_control') || names.includes('closedcontrol'), types.body.slice(0, 160))
      const seen = PANEL_TABLES.filter((table) => names.some((n) => n === table || n === table.replaceAll('_', '')))
      check(`${key}, GraphQL: no panel table is listed`, seen.length === 0, seen.join(', '))
      const query = await graphql(key, '{ usersCollection { edges { node { email } } } }')
      check(`${key}, GraphQL: a query for users returns nothing`, !query.body.includes('"edges"'), query.body.slice(0, 160))

      const shown = await changes(key, 'public', 'closed_control', () => sql(`insert into public.closed_control (note) values ('x')`))
      check(`${key}, Realtime: a change of the control table arrives`, shown.joined && shown.rows.length > 0, `joined ${shown.joined}, ${shown.rows.length} changes`)
      const hidden = await changes(key, 'multibasy', 'panel_settings', () => prisma.panelSettings.create({ data: { key: `${marker}-${key}`, value: 'x' } }))
      check(`${key}, Realtime: a change of a panel table does not`, hidden.rows.length === 0, JSON.stringify(hidden.rows).slice(0, 200))
    }
  } finally {
    await prisma.panelSettings.deleteMany({ where: { key: { startsWith: marker } } })
    await sql('drop table if exists public.closed_control')
    if (!had) await sql('drop extension pg_graphql')
    await prisma.$disconnect()
  }
  console.log(failed.length ? `FAILED: ${failed.length}` : 'closed: nothing of the panel is reachable with any key')
  process.exit(failed.length ? 1 : 0)
}

// The panel's database address is written by the init service; the entrypoint reads it the same way.
for (const line of fs.readFileSync('/secrets/env', 'utf8').split('\n')) {
  const match = line.match(/^([A-Z_]+)='(.*)'$/)
  if (match) process.env[match[1]] = match[2]
}
main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
