/**
 * Runs once before the master database stack starts: makes its secrets (only the first time) and
 * writes, into one volume per service, what that service reads when it starts.
 *
 * Secrets reach the services through volumes because a compose `env_file` is read before any
 * container runs, so a file made here could never be one.
 */
import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const hex = (length) => randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length)
const b64 = (value) => Buffer.from(value).toString('base64url')

export function mintKey(secret, role, now = Math.floor(Date.now() / 1000)) {
  const body = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify({ role, iss: 'supabase', iat: now, exp: now + 10 * 365 * 86400 }))}`
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

export function makeSecrets() {
  const jwt = hex(64)
  return {
    POSTGRES_PASSWORD: hex(32),
    MULTIBASY_DB_PASSWORD: hex(32),
    JWT_SECRET: jwt,
    ANON_KEY: mintKey(jwt, 'anon'),
    SERVICE_ROLE_KEY: mintKey(jwt, 'service_role'),
    SECRET_KEY_BASE: hex(64),
    PG_META_CRYPTO_KEY: hex(48),
    REALTIME_DB_ENC_KEY: hex(16),
    S3_PROTOCOL_ACCESS_KEY_ID: hex(32),
    S3_PROTOCOL_ACCESS_KEY_SECRET: hex(64),
    DASHBOARD_PASSWORD: hex(24),
  }
}

/** The stored secrets, plus any this version needs that an older one did not make. */
export function keptSecrets(file) {
  let stored = {}
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    // A file that exists and cannot be read must stop the start: new secrets would lock us out.
    if (error.code !== 'ENOENT') throw error
  }
  const made = makeSecrets()
  // Keys are signed with the stored JWT secret, never with a new one.
  if (stored.JWT_SECRET) {
    made.ANON_KEY = mintKey(stored.JWT_SECRET, 'anon')
    made.SERVICE_ROLE_KEY = mintKey(stored.JWT_SECRET, 'service_role')
  }
  const all = { ...made, ...stored }
  if (JSON.stringify(all) !== JSON.stringify(stored)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${file}.new`, JSON.stringify(all), { mode: 0o600 })
    fs.renameSync(`${file}.new`, file)
  }
  return all
}

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`

export function fill(text, secrets) {
  return text.replace(/@@([A-Z0-9_]+)@@/g, (_, name) => {
    if (!(name in secrets)) throw new Error(`No secret named ${name}`)
    return secrets[name]
  })
}

// What this container has by itself: from its image, Docker and the compose file.
const OWN_NAMES = new Set(['PATH', 'HOME', 'HOSTNAME', 'PWD', 'SHLVL', 'NODE_VERSION', 'YARN_VERSION', 'NODE_ENV', 'NEXT_TELEMETRY_DISABLED', 'PORT', 'SYSTEM_DIR', 'SECRETS_DIR', 'MASTER_DATA_DIR'])

/**
 * The names a host such as Coolify adds to every container of the app, this one included: the
 * panel's own settings. One of them (POSTGRES_USER) once made the image create its database with
 * the wrong administrator, and the others are secrets no other service should hold.
 */
export function foreignNames(env) {
  return Object.keys(env).filter((name) => !OWN_NAMES.has(name) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)).sort()
}

/** What each service gets: its own variables, filled in, and only its own. */
export function serviceFiles(templates, secrets, foreign = []) {
  const forget = foreign.length ? `unset ${foreign.join(' ')}\n` : ''
  const envFile = (values) => forget + Object.entries(values).map(([key, value]) => `${key}=${quote(fill(value, secrets))}\n`).join('')
  const run = '#!/bin/sh\nset -a\n. /secrets/env\nset +a\nexec "$@"\n'
  const files = {}
  for (const [service, values] of Object.entries(templates)) files[service] = { env: envFile(values), 'run.sh': run }
  files.db.env += `MULTIBASY_DB_PASSWORD=${quote(secrets.MULTIBASY_DB_PASSWORD)}\n`
  // PostgREST reads these two from files (compose names them); its env only drops the host's settings.
  files.rest = { env: forget, 'run.sh': run, 'db-uri': fill(templates.rest.PGRST_DB_URI, secrets), 'jwt-secret': secrets.JWT_SECRET }
  // The gateway reads nothing from its env; it only drops the host's settings.
  files.gateway = { env: forget, 'run.sh': run }
  files.panel = {
    env: `DATABASE_URL=${quote(`postgresql://multibasy:${secrets.MULTIBASY_DB_PASSWORD}@master-db:5432/postgres?schema=multibasy`)}\nMASTER_STUDIO_URL='http://studio:3000'\n`,
  }
  return files
}

/**
 * The stack's one way in. It has no public address, and no route to `meta`, which asks for no key:
 * Studio reaches it directly. The services behind the other routes check the token themselves.
 */
export function gatewayConfig() {
  const ROUTES = [
    { prefix: '/graphql/v1', cluster: 'rest', rewrite: '/rpc/graphql', headers: { 'Content-Profile': 'graphql_public' } },
    { prefix: '/rest/v1/', cluster: 'rest', rewrite: '/' },
    { prefix: '/auth/v1/', cluster: 'auth', rewrite: '/' },
    { prefix: '/storage/v1/', cluster: 'storage', rewrite: '/' },
    // Realtime finds its tenant by the first label of the host it is asked for.
    { prefix: '/realtime/v1/', cluster: 'realtime', rewrite: '/socket/', host: 'realtime-dev' },
  ]
  const PORTS = { rest: 3000, auth: 9999, storage: 5000, realtime: 4000 }
  const route = ({ prefix, cluster, rewrite, headers, host }) => ({
    match: { prefix },
    route: { cluster, prefix_rewrite: rewrite, ...(host ? { host_rewrite_literal: host } : {}) },
    ...(headers ? { request_headers_to_add: Object.entries(headers).map(([key, value]) => ({ header: { key, value } })) } : {}),
  })
  const address = (host, port) => ({ socket_address: { address: host, port_value: port } })
  return JSON.stringify({
    static_resources: {
      listeners: [{ address: address('0.0.0.0', 8000), filter_chains: [{ filters: [{ name: 'envoy.filters.network.http_connection_manager', typed_config: {
        '@type': 'type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager',
        stat_prefix: 'master',
        upgrade_configs: [{ upgrade_type: 'websocket' }],
        http_filters: [{ name: 'envoy.filters.http.router', typed_config: { '@type': 'type.googleapis.com/envoy.extensions.filters.http.router.v3.Router' } }],
        route_config: { virtual_hosts: [{ name: 'master', domains: ['*'], routes: ROUTES.map(route) }] },
      } }] }] }],
      clusters: Object.entries(PORTS).map(([name, port]) => ({ name, type: 'STRICT_DNS', connect_timeout: '5s', load_assignment: { cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address: address(name, port) } }] }] } })),
    },
  })
}

/**
 * A database without its secrets must stop the start: new ones would not open it, and would take the
 * place of the ones that do.
 */
export function secretsLost(store, data) {
  return fs.existsSync(path.join(data, 'PG_VERSION')) && !fs.existsSync(path.join(store, 'secrets.json'))
}

function write(file, content) {
  fs.rmSync(file, { force: true })
  // Readable inside the one container that mounts the volume, whatever user it runs as.
  fs.writeFileSync(file, content, { mode: file.endsWith('.sh') ? 0o555 : 0o444 })
}

function main() {
  const store = process.env.SYSTEM_DIR || '/data/system'
  const out = process.env.SECRETS_DIR || '/out'
  if (secretsLost(store, process.env.MASTER_DATA_DIR || '/master-db')) {
    console.error(
      `The master database is here, but ${path.join(store, 'secrets.json')} is missing. New secrets would not open it. ` +
        'Put your copy of that file back, or run scripts/restore-master-db.sh, which puts back the secrets of the database it restores. Nothing was changed.'
    )
    process.exit(1)
  }
  const secrets = keptSecrets(path.join(store, 'secrets.json'))
  const templates = JSON.parse(fs.readFileSync(path.join(HERE, 'env.json'), 'utf8'))
  for (const [service, files] of Object.entries(serviceFiles(templates, secrets, foreignNames(process.env)))) {
    const dir = path.join(out, service)
    fs.mkdirSync(dir, { recursive: true })
    for (const [name, content] of Object.entries(files)) write(path.join(dir, name), content)
  }
  // The database's init files and the two scripts that are not one command line.
  fs.mkdirSync(path.join(out, 'db', 'sql'), { recursive: true })
  for (const name of fs.readdirSync(path.join(HERE, 'sql'))) write(path.join(out, 'db', 'sql', name), fs.readFileSync(path.join(HERE, 'sql', name), 'utf8'))
  for (const name of ['db.sh', 'db-health.sh', 'db-image', 'copy-before-upgrade.sh']) write(path.join(out, 'db', name), fs.readFileSync(path.join(HERE, name), 'utf8'))
  fs.mkdirSync(path.join(out, 'gateway'), { recursive: true })
  write(path.join(out, 'gateway', 'envoy.json'), gatewayConfig())
  write(path.join(out, 'realtime', 'entrypoint.sh'), fs.readFileSync(path.join(HERE, 'realtime-entrypoint.sh'), 'utf8'))
  console.log('master database: configuration written')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
