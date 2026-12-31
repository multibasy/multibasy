#!/usr/bin/env python3
"""Acceptance of an installation that runs the master database, after an update.

Run on the machine that runs the containers, with Docker rights:

    python3 system/accept.py                      # right after the move
    python3 system/accept.py --wait-vault 900     # ... and wait for the vault copy the move makes

It changes nothing in the installation and prints names and counts only, never values. To look
inside containers it starts short-lived ones that share their process list.

With cookie files (one `name=value; name=value` line, kept by whoever signed in before the update) it
also checks that a session made before is still valid, and who may open the master Studio. Without
them those lines say SKIP: on a live server a person checks them.

    --session-cookie FILE   an account that was signed in before the update
    --admin-cookie FILE     the panel owner
    --member-cookie FILE    an account that is not a platform administrator
    --connect ADDRESS       reach project addresses at this address instead of through DNS (test VMs)
    --later                 the panel has been in use since the move: the two databases may differ
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))

args = argparse.ArgumentParser(description='Read-only acceptance of the master database stack')
args.add_argument('--wait-vault', type=int, default=0)
args.add_argument('--wait-healthy', type=int, default=300)
args.add_argument('--session-cookie')
args.add_argument('--admin-cookie')
args.add_argument('--member-cookie')
args.add_argument('--connect')
args.add_argument('--later', action='store_true')
args = args.parse_args()

failed = []


def check(label, ok, detail=''):
    print(f"{'ok  ' if ok else 'FAIL'} {label}" + (f'  [{detail}]' if detail else ''))
    if not ok:
        failed.append(label)


def skip(label, why):
    print(f'SKIP {label}  [{why}]')


def docker(*parts, stdin=None, timeout=180):
    return subprocess.run(['docker', *parts], input=stdin, capture_output=True, text=True, timeout=timeout)


def out(*parts, **kw):
    done = docker(*parts, **kw)
    if done.returncode:
        raise RuntimeError(f"docker {parts[0]} failed: {done.stderr.strip()[-200:]}")
    return done.stdout


# --- which containers -----------------------------------------------------------------------------
def inspect(ids):
    return json.loads(out('inspect', *ids)) if ids else []


masters = [c for c in inspect(out('ps', '-aq', '--filter', 'label=com.docker.compose.service=master-db').split())
           if any('master' in (m.get('Name') or '') for m in c['Mounts'])]
if len(masters) != 1:
    sys.exit(f'expected one master database here, found {len(masters)}')
STACK = masters[0]['Config']['Labels']['com.docker.compose.project']


def stack():
    found = inspect(out('ps', '-aq', '--filter', f'label=com.docker.compose.project={STACK}').split())
    return {c['Config']['Labels']['com.docker.compose.service']: c for c in found
            if c['Config']['Labels'].get('com.docker.compose.oneoff', 'False') == 'False'}


# --- 1. every service healthy or running ----------------------------------------------------------
def unwell(services):
    bad = []
    for name, c in services.items():
        state = c['State']
        if name == 'system-init':
            if state['ExitCode'] != 0:
                bad.append(f'{name} exit {state["ExitCode"]}')
            continue
        health = (state.get('Health') or {}).get('Status')
        if state['Status'] != 'running' or health not in (None, 'healthy'):
            bad.append(f"{name} {state['Status']} {health or ''}".strip())
    return bad


deadline = time.time() + args.wait_healthy
while True:
    services = stack()
    bad = unwell(services)
    if not bad or time.time() > deadline:
        break
    time.sleep(5)
check(f'all {len(services)} services healthy or running', not bad, ', '.join(bad))

need = {'panel', 'db', 'master-db', 'system-init', 'system-gateway', 'auth', 'rest', 'realtime',
        'storage', 'imgproxy', 'functions', 'meta', 'studio'}
check('no service is missing', need <= set(services), ', '.join(sorted(need - set(services))))

panel = services['panel']['Name'].lstrip('/')
PANEL_IMAGE = services['panel']['Image']


def in_panel(*command, stdin=None):
    return docker('exec', *(['-i'] if stdin is not None else []), panel, *command, stdin=stdin)


# --- 2. environment names against what each service may have --------------------------------------
TEMPLATES = json.load(open(os.path.join(HERE, 'env.json')))
ALWAYS = {'HOSTNAME', 'HOME', 'PATH', 'PWD', 'SHLVL', 'OLDPWD', 'TERM', '_'}
# What docker-compose.yml itself gives a service.
COMPOSE = {
    'rest': {'PGRST_DB_URI', 'PGRST_JWT_SECRET', 'PGRST_DB_SCHEMAS', 'PGRST_DB_ANON_ROLE',
             'PGRST_ADMIN_SERVER_PORT', 'PGRST_ADMIN_SERVER_HOST'},
    'studio': {'HOSTNAME'},
    'meta': {'PG_META_HOST'},
    'db': {'POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB'},
}
# What a program sets for itself or its children while running: name patterns, per service.
OWN = {
    'master-db': r'PGDATA|PG_.*|PGLOCALEDIR|PGSYSCONFDIR|LC_.*|LANG|GOSU_.*|NIX_.*',
    'db': r'PGDATA|PG_.*|PGLOCALEDIR|PGSYSCONFDIR|LC_.*|LANG|GOSU_.*',
    'realtime': r'PHX_SERVER|RELEASE_.*|BINDIR|ROOTDIR|EMU|PROGNAME|ELIXIR_.*|ERL_.*|LANG|LC_.*|RLIMIT_NOFILE',
    'storage': r'NODE_.*|npm_.*',
    'meta': r'NODE_.*|npm_.*',
    'studio': r'NODE_.*|npm_.*|NEXT_.*|__NEXT_.*',
    'system-gateway': r'ENVOY_.*|loglevel',
}
TEMPLATE_OF = {'master-db': 'db', 'system-gateway': 'gateway'}
# The panel is where the installation's settings belong.
UNLIMITED = {'panel'}
# The main process and what it started. A health check or an exec is not a child of it: Docker starts
# those with every setting of the container, which no entrypoint can change.
SCAN = r'''
for d in /proc/[0-9]*; do
    p=${d#/proc/}
    while [ "$p" -gt 1 ] 2>/dev/null; do p=$(sed -n 's/^PPid:[[:space:]]*//p' /proc/$p/status 2>/dev/null); done
    [ "$p" = 1 ] || continue
    e=$(tr '\0' '\n' < $d/environ 2>/dev/null) || continue
    case "$e" in *ACCEPT_PROBE=1*) continue ;; esac
    printf '%s\n' "$e" | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'
done | sort -u
'''


def process_names(container):
    return set(out('run', '--rm', '--network', 'none', '--pid', f'container:{container}', '--user', '0',
                   '--cap-add', 'SYS_PTRACE', '-e', 'ACCEPT_PROBE=1', '--entrypoint', 'sh', PANEL_IMAGE,
                   '-c', SCAN).split())


for name, c in sorted(services.items()):
    if name == 'system-init' or name in UNLIMITED or c['State']['Status'] != 'running':
        continue
    image = json.loads(out('image', 'inspect', c['Image']))[0]['Config'].get('Env') or []
    allowed = ALWAYS | COMPOSE.get(name, set()) | {e.split('=', 1)[0] for e in image}
    allowed |= set(TEMPLATES.get(TEMPLATE_OF.get(name, name), {}))
    if name == 'master-db':
        allowed.add('MULTIBASY_DB_PASSWORD')
    names = process_names(c['Name'].lstrip('/'))
    other = sorted(n for n in names - allowed if not (name in OWN and re.fullmatch(OWN[name], n)))
    check(f'{name}: only its own settings ({len(names)} names)', not other, ' '.join(other))


# --- 3. both databases ----------------------------------------------------------------------------
COUNTS = ("select table_name || '=' || (xpath('/row/c/text()', query_to_xml(format('select count(*) c from %I.%I', "
          "table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_type = "
          "'BASE TABLE' and table_name <> '_prisma_migrations' and table_schema = 'SCHEMA' order by table_name")


def psql(service, schema, query):
    name = services[service]['Name'].lstrip('/')
    command = ('psql -X -qAt -v ON_ERROR_STOP=1 -U supabase_admin -d postgres' if service == 'master-db'
               else 'psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d supabase_multitenant')
    return out('exec', '-i', name, 'sh', '-c', command, stdin=query.replace('SCHEMA', schema)).split('\n')


def counts(service, schema):
    return dict(line.split('=') for line in psql(service, schema, COUNTS) if line)


old, new = counts('db', 'public'), counts('master-db', 'multibasy')
print(f"     old database:    {len(old)} tables, " + ' '.join(f'{t}={n}' for t, n in old.items() if n != '0'))
print(f"     master database: {len(new)} tables, " + ' '.join(f'{t}={n}' for t, n in new.items() if n != '0'))
if not old:
    skip('the two databases match', 'the old database is empty: a new installation')
elif args.later:
    check('the master database has every table of the old one', set(old) <= set(new), ' '.join(sorted(set(old) - set(new))))
else:
    differ = [t for t in old if old[t] != new.get(t)]
    check('every table of the old database has the same number of rows in the master one', not differ, ' '.join(differ))


# --- 4. the vault copy of the master database -----------------------------------------------------
def when(text):
    return datetime.datetime.fromisoformat(text.strip().replace('Z', '+00:00')).timestamp()


mark = in_panel('cat', '/data/system/master-in-use')
moved = when(mark.stdout) if mark.returncode == 0 else 0
check('the move is marked', moved > 0)


def vault_status():
    done = in_panel('cat', '/data/shared/backup-vault.status.json')
    return json.loads(done.stdout) if done.returncode == 0 and done.stdout.strip() else None


deadline = time.time() + args.wait_vault
while True:
    status = vault_status()
    if (status and when(status['finishedAt']) > moved) or time.time() > deadline:
        break
    time.sleep(10)
newer = bool(status) and when(status['finishedAt']) > moved
check('a vault copy was made after the move', newer, '' if newer else 'none newer than the move')
if newer:
    listing = in_panel('sh', '-c', 'RESTIC_PASSWORD="${BACKUP_VAULT_KEY:-$(cat /data/shared/backup-vault.key)}" '
                       'RESTIC_CACHE_DIR=/tmp/accept-restic '
                       'restic -r "${BACKUP_VAULT_REPOSITORY:-/data/backup-vault}" ls --no-lock ' + status['snapshot'][:8])
    held = {os.path.basename(line) for line in listing.stdout.split('\n') if '/vault-staging/panel/' in line}
    missing = {'base.tar', 'db-config.tar', 'system-secrets.json'} - held
    check('that copy holds the master database and its secrets', not missing, ' '.join(sorted(missing)))
    check('that copy reported no failure', not status.get('failed'), f"{len(status.get('failed', []))} failed")


# --- 5. sign-in, sessions, the master Studio ------------------------------------------------------
FETCH = '''
let input = ''
process.stdin.on('data', (c) => (input += c)).on('end', async () => {
  const { path, cookie } = JSON.parse(input)
  const r = await fetch('http://localhost:3000' + path, { redirect: 'manual', headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(30000) })
  console.log(JSON.stringify({ status: r.status, location: r.headers.get('location'), body: (await r.text()).slice(0, 200000) }))
})
'''


def fetch(path, cookie_file=None):
    cookie = open(cookie_file).read().strip() if cookie_file else None
    done = in_panel('node', '-e', FETCH, stdin=json.dumps({'path': path, 'cookie': cookie}))
    return json.loads(done.stdout) if done.returncode == 0 else {'status': 0, 'location': None, 'body': ''}


page = fetch('/auth/login')
check('the sign-in page answers', page['status'] == 200, str(page['status']))
providers = fetch('/api/auth/providers')
offered = set(json.loads(providers['body'])) if providers['status'] == 200 else set()
check('password sign-in is offered', 'credentials' in offered)
google = in_panel('sh', '-c', 'test -n "$AUTH_GOOGLE_ID"').returncode == 0
if google:
    check('Google sign-in is offered', 'google' in offered)
else:
    skip('Google sign-in', 'no keys on this installation')


def signed_in(path):
    answer = fetch('/api/auth/session', path)
    try:
        return bool((json.loads(answer['body']) or {}).get('user', {}).get('id'))
    except (ValueError, AttributeError):
        return False


if args.session_cookie:
    check('a session made before is still valid', signed_in(args.session_cookie))
else:
    skip('a session made before is still valid', 'no --session-cookie: a person checks this')

STUDIO = '/gateway/studio/multibasy-system'
anonymous = fetch(STUDIO)
check('master Studio sends a stranger to sign in', anonymous['status'] == 307 and '/auth/login' in (anonymous['location'] or ''), str(anonymous['status']))
if args.admin_cookie:
    answer = fetch(STUDIO, args.admin_cookie)
    opens = answer['status'] == 308 and (answer['location'] or '').startswith('https://multibasy-system-studio.')
    check('master Studio opens for the panel owner', opens, str(answer['status']))
else:
    skip('master Studio opens for the panel owner', 'no --admin-cookie: a person checks this')
if args.member_cookie:
    answer = fetch(STUDIO, args.member_cookie)
    check('master Studio refuses everybody else', signed_in(args.member_cookie) and answer['status'] == 403, str(answer['status']))
else:
    skip('master Studio refuses everybody else', 'no --member-cookie')


# --- 6. each project answers ----------------------------------------------------------------------
rows = [line for line in psql('master-db', 'multibasy', (
    "select p.slug || ' ' || p.engine || ' ' || v.value from SCHEMA.projects p join SCHEMA.project_env_vars v "
    'on v."projectId" = p.id and v.key in (\'GW_API_HOST\', \'PB_HOST\') where p.status = \'active\' order by 1')) if line]
if not rows:
    print('     no active project has an address of its own')
for line in rows:
    slug, engine, host = line.split(' ', 2)
    path = '/api/health' if engine == 'pocketbase' else '/auth/v1/health'
    command = ['curl', '-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '60']
    if args.connect:
        command += ['--connect-to', f'{host}:443:{args.connect}:443']
    code = subprocess.run(command + [f'https://{host}{path}'], capture_output=True, text=True).stdout
    check(f'project {slug} answers', code in (('200',) if engine == 'pocketbase' else ('200', '401')), code)

print(f'ACCEPTANCE FAILED: {len(failed)}' if failed else 'ACCEPTANCE PASSED')
sys.exit(1 if failed else 0)
