#!/usr/bin/env python3
"""Rehearsal of a release on an installation run by Coolify, in a throwaway VM.

    sudo python3 system/rehearse-release.py --app <application uuid> --token-file <coolify api token> \
        --from <sha of the release live has> --to <sha of the new one> \
        --admin-file admin.json --panel-host panel.test.example

Never on a server with data: it creates accounts and projects and moves the application back and forth.
Needs: the application already created from this repository, its settings as live has them (made-up
values), and system/accept.py with system/env.json beside this file. `admin.json` is
{"email": ..., "password": ...} of the panel owner; on an empty panel the script registers it.

Steps: the old release with data like live (two Supabase projects, one PocketBase, invited accounts);
update; acceptance; accounts and projects unchanged; registration still invited; a row written; back to
the old release; another row; forward again. It stops at the end with the list of what failed.
"""
import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))

args = argparse.ArgumentParser(description='Rehearse a release under Coolify')
args.add_argument('--app', required=True)
args.add_argument('--token-file', required=True)
args.add_argument('--api', default='http://127.0.0.1:8000/api/v1')
args.add_argument('--from', dest='old', required=True)
args.add_argument('--to', dest='new', required=True)
args.add_argument('--admin-file', required=True)
args.add_argument('--panel-host', required=True)
args.add_argument('--connect', default='127.0.0.1')
args.add_argument('--work', default='rehearsal')
args = args.parse_args()

TOKEN = open(args.token_file).read().strip()
ADMIN = json.load(open(args.admin_file))
os.makedirs(args.work, mode=0o700, exist_ok=True)
failed = []
SUPABASE = ('rehearsal-sb-one', 'rehearsal-sb-two')
POCKETBASE = 'rehearsal-pb'


def check(label, ok, detail=''):
    print(f"{'ok  ' if ok else 'FAIL'} {label}" + (f'  [{detail}]' if detail and not ok else ''), flush=True)
    if not ok:
        failed.append(label)


def must(label, ok, detail=''):
    check(label, ok, detail)
    if not ok:
        sys.exit('REHEARSAL STOPPED: ' + label)


def step(text):
    print(f'\n== {text}', flush=True)


def run(*command, stdin=None, timeout=300):
    return subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=timeout)


def api(path, body=None, method=None):
    request = urllib.request.Request(args.api + path, data=None if body is None else json.dumps(body).encode(), method=method,
                                     headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'Accept': 'application/json'})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read() or 'null')


def container(service):
    names = run('docker', 'ps', '--format', '{{.Names}}', '--filter', f'label=com.docker.compose.service={service}').stdout.split()
    return next((n for n in names if args.app in n), None)


def page():
    url = f'https://{args.panel_host}/auth/login'
    return run('curl', '-sk', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '3',
               '--connect-to', f'{args.panel_host}:443:{args.connect}:443', url).stdout


def deploy(sha, label):
    """Pin, deploy, wait for the panel; returns how long the sign-in page did not answer."""
    api(f'/applications/{args.app}', {'git_commit_sha': sha}, 'PATCH')
    down, stop = [], threading.Event()

    def watch():
        while not stop.is_set():
            started = time.time()
            if page() != '200':
                down.append(started)
            time.sleep(1)

    watcher = threading.Thread(target=watch)
    watcher.start()
    try:
        deployment = api(f'/deploy?uuid={args.app}', method='POST')['deployments'][0]['deployment_uuid']
        state = 'queued'
        for _ in range(240):
            time.sleep(10)
            state = api(f'/deployments/{deployment}')['status']
            if state not in ('queued', 'in_progress'):
                break
        healthy = False
        for _ in range(60):
            panel = container('panel')
            healthy = bool(panel) and run('docker', 'inspect', '-f', '{{.State.Health.Status}}', panel).stdout.strip() == 'healthy'
            if healthy and page() == '200':
                break
            time.sleep(5)
    finally:
        stop.set()
        watcher.join()
    must(f'{label}: deployed and healthy', state == 'finished' and healthy, state)
    seconds = round(down[-1] - down[0]) + 1 if down else 0
    print(f'     sign-in page not answering: about {seconds} s')
    return seconds


# --- the panel, from inside its container ---------------------------------------------------------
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


def panel(path, body=None, account=ADMIN, method=None):
    who = None if account is None else {'email': account['email'], 'password': account['password']}
    done = run('docker', 'exec', '-i', container('panel'), 'node', '-e', CALL,
               stdin=json.dumps({'as': who, 'path': path, 'body': body, 'method': method or ('POST' if body else 'GET')}), timeout=900)
    try:
        return json.loads(done.stdout)
    except ValueError:
        return {'status': 0, 'body': (done.stdout + done.stderr)[-300:], 'cookie': ''}


def sql(query):
    """The panel's own data, in the master database."""
    done = run('docker', 'exec', '-i', container('master-db'), 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
               '-U', 'supabase_admin', '-d', 'postgres', stdin='set search_path to multibasy;\n' + query)
    if done.returncode:
        raise RuntimeError(done.stderr.strip()[-300:])
    return done.stdout.strip()


def project_sql(slug, query):
    done = run('docker', 'exec', '-i', f'{slug}-db', 'psql', '-X', '-qAt', '-U', 'postgres', '-d', 'postgres', stdin=query)
    return done.stdout.strip()


def slugs():
    return [line for line in sql("select slug from projects where name like 'rehearsal-%' and status <> 'deleted' order by 1").split('\n') if line]


def invite(email):
    """An invitation of the owner, taken up: the way every account on live was made."""
    account = {'email': email, 'password': secrets.token_urlsafe(18)}
    org = sql("select id from organizations where name = 'Rehearsal' limit 1")
    answer = panel(f'/api/organizations/{org}/invitations', {'email': email, 'role': 'developer'})
    must(f'invitation for {email}', answer['status'] == 200, str(answer['body'])[:200])
    url = urllib.parse.urlparse(answer['body'].get('inviteUrl') or '')
    token = urllib.parse.parse_qs(url.query).get('invite', [url.path.rsplit('/', 1)[-1]])[0]
    made = panel('/api/auth/register', {**account, 'invite': token, 'name': 'Rehearsal'}, account=None)
    must(f'{email} registers with it', made['status'] == 200, str(made['body'])[:200])
    with open(os.path.join(args.work, 'accounts.json'), 'a') as file:
        file.write(json.dumps(account) + '\n')
    return account


def snapshot(emails):
    listed = ', '.join(f"'{e}'" for e in emails)
    return {
        'accounts': sql(f'select email || \' \' || role || \' \' || approval || \' \' || coalesce("projectLimit"::text, \'-\') || \' \' || md5(coalesce(password, \'\')) from users where email in ({listed}) order by 1'),
        'memberships': sql('select u.email || \' \' || m.role from organization_members m join users u on u.id = m."userId" join organizations o on o.id = m."organizationId" where o.name = \'Rehearsal\' and u.email in (' + listed + ') order by 1'),
        'projects': sql("select slug || ' ' || engine || ' ' || status from projects where name like 'rehearsal-%' order by 1"),
        'settings of the projects': sql('select p.slug || \' \' || md5(string_agg(v.key || \'=\' || v.value, \',\' order by v.key)) from projects p join project_env_vars v on v."projectId" = p.id where p.name like \'rehearsal-%\' group by p.slug order by 1'),
        'rows in the project databases': ' '.join(project_sql(s, 'select string_agg(note, \',\') from public.rehearsal') for s in slugs() if '-sb-' in s),
    }


def started():
    """When each container of the rehearsal projects started."""
    out = {}
    for slug in slugs():
        for name in run('docker', 'ps', '--format', '{{.Names}}', '--filter', f'name={slug}').stdout.split():
            out[name] = run('docker', 'inspect', '-f', '{{.State.StartedAt}}', name).stdout.strip()
    return out


def unchanged(before, emails, label):
    now = snapshot(emails)
    for key in before:
        check(f'{label}: {key} unchanged', now[key] == before[key])


def acceptance(label, cookies):
    command = [sys.executable, os.path.join(HERE, 'accept.py'), '--later', '--connect', args.connect, '--wait-vault', '900']
    for flag, path in cookies.items():
        command += [flag, path]
    done = run(*command, timeout=1500)
    with open(os.path.join(args.work, f'acceptance-{label}.log'), 'w') as file:
        file.write(done.stdout + done.stderr)
    print(done.stdout)
    check(f'{label}: acceptance', done.returncode == 0)


# --- 1. the release live has ----------------------------------------------------------------------
step('1. the old release, with data like live')
deploy(args.old, 'old release')
if sql('select count(*) from users') == '0':
    first = panel('/api/auth/register', {**ADMIN, 'name': 'Owner'}, account=None)
    must('the panel owner registers', first['status'] == 200, str(first['body'])[:200])
if not sql("select id from organizations where name = 'Rehearsal' limit 1"):
    must('organization', panel('/api/organizations', {'name': 'Rehearsal'})['status'] in (200, 201))
org = sql("select id from organizations where name = 'Rehearsal' limit 1")
for name, engine in [(SUPABASE[0], 'supabase'), (SUPABASE[1], 'supabase'), (POCKETBASE, 'pocketbase')]:
    if not sql(f"select 1 from projects where name = '{name}' and status <> 'deleted'"):
        made = panel('/api/projects', {'name': name, 'organizationId': org, 'engine': engine, 'deploy': True})
        must(f'project {name}', made['status'] in (200, 201), str(made['body'])[:200])
time.sleep(60)
for slug in slugs():
    if '-sb-' in slug:
        project_sql(slug, "create table if not exists public.rehearsal (note text); insert into public.rehearsal values ('before');")
stamp = int(time.time())
members = [invite(f'member{n}-{stamp}@rehearsal.test') for n in (1, 2)]
emails = [ADMIN['email']] + [m['email'] for m in members]
cookies = {}
for flag, account in (('--admin-cookie', ADMIN), ('--member-cookie', members[0])):
    path = os.path.join(args.work, flag.strip('-') + '.txt')
    with open(path, 'w') as file:
        file.write(panel('/api/auth/session', account=account)['cookie'])
    cookies[flag] = path
cookies['--session-cookie'] = cookies['--admin-cookie']
before = snapshot(emails)
containers = started()
print('     ' + before['projects'].replace('\n', '; '))

# --- 2. update ------------------------------------------------------------------------------------
step('2. update')
deploy(args.new, 'update')
time.sleep(90)
acceptance('after-update', cookies)
unchanged(before, emails, 'after the update')
now = started()
restarted = sorted(n for n in containers if now.get(n) != containers[n])
MOVES = ('functions', 'studio', 'meta', 'imgproxy', 'storage')
# PocketBase containers and the mail relays follow the new release too.
others = [n for n in restarted if not (n.endswith(MOVES) or n.endswith('-pb') or n.startswith('smbt-relay-'))]
check('only the services that move were restarted', not others, ' '.join(others))
check('no Supabase database was restarted', not any(n.endswith('-db') for n in restarted), ' '.join(restarted))
check('each project has its private network', all(run('docker', 'network', 'inspect', f'{s}_private').returncode == 0 for s in slugs() if '-sb-' in s))
settings = panel('/api/admin/registration')['body']
check('registration is still invited only', settings.get('mode') == 'invited', str(settings.get('mode')))
stranger = panel('/api/auth/register', {'email': f'stranger-{stamp}@rehearsal.test', 'password': secrets.token_urlsafe(18)}, account=None)
check('a stranger is refused', stranger['status'] == 403, str(stranger['status']))
check('invited accounts have no limit', sql(f"select count(*) from users where email like 'member%-{stamp}@rehearsal.test' and \"projectLimit\" is not null") == '0')
late = invite(f'late-{stamp}@rehearsal.test')
emails.append(late['email'])
after = snapshot(emails)

# --- 3. back --------------------------------------------------------------------------------------
step('3. back to the old release')
must('no project has a third-party provider', sql("select count(*) from project_env_vars where key = 'THIRD_PARTY_AUTH' and value <> '[]'") == '0')
deploy(args.old, 'way back')
logs = run('docker', 'logs', container('panel'))
check('the old release says the schema sync was refused, and starts', 'schema sync was refused' in logs.stdout + logs.stderr)
unchanged(after, emails, 'on the old release')


def shares_a_network(one, other):
    of = lambda name: set(run('docker', 'inspect', '-f', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', name).stdout.split())
    return bool(of(one) & of(other))


check('on the old release the gateway still reaches Studio and Storage',
      all(shares_a_network('smbt-shared-gateway', f'{s}-{part}') for s in slugs() if '-sb-' in s for part in ('studio', 'storage')))
check('the account made on the new release signs in', panel('/api/auth/session', account=late)['body'].get('user', {}).get('email') == late['email'])
old_row = invite(f'old-{stamp}@rehearsal.test')
emails.append(old_row['email'])
after = snapshot(emails)

# --- 4. forward again -----------------------------------------------------------------------------
step('4. forward again')
deploy(args.new, 'second update')
time.sleep(90)
acceptance('second-update', cookies)
unchanged(after, emails, 'after the second update')
check('the account made on the old release signs in', panel('/api/auth/session', account=old_row)['body'].get('user', {}).get('email') == old_row['email'])

print('\nREHEARSAL ' + (f'FAILED: {len(failed)}: ' + '; '.join(failed) if failed else 'PASSED'))
sys.exit(1 if failed else 0)
