#!/usr/bin/env python3
"""Makes one Supabase project on a freshly started stack and checks how its services are separated.

    docker compose up -d --build && sudo python3 system/check-separated.py

Only for a throwaway machine: it registers the first account and creates a project. It needs
Docker and the panel of the compose project in the current directory.

With `--project <slug>` it only checks a project that is already up, and creates nothing.
"""
import json
import secrets
import subprocess
import sys
import time

failed = []
EXTENSIONS = ('http', 'pg_net', 'pgcrypto', 'wrappers', 'pg_cron', 'dblink')


def check(label, ok, detail=''):
    print(f"{'ok  ' if ok else 'FAIL'} {label}" + (f'  [{detail}]' if detail and not ok else ''), flush=True)
    if not ok:
        failed.append(label)


def run(*command, stdin=None, timeout=900):
    return subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=timeout)


def out(*command, stdin=None):
    done = run(*command, stdin=stdin)
    if done.returncode:
        sys.exit(f"{' '.join(command[:4])}: {done.stderr[-600:]}")
    return done.stdout.strip()


PANEL = out('docker', 'compose', 'ps', '-q', 'panel')
IMAGE = out('docker', 'inspect', '-f', '{{.Image}}', PANEL)

CALL = r'''
const B = 'http://localhost:3000'; let input = ''
process.stdin.on('data', (c) => (input += c)).on('end', async () => {
  const q = JSON.parse(input), jar = {}
  const go = async (path, o = {}) => {
    const r = await fetch(B + path, { ...o, redirect: 'manual', headers: { origin: B, cookie: Object.entries(jar).map((e) => e.join('=')).join('; '), ...o.headers } })
    for (const c of r.headers.getSetCookie()) { const [k, ...v] = c.split(';')[0].split('='); jar[k] = v.join('=') }
    return r
  }
  if (q.as) {
    const { csrfToken } = await (await go('/api/auth/csrf')).json()
    await go('/api/auth/callback/credentials', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrfToken, ...q.as }) })
  }
  const r = await go(q.path, { method: q.method, headers: { 'content-type': 'application/json' }, body: q.body ? JSON.stringify(q.body) : undefined })
  const text = await r.text(); let body; try { body = JSON.parse(text) } catch { body = text.slice(0, 300) }
  console.log(JSON.stringify({ status: r.status, body, cookie: Object.entries(jar).map((e) => e.join('=')).join('; ') }))
})
'''



account = {'email': 'owner@separation.test', 'password': secrets.token_urlsafe(18)}


def panel(path, body=None, signed_in=True):
    done = run('docker', 'exec', '-i', PANEL, 'node', '-e', CALL,
               stdin=json.dumps({'as': account if signed_in else None, 'path': path, 'body': body, 'method': 'POST' if body is not None else 'GET'}))
    try:
        return json.loads(done.stdout)
    except ValueError:
        sys.exit(f'{path}: {(done.stdout + done.stderr)[-600:]}')


def must(label, answer):
    check(label, answer['status'] in (200, 201), f"{answer['status']} {str(answer['body'])[:600]}")
    if failed:
        sys.exit(1)
    return answer['body']


NEEDED = ['db', 'meta', 'studio', 'storage', 'imgproxy']


def project():
    """The new project's slug once its services are up; the deploy runs after the request returns."""
    up = dict(line.split('|', 1) for line in out('docker', 'ps', '--format', '{{.Names}}|{{.Status}}').split('\n') if '|' in line)
    slug = next((n[:-3] for n in up if n.startswith('separated') and n.endswith('-db')), None)
    ready = slug and all(f'{slug}-{s}' in up and 'starting' not in up[f'{slug}-{s}'] and 'unhealthy' not in up[f'{slug}-{s}'] for s in NEEDED)
    return slug if ready else None


def up():
    for _ in range(240):
        slug = project()
        if slug:
            return slug
        time.sleep(5)
    sys.exit('SEPARATION FAILED: the project did not come up\n' + out('docker', 'ps', '-a', '--format', '{{.Names}} {{.Status}}'))


def new_project():
    for _ in range(120):
        if run('docker', 'inspect', '-f', '{{.State.Health.Status}}', PANEL).stdout.strip() == 'healthy':
            break
        time.sleep(5)
    must('the first account registers', panel('/api/auth/register', {**account, 'name': 'Owner'}, signed_in=False))
    must('an organization', panel('/api/organizations', {'name': 'Separation'}))
    org = panel('/api/organizations')['body']
    org = (org.get('organizations', org) if isinstance(org, dict) else org)[0]['id']
    must('the core files', panel('/api/projects/initialize', {}))
    made = must('a project', panel('/api/projects', {'name': 'separated', 'organizationId': org, 'engine': 'supabase', 'deploy': True}))

    slug = up()
    # The database runs the owner's code; Edge Functions do too.
    services = f"/api/projects/{made['project']['id']}/services"
    enabled = must('what is switched on', panel(services))['enabled']
    must('functions are switched on', panel(services, {'groups': sorted(set(enabled) | {'dashboard', 'storage', 'functions'})}))
    NEEDED.append('edge-functions')
    return up()


slug = sys.argv[2] if sys.argv[1:2] == ['--project'] else new_project()


def name(service):
    return f'{slug}-{service}'


def addresses(service):
    return out('docker', 'inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', name(service)).split()


# The last thing a deploy does to the database.
for _ in range(60):
    if run('docker', 'exec', name('db'), 'grep', '-q', 'extension guard: begin', '/etc/postgresql-custom/extension-custom-scripts/before-create.sql').returncode == 0:
        break
    time.sleep(5)

PROBE = r"""
const net = require('node:net')
Promise.all(JSON.parse(process.argv[1]).map(([host, port]) => new Promise((done) => {
  const socket = net.connect({ host, port, timeout: 3000 })
  const end = (open) => { socket.destroy(); done(open ? host + ':' + port : null) }
  socket.on('connect', () => end(true)).on('error', () => end(false)).on('timeout', () => end(false))
}))).then((all) => console.log(JSON.stringify(all.filter(Boolean))))
"""


def reachable(service, targets):
    return json.loads(out('docker', 'run', '--rm', '--network', f'container:{name(service)}', '--entrypoint', 'node', IMAGE, '-e', PROBE, json.dumps(targets)))


PORTS = {'meta': (8080, 8081), 'studio': (3000,), 'imgproxy': (5001,)}
targets = [[host, port] for service, ports in PORTS.items() for port in ports
           for host in [service, name(service), *addresses(service)]] + [['meta-private', 8080]]
for service in ('db', 'edge-functions'):
    open_to = reachable(service, targets)
    check(f'{service}: meta, studio and imgproxy do not answer', not open_to, ' '.join(open_to))
check('studio reaches meta', bool(reachable('studio', [['meta-private', 8080]])))
check('storage reaches imgproxy', bool(reachable('storage', [['imgproxy', 5001]])))

PASSWORD = secrets.token_hex(16)


DATABASE = out('docker', 'exec', name('db'), 'printenv', 'POSTGRES_DB')


def sql(query, role='postgres', password=None):
    login = ['-e', f'PGPASSWORD={password}'] if password else []
    host = ['-h', '127.0.0.1'] if password else []
    return run('docker', 'exec', '-i', *login, name('db'), 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', *host, '-U', role, '-d', DATABASE, stdin=query)


sql('drop role if exists plain_probe')
made = sql(f"create role plain_probe login password '{PASSWORD}' nosuperuser nocreatedb nocreaterole")
check('a plain role for the check', made.returncode == 0, made.stderr[-200:])
for extension in EXTENSIONS:
    sql(f'drop extension if exists "{extension}" cascade')
    refused = sql(f'create extension "{extension}" cascade', 'plain_probe', PASSWORD)
    check(f'a plain role may not create {extension}', 'only the postgres role' in refused.stderr, refused.stderr[-200:])
    allowed = sql(f'create extension "{extension}" cascade')
    check(f'postgres may create {extension}', allowed.returncode == 0, allowed.stderr[-200:])

STUDIO = r"""
fetch('http://localhost:3000/api/platform/pg-meta/default/query', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ query: 'create extension if not exists pg_trgm; select current_user as who' }) })
  .then(async (r) => console.log(r.status, await r.text()))
"""
answer = out('docker', 'exec', name('studio'), 'node', '-e', STUDIO)
check("Studio's SQL editor runs, creating an extension included", answer.startswith('200') and '"who":"postgres"' in answer, answer[:300])

PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=='
IMAGES = r"""
const base = 'http://localhost:5000', key = process.env.SERVICE_KEY
const auth = { authorization: 'Bearer ' + key, apikey: key }
;(async () => {
  await fetch(base + '/bucket', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'probe', name: 'probe' }) })
  const put = await fetch(base + '/object/probe/pixel.png', { method: 'POST', headers: { ...auth, 'content-type': 'image/png', 'x-upsert': 'true' }, body: Buffer.from(process.argv[1], 'base64') })
  const got = await fetch(base + '/render/image/authenticated/probe/pixel.png?width=1&height=1', { headers: auth })
  console.log(put.status, got.status, got.headers.get('content-type'))
})()
"""
answer = out('docker', 'exec', name('storage'), 'node', '-e', IMAGES, PIXEL)
check('image transformation works', answer.startswith('200 200 image/'), answer[:300])

print('\nSEPARATION ' + (f'FAILED: {len(failed)}' if failed else 'PASSED'))
sys.exit(1 if failed else 0)
