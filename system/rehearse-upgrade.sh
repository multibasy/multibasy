#!/bin/sh
# Rehearses the upgrade from the release before the master database, with plain compose, on made-up
# data, and then tries to split the data in two. For a throwaway machine only: it removes volumes.
#
#   OLD_DIR=/path/to/checkout-of-the-old-release sh system/rehearse-upgrade.sh
set -u
NEW=$(pwd)
OLD=${OLD_DIR:?set OLD_DIR}
export SERVICE_PASSWORD_POSTGRES=rehearsal-database-password SERVICE_PASSWORD_NEXTAUTHSECRET=rehearsal-session-secret-not-used-anywhere
failed=0
say() { printf '\n== %s\n' "$*"; }
check() { label=$1; shift; if "$@" >/dev/null 2>&1; then echo "ok   $label"; else echo "FAIL $label"; failed=$((failed + 1)); fi; }
old() { (cd "$OLD" && docker compose "$@"); }
new() { (cd "$NEW" && COMPOSE_FILE=docker-compose.yml:/tmp/host.yml docker compose "$@"); }
old_sql() { new exec -T db sh -c 'psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d supabase_multitenant'; }
master_sql() { new exec -T master-db psql -X -qAt -v ON_ERROR_STOP=1 -U supabase_admin -d postgres; }
in_panel() { new exec -T panel "$@"; }
healthy() {
    i=0
    until in_panel node -e 'fetch("http://localhost:3000/api/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' 2>/dev/null; do
        i=$((i + 1)); [ $i -lt 120 ] || return 1; sleep 3
    done
}
SIGN_IN='
const B="http://localhost:3000";(async()=>{const j={};const c=async(p,b)=>{const r=await fetch(B+p,{method:b?"POST":"GET",redirect:"manual",signal:AbortSignal.timeout(20000),headers:{origin:B,cookie:Object.entries(j).map(x=>x.join("=")).join("; "),"content-type":"application/x-www-form-urlencoded"},body:b?new URLSearchParams(b):undefined});for(const l of r.headers.getSetCookie()){const[k,...v]=l.split(";")[0].split("=");j[k]=v.join("=")}return r};
const t=(await(await c("/api/auth/csrf")).json()).csrfToken;await c("/api/auth/callback/credentials",{csrfToken:t,email:"owner@rehearsal.test",password:"invented-password-1"});const s=await(await c("/api/auth/session")).json();if(!(s&&s.user))process.exit(1);
if(process.env.VAULT){const r=await fetch(B+"/api/system/backups/run",{method:"POST",headers:{origin:B,"content-type":"application/json",cookie:Object.entries(j).map(x=>x.join("=")).join("; ")},body:JSON.stringify({vault:true})});const t=await r.text();console.log(t.slice(0,300));process.exit(r.ok&&t.includes("snapshot")?0:1)}process.exit(0)})().catch(()=>process.exit(1))'
signs_in() { in_panel node -e "$SIGN_IN"; }
vault_copy() { new exec -T -e VAULT=1 panel node -e "$SIGN_IN"; }
restore() { sudo sh scripts/restore-master-db.sh --yes; }
kept_copies() { sudo sh -c "ls -d $(docker volume inspect -f '{{.Mountpoint}}' supabase-multitenant_master_data).before-restore* 2>/dev/null | wc -l"; }
serves_nothing() { ! signs_in; }
COUNTS="select string_agg(t || '=' || n, ' ' order by t) from (select table_name as t, (xpath('/row/c/text()', query_to_xml(format('select count(*) c from %I.%I', table_schema, table_name), false, true, '')))[1]::text as n from information_schema.tables where table_type = 'BASE TABLE' and table_name <> '_prisma_migrations' and table_schema = 'SCHEMA') x"
old_counts() { echo "$COUNTS" | sed 's/SCHEMA/public/' | old_sql; }
master_counts() { echo "$COUNTS" | sed 's/SCHEMA/multibasy/' | master_sql; }
same_counts() { [ -n "$(old_counts)" ] && [ "$(old_counts)" = "$(master_counts)" ]; }
marked() { in_panel test -f /data/system/master-in-use; }
not_marked() { ! marked; }
log_says() { new logs panel 2>&1 | grep -q "$1"; }
# Waits for the panel's start to have finished, whatever it decided.
restart_panel() { new restart panel >/dev/null 2>&1; healthy; }
recreate_panel() { new up -d --no-deps --force-recreate panel >/dev/null 2>&1; healthy; }

# Some hosts give every container the settings of the whole app; none of them may reach the master database stack.
printf '%s\n' POSTGRES_USER=supabase_multitenant POSTGRES_PASSWORD=$SERVICE_PASSWORD_POSTGRES POSTGRES_DB=supabase_multitenant HOST=0.0.0.0 APP_NAME=Panel NEXTAUTH_SECRET=$SERVICE_PASSWORD_NEXTAUTHSECRET PLATFORM_SMTP_PASS=rehearsal >/tmp/host.env
(cd "$NEW" && docker compose config --services) | awk 'BEGIN { print "services:" } { print "  " $1 ":\n    env_file: [/tmp/host.env]" }' >/tmp/host.yml

say "the release before, with data of the live installation's size and shape"
new down -v --remove-orphans >/dev/null 2>&1
old up -d --build --quiet-pull db panel >/dev/null 2>&1
check "old release runs" healthy
in_panel node -e 'const B="http://localhost:3000";fetch(B+"/api/auth/register",{method:"POST",headers:{origin:B,"content-type":"application/json"},body:JSON.stringify({email:"owner@rehearsal.test",password:"invented-password-1",name:"Owner"})}).then(r=>process.exit(r.ok?0:1))'
check "owner signs in" signs_in
old_sql <<'S'
insert into users (id, email, name, role, approval, "updatedAt") select gen_random_uuid(), 'user' || n || '@rehearsal.test', 'User ' || n, 'member', 'approved', now() from generate_series(1, 5) n;
insert into organizations (id, name, slug, "ownerId", "updatedAt") select gen_random_uuid(), 'Org ' || n, 'org-' || n, (select id from users where email = 'owner@rehearsal.test'), now() from generate_series(1, 6) n;
insert into organization_members (id, "organizationId", "userId", role, "updatedAt") select gen_random_uuid(), o.id, u.id, 'developer', now() from organizations o, users u where u.email like 'user%' and o.slug like 'org-%' limit 9;
insert into projects (id, name, slug, status, "ownerId", "organizationId", "updatedAt") select gen_random_uuid(), 'Project ' || n, 'rehearsal-' || n, 'stopped', (select id from users where email = 'owner@rehearsal.test'), (select id from organizations order by slug limit 1), now() from generate_series(1, 7) n;
insert into project_env_vars (id, "projectId", key, value, "updatedAt") select gen_random_uuid(), p.id, 'VAR_' || n, md5(random()::text) || E' "quoted" \\ back\ttab\nline', now() from projects p, generate_series(1, 60) n;
insert into project_backups (id, "projectId", "fileName", "filePath", "sizeBytes", status) select gen_random_uuid(), (select id from projects order by slug limit 1), n || '.dump', '/nowhere/' || n, 5000000000 + n, 'completed' from generate_series(1, 52) n;
insert into audit_logs (id, action, metadata) select gen_random_uuid(), 'rehearsal.seed', jsonb_build_object('n', n, 'text', repeat('é', 20)) from generate_series(1, 1254) n;
insert into panel_settings (id, key, value, "updatedAt") select gen_random_uuid(), 'rehearsal' || n, repeat('v', n * 10), now() from generate_series(1, 7) n;
insert into api_tokens (id, name, "tokenHash", prefix) select gen_random_uuid(), 'token ' || n, md5('t' || n), 'tok' || n from generate_series(1, 6) n;
S
check "made-up data is in" [ -n "$(old_counts)" ]
echo "     $(old_counts)"

say "1. upgrade while the master database does not start: the panel goes on with the old one"
printf 'services:\n  master-db:\n    entrypoint: ["sleep", "infinity"]\n    healthcheck: { test: ["CMD", "true"] }\n  panel:\n    environment: { MASTER_WAIT_SECONDS: "20" }\n' >/tmp/broken.yml
new -f docker-compose.yml -f /tmp/host.yml -f /tmp/broken.yml up -d --build --quiet-pull >/dev/null 2>&1
check "the panel runs" healthy
check "the owner signs in on the old data" signs_in
check "nothing is marked as moved" not_marked
check "it says why" in_panel grep -q "does not answer" /data/system/migration-failed.txt

say "2. a day of work later, and a copy killed halfway"
old_sql <<'S'
insert into users (id, email, name, role, approval, "updatedAt") values (gen_random_uuid(), 'later@rehearsal.test', 'Later', 'member', 'approved', now());
insert into audit_logs (id, action, metadata) select gen_random_uuid(), 'rehearsal.later', jsonb_build_object('n', n, 'text', repeat('x', 400)) from generate_series(1, 400000) n;
S
new up -d >/dev/null 2>&1
i=0; until log_says "copying the panel" || [ $i -ge 200 ]; do i=$((i + 1)); sleep 1; done
sleep 2; new kill panel >/dev/null 2>&1
check "it was killed while copying" log_says "copying the panel"
check "the master database holds none of it" [ "$(echo 'select count(*) from multibasy.audit_logs' | master_sql)" = 0 ]
# What a half-made earlier attempt might have left must be gone after the next one.
echo "insert into multibasy.panel_settings (id, key, value, \"updatedAt\") values ('junk', 'junk', 'left over', now())" | master_sql

say "2b. something else is still writing to the old database: no move"
new exec -T db sh -c '{ echo "set application_name = '\''writer'\'';"; while :; do echo "insert into audit_logs (id, action) values (gen_random_uuid(), '\''rehearsal.writer'\'');"; sleep 0.2; done; } | psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d supabase_multitenant' >/dev/null 2>&1 &
sleep 3
new up -d panel >/dev/null 2>&1
check "the panel runs" healthy
check "nothing is marked as moved while another client writes" not_marked
check "it says why" in_panel grep -q "still connected" /data/system/migration-failed.txt
echo "select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name = 'writer'" | old_sql >/dev/null
new rm -sf panel >/dev/null 2>&1

say "3. two panels start at once: one copies, the other waits"
new run -d --no-deps --name second-panel panel >/dev/null 2>&1
new up -d panel >/dev/null 2>&1
check "the panel runs" healthy
i=0; until docker logs second-panel 2>&1 | grep -q "Starting application" || [ $i -ge 200 ]; do i=$((i + 1)); sleep 2; done
copies=$( (new logs panel; docker logs second-panel) 2>&1 | grep -c "tables copied and compared")
check "exactly one of them finished a copy" [ "$copies" = 1 ]
docker rm -f second-panel >/dev/null 2>&1
check "the data is marked as moved" marked
check "row counts match, with the later writes and without the left-over" same_counts
check "the later account is there" [ "$(echo "select count(*) from multibasy.users where email = 'later@rehearsal.test'" | master_sql)" = 1 ]
check "the owner signs in" signs_in

say "3b. acceptance, with nothing triggered by hand (the vault copy comes by itself)"
accept() { (cd "$NEW" && sudo python3 system/accept.py "$@"); }
check "the acceptance passes" accept --later --wait-vault 900
accept --later | grep -E "FAIL|PASSED|FAILED"

say "3c. back to the release before without return-to-old, one row written, updated again"
old up -d --build --remove-orphans db panel >/dev/null 2>&1
check "the old release runs" healthy
echo "insert into audit_logs (id, action) values ('written-after-going-back', 'rehearsal.back')" | old_sql
new up -d --build >/dev/null 2>&1; sleep 40
check "the panel does not serve" serves_nothing
check "it says why and what to do" log_says "move-again"
sudo touch /data/system/keep-master-data; new restart panel >/dev/null 2>&1
check "keep-master-data: the panel runs on the master database" healthy
check "and the row of the old database is not there" [ "$(echo "select count(*) from multibasy.audit_logs where id = 'written-after-going-back'" | master_sql)" = 0 ]
old up -d --build --remove-orphans db panel >/dev/null 2>&1
check "back once more" healthy
echo "insert into audit_logs (id, action) values ('written-the-second-time', 'rehearsal.back')" | old_sql
new up -d --build >/dev/null 2>&1; sleep 40
check "it stops again" serves_nothing
sudo touch /data/system/move-again; new restart panel >/dev/null 2>&1
check "move-again: the panel runs" healthy
check "both rows of the old database are in the master one" [ "$(echo "select count(*) from multibasy.audit_logs where id like 'written-%'" | master_sql)" = 2 ]
check "the owner signs in" signs_in

say "4. after the move the old data is never served again"
new stop master-db >/dev/null 2>&1
restart_panel; check "with the master database down, nothing is served" serves_nothing
recreate_panel; check "also from a new container" serves_nothing
in_panel rm /data/system/master-in-use
restart_panel; check "also with one of the two marks lost" serves_nothing
new start master-db >/dev/null 2>&1; sleep 20
echo "alter role multibasy password 'wrong-on-purpose'" | master_sql
restart_panel; check "also with a wrong password" serves_nothing
new exec -T master-db sh -c '. /secrets/env; echo "alter role multibasy password :'\''p'\''" | psql -X -q -v p="$MULTIBASY_DB_PASSWORD" -U supabase_admin -d postgres'
restart_panel; check "with the password back, the owner signs in" signs_in
check "both marks are there again" marked

new stop master-db >/dev/null 2>&1; new restart panel >/dev/null 2>&1; sleep 30
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
new start master-db >/dev/null 2>&1
check "a panel that starts before the database waits for it" healthy
check "and its schema update runs" sh -c "docker compose -f '$NEW/docker-compose.yml' logs --since $since panel | grep -q 'Starting application' && ! docker compose -f '$NEW/docker-compose.yml' logs --since $since panel | grep -q 'schema sync was refused'"

say "4b. the secrets file is lost while the database is there"
sudo mkdir -p /data/projects
check "a vault copy is taken" vault_copy
sudo cp /data/system/secrets.json /tmp/secrets.before
sudo mv /data/system/secrets.json /tmp/secrets.lost
new up -d >/dev/null 2>&1
check "no new secrets are made" sudo test ! -f /data/system/secrets.json
check "the start names the way out" sh -c 'docker compose logs system-init 2>&1 | grep -q restore-master-db'
check "the restore runs" restore
check "it puts back the secrets of that database" sudo cmp /data/system/secrets.json /tmp/secrets.before
new up -d >/dev/null 2>&1
check "the panel runs" healthy
check "the owner signs in" signs_in

say "4c. a second restore keeps the copy the first one set aside"
first=$(kept_copies)
check "the restore runs again" restore
check "both copies are kept" [ "$(kept_copies)" -gt "$first" ]
check "the panel runs" healthy

say "5a. no going back while a project has a third-party provider"
echo "insert into multibasy.project_env_vars (id, \"projectId\", key, value, \"updatedAt\") select 'rehearsal-issuer', id, 'THIRD_PARTY_AUTH', '[{}]', now() from multibasy.projects where status <> 'deleted' order by slug limit 1" | master_sql
in_panel touch /data/system/return-to-old
restart_panel
check "the panel stays on the master database" marked
check "it names the reason" in_panel grep -q "third-party provider" /data/system/migration-failed.txt
in_panel rm -f /data/system/return-to-old
echo "delete from multibasy.project_env_vars where id = 'rehearsal-issuer'" | master_sql

say "5. going back with return-to-old: nothing written since is lost"
echo "insert into multibasy.audit_logs (id, action) values ('after-the-move', 'rehearsal.after')" | master_sql
in_panel touch /data/system/return-to-old
restart_panel; check "the panel runs on the old database" signs_in
check "row counts match" same_counts
check "what was written after the move is there" [ "$(echo "select count(*) from audit_logs where id = 'after-the-move'" | old_sql)" = 1 ]
check "nothing is marked as moved" not_marked
check "no log receiver is left behind" sh -c '! docker ps -a --format "{{.Names}}" | grep -qx multibasy-system-walreceiver'
old up -d --build --remove-orphans db panel >/dev/null 2>&1
check "the old release runs again" healthy
check "and the owner signs in" signs_in

say "6. upgrade again, then refuse to go back to an old database that is gone"
new up -d --build >/dev/null 2>&1; check "the panel runs" healthy
in_panel rm -f /data/system/return-to-old
restart_panel; check "moved again" marked
new rm -sf db >/dev/null 2>&1; docker volume rm supabase-multitenant_postgres_data >/dev/null
new up -d db >/dev/null 2>&1; sleep 10
in_panel touch /data/system/return-to-old
restart_panel; check "the panel stays on the master database" signs_in
check "and stays marked" marked
check "it says why" in_panel grep -q "nowhere to go back" /data/system/migration-failed.txt

say "7. a newer database image: copied first, and the way back"
in_panel rm -f /data/system/return-to-old
restart_panel
was=$(cat "$NEW/system/db-image")
newer=supabase/postgres:17.6.1.178
use_image() { sed -i "s|$1|$2|" "$NEW/docker-compose.yml" "$NEW/system/db-image"; new up -d --build >/dev/null 2>&1; }
runs_image() { [ "$(docker inspect -f '{{.Config.Image}}' "$(new ps -q master-db)")" = "$1" ]; }
copy_of() { sudo sh -c "grep -qx '$1' /data/system/upgrade/before-*/image"; }
has_row() { [ "$(echo "select count(*) from multibasy.audit_logs where id = '$1'" | master_sql)" = 1 ]; }
no_row() { [ "$(echo "select count(*) from multibasy.audit_logs where id = '$1'" | master_sql)" = 0 ]; }
echo "insert into multibasy.audit_logs (id, action) values ('under-the-old-image', 'rehearsal.image')" | master_sql
use_image "$was" "$newer"
check "the panel runs on the newer image" healthy
check "the database runs it" runs_image "$newer"
check "a copy from before is there" copy_of "$was"
check "nothing is lost" has_row under-the-old-image
check "the owner signs in" signs_in
echo "insert into multibasy.audit_logs (id, action) values ('under-the-new-image', 'rehearsal.image')" | master_sql
check "with the newer image running, there is nothing to go back to" sh -c '! sudo sh scripts/restore-master-db.sh --before-upgrade --yes'
use_image "$newer" "$was"
check "the old image runs again" runs_image "$was"
check "the way back runs" sudo sh scripts/restore-master-db.sh --before-upgrade --yes
check "the panel runs" healthy
check "the old image is still the one running" runs_image "$was"
check "what was there before the upgrade is there" has_row under-the-old-image
check "what came after is not" no_row under-the-new-image
check "the owner signs in" signs_in

say "the panel's start messages"
new logs panel 2>&1 | grep -E "master database|WARNING" | tail -8
[ $failed = 0 ] && echo "REHEARSAL PASSED" || { echo "REHEARSAL: $failed failed"; new ps -a; new logs --tail 30 panel; exit 1; }
