# Runs once before everything else: makes the secrets (only the first time) and writes, into the
# shared volume, what each service reads when it starts.
import base64, hashlib, hmac, json, os, secrets, shlex, sys, time
OUT = '/secrets'
T = json.load(open('/app/templates.json'))

def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode()

def jwt(secret, role):
    now = int(time.time())
    body = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}).encode()) + '.' + b64(json.dumps({'role': role, 'iss': 'supabase', 'iat': now, 'exp': now + 10 * 365 * 86400}).encode())
    return body + '.' + b64(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest())

def write(name, text, mode=0o444):
    path = os.path.join(OUT, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path): os.chmod(path, 0o600)
    with open(path, 'w') as f: f.write(text)
    os.chmod(path, mode)

store = os.path.join(OUT, 'secrets.json')
if os.path.exists(store):
    v = json.load(open(store))
    print('secrets kept')
else:
    jwt_secret = secrets.token_hex(32)
    v = {'POSTGRES_PASSWORD': secrets.token_hex(24), 'JWT_SECRET': jwt_secret, 'ANON_KEY': jwt(jwt_secret, 'anon'), 'SERVICE_ROLE_KEY': jwt(jwt_secret, 'service_role'),
         'SECRET_KEY_BASE': secrets.token_hex(32), 'PG_META_CRYPTO_KEY': secrets.token_hex(24), 'REALTIME_DB_ENC_KEY': secrets.token_hex(8),
         'S3_PROTOCOL_ACCESS_KEY_ID': secrets.token_hex(16), 'S3_PROTOCOL_ACCESS_KEY_SECRET': secrets.token_hex(32)}
    write('secrets.json', json.dumps(v), 0o400)
    print('secrets made')

def fill(text):
    for name, value in v.items(): text = text.replace('@@' + name + '@@', value)
    return text

for service, values in T['env'].items():
    write(f'{service}.env', ''.join(f'{k}={shlex.quote(fill(x))}\n' for k, x in values.items()))
# PostgREST has no shell: it reads these two from files itself.
write('rest-db-uri', fill(T['env']['rest']['PGRST_DB_URI']))
write('rest-jwt', v['JWT_SECRET'])
for name, text in T['sql'].items(): write('sql/' + name, text)
write('realtime-entrypoint.sh', T['realtimeEntrypoint'], 0o555)
write('run.sh', '#!/bin/sh\nset -a\n. "/secrets/$1.env"\nset +a\nshift\nexec "$@"\n', 0o555)
write('db.sh', '''#!/bin/sh
set -e
cp /secrets/sql/_supabase.sql /docker-entrypoint-initdb.d/migrations/97-_supabase.sql
cp /secrets/sql/realtime.sql /docker-entrypoint-initdb.d/migrations/99-realtime.sql
cp /secrets/sql/logs.sql /docker-entrypoint-initdb.d/migrations/99-logs.sql
cp /secrets/sql/pooler.sql /docker-entrypoint-initdb.d/migrations/99-pooler.sql
cp /secrets/sql/privileges.sql /docker-entrypoint-initdb.d/migrations/99-privileges.sql
cp /secrets/sql/webhooks.sql /docker-entrypoint-initdb.d/init-scripts/98-webhooks.sql
cp /secrets/sql/roles.sql /docker-entrypoint-initdb.d/init-scripts/99-roles.sql
cp /secrets/sql/jwt.sql /docker-entrypoint-initdb.d/init-scripts/99-jwt.sql
set -a
. /secrets/db.env
set +a
exec docker-entrypoint.sh postgres -c config_file=/etc/postgresql/postgresql.conf -c log_min_messages=fatal
''', 0o555)
write('health-realtime.sh', '#!/bin/sh\n. /secrets/studio.env\nexec curl -sSf -o /dev/null -H "Authorization: Bearer $SUPABASE_ANON_KEY" http://localhost:4000/api/tenants/realtime-dev/health\n', 0o555)
write('functions-main.ts', 'Deno.serve(() => new Response("ok"))\n')

# The trial's own check, run from inside the network with the keys it made.
write('check.py', '''
import json, sys, time, urllib.request as u, urllib.error
v = json.load(open('/secrets/secrets.json'))
def call(url, key=None, body=None):
    h = {'apikey': key, 'Authorization': 'Bearer ' + key} if key else {}
    if body is not None: h['Content-Type'] = 'application/json'
    try:
        r = u.urlopen(u.Request(url, data=None if body is None else json.dumps(body).encode(), headers=h), timeout=20); return r.status
    except urllib.error.HTTPError as e: return e.code
    except Exception as e: return type(e).__name__
G = 'http://system-gateway:8000'
for label, url, key in (('rest, anon key', G + '/rest/v1/', v['ANON_KEY']), ('rest, service key', G + '/rest/v1/', v['SERVICE_ROLE_KEY']), ('auth health', G + '/auth/v1/health', v['ANON_KEY']),
        ('auth admin, service key', G + '/auth/v1/admin/users', v['SERVICE_ROLE_KEY']), ('storage buckets, service key', G + '/storage/v1/bucket', v['SERVICE_ROLE_KEY']),
        ('meta tables', G + '/pg/tables', None), ('studio', 'http://studio:3000/api/platform/profile', None), ('realtime tenant', 'http://realtime:4000/api/tenants/realtime-dev/health', v['ANON_KEY'])):
    print(label, call(url, key))
''')
# A plain gateway for the trial. The real one is the panel's template, which checks the keys.
routes = [('/rest/v1/', 'rest', 3000, '/'), ('/auth/v1/', 'auth', 9999, '/'), ('/storage/v1/', 'storage', 5000, '/'), ('/pg/', 'meta', 8080, '/')]
config = {'static_resources': {'listeners': [{'address': {'socket_address': {'address': '0.0.0.0', 'port_value': 8000}}, 'filter_chains': [{'filters': [{'name': 'envoy.filters.network.http_connection_manager', 'typed_config': {
    '@type': 'type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager', 'stat_prefix': 'in',
    'http_filters': [{'name': 'envoy.filters.http.router', 'typed_config': {'@type': 'type.googleapis.com/envoy.extensions.filters.http.router.v3.Router'}}],
    'route_config': {'virtual_hosts': [{'name': 'all', 'domains': ['*'], 'routes': [{'match': {'prefix': p}, 'route': {'cluster': c, 'prefix_rewrite': to}} for p, c, _, to in routes]}]}}}]}]}],
    'clusters': [{'name': c, 'type': 'STRICT_DNS', 'connect_timeout': '5s', 'load_assignment': {'cluster_name': c, 'endpoints': [{'lb_endpoints': [{'endpoint': {'address': {'socket_address': {'address': c, 'port_value': port}}}}]}]}} for _, c, port, _ in routes]}}
write('envoy.json', json.dumps(config))
