#!/bin/sh
# Restores the master database from the vault, on the host, with the panel broken or gone.
#
#   sudo scripts/restore-master-db.sh                              the newest copy
#   sudo scripts/restore-master-db.sh --at "2026-12-30 14:05:00+00"   that moment (needs the log)
#   sudo scripts/restore-master-db.sh --before-upgrade             the copy made before the database
#                                                                image changed; first go back to the
#                                                                release you had
#   options: --files  also put Storage files back   --yes  do not ask
#
# The present database is kept beside the restored one, under the time of the restore, and is put back
# if the restore fails. No restore removes what an earlier one set aside.
# Needs: docker, the vault (/data/backup-vault or BACKUP_VAULT_REPOSITORY), /data/shared/backup-vault.key,
# and the stack's containers (on a new machine, install first, then restore).
set -eu

DATA=${DATA_DIR:-/data}
SLUG=multibasy-system
AT=
FILES=no
YES=no
UPGRADE=no
say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
    case $1 in
        --at) [ $# -gt 1 ] || fail "--at needs a time"; AT=$2; shift 2 ;;
        --files) FILES=yes; shift ;;
        --yes) YES=yes; shift ;;
        --before-upgrade) UPGRADE=yes; shift ;;
        *) fail "unknown option $1" ;;
    esac
done
[ "$(id -u)" = 0 ] || fail "run as root (sudo)"
[ "$UPGRADE" = yes ] || [ -f "$DATA/shared/backup-vault.key" ] || fail "no vault key at $DATA/shared/backup-vault.key"
case $AT in *[\'\\]*) fail "the time must not contain quotes or backslashes" ;; esac

# The master's database container is the one that keeps its data in the volume master_data.
db=
for id in $(docker ps -aq --filter label=com.docker.compose.service=master-db); do
    case $(docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' "$id") in
        *master_data*) [ -z "$db" ] || fail "more than one master database here"; db=$id ;;
    esac
done
[ -n "$db" ] || fail "no master database container; install first, then restore"
stack=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$db")
init=$(docker ps -aq --filter "label=com.docker.compose.project=$stack" --filter label=com.docker.compose.service=system-init | head -1)
[ -n "$init" ] || fail "the system-init container is missing; it names the image with restic"
tools=$(docker inspect -f '{{.Image}}' "$init")
image=$(docker inspect -f '{{.Config.Image}}' "$db")
data=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' "$db")
config=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/postgresql-custom"}}{{.Source}}{{end}}{{end}}' "$db")
[ -d "$data" ] && [ -d "$config" ] || fail "cannot reach the database's volumes from this machine"

work=$DATA/restore-master
rm -rf "$work"
mkdir -m 700 "$work"
trap 'rm -rf "$work"' EXIT
restic() {
    docker run --rm -v "$DATA:$DATA" -e RESTIC_REPOSITORY="${BACKUP_VAULT_REPOSITORY:-$DATA/backup-vault}" \
        -e RESTIC_PASSWORD_FILE="$DATA/shared/backup-vault.key" -e RESTIC_CACHE_DIR="$DATA/vault-cache" \
        -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e B2_ACCOUNT_ID -e B2_ACCOUNT_KEY \
        --entrypoint restic "$tools" "$@"
}
node() { docker run --rm -i -v "$DATA:$DATA" --entrypoint node "$tools" "$@"; }

# The newest copy made under the image the database container runs now. A newer one can exist: going
# back to an older release copies what the newer image had, before the old one touches it.
# Going back to an older release with a third-party provider in place would leave that project open.
if [ "$UPGRADE" = yes ]; then
    providers=$(docker exec "$db" psql -U supabase_admin -d postgres -qAtc \
        "select distinct p.name from multibasy.projects p join multibasy.project_env_vars v on v.\"projectId\" = p.id where p.status <> 'deleted' and v.key = 'THIRD_PARTY_AUTH' and v.value <> '[]' order by 1") ||
        fail "cannot read which projects have a third-party provider; nothing was changed"
    [ -z "$providers" ] || fail "these projects have a third-party provider: $(echo "$providers" | tr '\n' ' '). Remove every third-party provider first (System administration lists the projects that have one). An older release does not check these tokens at the gateway, while REST and Storage still hold the issuer's keys. Nothing was changed"
fi

before=
for copy_dir in "$DATA"/system/upgrade/before-*; do
    [ "$(cat "$copy_dir/image" 2>/dev/null)" != "$image" ] || before=$copy_dir
done
if [ "$UPGRADE" = yes ]; then
    [ -z "$AT" ] && [ "$FILES" = no ] || fail "--before-upgrade takes no other copy options"
    [ -f "$before/data/PG_VERSION" ] || fail "there is no copy made under $image. Check out the release you had before the upgrade, run your usual update command, then run this again"
    [ -f "$DATA/system/secrets.json" ] || fail "$DATA/system/secrets.json is missing; restore from the vault instead, which brings it"
    copied="before the change from $(cat "$before/image")"
    snapshot=local
else
    say "Looking for a copy in the vault..."
    restic snapshots --tag platform --json >"$work/snapshots.json" || fail "cannot read the vault"
    snapshot=$(AT="$AT" node -e '
const at = process.argv[2] ? Date.parse(process.argv[2].replace(" ", "T").replace(/\+00$/, "Z")) : Infinity
if (Number.isNaN(at)) { console.error("cannot read the time"); process.exit(1) }
const list = JSON.parse(require("fs").readFileSync(process.argv[1])).filter((s) => Date.parse(s.time) <= at)
list.sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
if (list.length) console.log(list.at(-1).short_id + " " + list.at(-1).time)
' "$work/snapshots.json" "$AT")
    [ -n "$snapshot" ] || fail "there is no copy from before that moment"
    copied=${snapshot#* }
    snapshot=${snapshot%% *}

    include="--include $DATA/vault-staging/panel"
    [ "$FILES" = no ] || include="$include --include $DATA/system/storage"
    # shellcheck disable=SC2086
    restic restore "$snapshot" --target "$work/out" $include >/dev/null || fail "cannot restore from the vault"
    copy=$work/out$DATA/vault-staging/panel
    [ -s "$copy/base.tar" ] && [ -s "$copy/db-config.tar" ] || fail "that snapshot holds no copy of the master database"

fi

log=
if [ -n "$AT" ]; then
    # The log on this disk is newest; without it, what was last shipped to the vault.
    log=$DATA/wal/$SLUG
    if [ -z "$(ls -A "$log" 2>/dev/null)" ]; then
        restic restore latest --tag wal --target "$work/wal" --include "$DATA/wal/$SLUG" >/dev/null || fail "cannot restore the log"
        log=$work/wal$DATA/wal/$SLUG
    fi
    [ -n "$(ls -A "$log" 2>/dev/null)" ] || fail "there is no log to replay; leave out --at"
    # Close the segment being written, so that it holds everything up to now.
    docker exec "$db" psql -U supabase_admin -d postgres -qAtc \
        "select pg_logical_emit_message(true, 'smbt', 'restore'); select pg_switch_wal()" >/dev/null 2>&1 && sleep 3 || true
fi

say "Copy of $copied (snapshot $snapshot)${AT:+, replayed to $AT}."
stamp=$(date -u +%Y%m%d-%H%M%S)
[ ! -e "$data.before-restore-$stamp" ] || stamp=$stamp-$$
say "The master database will be replaced. The present one is kept at $data.before-restore-$stamp."
if [ "$YES" = no ]; then
    printf 'Type restore to go on: '
    read -r answer
    [ "$answer" = restore ] || fail "nothing was changed"
fi

# Everything of this installation but the proxy stops: the panel and the stack all use the database.
stopped=
for id in $(docker ps -q --filter "label=com.docker.compose.project=$stack"); do
    case $(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id") in
        traefik) ;;
        *) stopped="$stopped $id" ;;
    esac
done
docker rm -f "$SLUG-walreceiver" >/dev/null 2>&1 || true
# shellcheck disable=SC2086
[ -z "$stopped" ] || docker stop $stopped >/dev/null

owner=$(stat -c '%u:%g' "$data")
config_owner=$(stat -c '%u:%g' "$config")
kept=$data.before-restore-$stamp
kept_config=$config.before-restore-$stamp
put_back() {
    docker stop "$db" >/dev/null 2>&1 || true
    if [ -d "$kept" ]; then rm -rf "$data"; mv "$kept" "$data"; fi
    if [ -d "$kept_config" ]; then rm -rf "$config"; mv "$kept_config" "$config"; fi
    # shellcheck disable=SC2086
    docker start $db $stopped >/dev/null 2>&1 || true
    fail "$1; the database is as it was"
}

mv "$data" "$kept"
mkdir -m 700 "$data"
mv "$config" "$kept_config"
mkdir -m 755 "$config"
if [ "$UPGRADE" = yes ]; then
    cp -a "$before/data/." "$data/" || put_back "cannot copy the database back"
    cp -a "$before/config/." "$config/" || put_back "cannot copy its keys back"
else
    tar -C "$data" -xf "$copy/base.tar" || put_back "cannot unpack the database"
    tar -C "$config" -xf "$copy/db-config.tar" || put_back "cannot unpack its keys"
fi
if [ -n "$AT" ]; then
    cp -r "$log" "$data/wal_replay"
    : >"$data/recovery.signal"
    cat >>"$data/postgresql.auto.conf" <<EOF

restore_command = 'cp /var/lib/postgresql/data/wal_replay/%f %p 2>/dev/null || cp /var/lib/postgresql/data/wal_replay/%f.partial %p'
recovery_target_time = '$AT'
recovery_target_action = 'promote'
recovery_target_timeline = 'current'
EOF
fi
chown -R "$owner" "$data"
chown -R "$config_owner" "$config"

say "Starting the database ($image)..."
restarts=$(docker inspect -f '{{.RestartCount}}' "$db")
docker start "$db" >/dev/null || put_back "the database did not start"
q() { docker exec "$db" psql -U supabase_admin -d postgres -qAtc "$1" 2>/dev/null; }
tries=0
until [ "$(q 'select pg_is_in_recovery()')" = f ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 300 ] || put_back "the recovery did not finish"
    # One that fails is started again by Docker and still counts as running; the count of starts shows it.
    [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$db")" = "true $restarts" ] ||
        put_back "the recovery stopped; the log may not reach that moment"
    sleep 2
done
users=$(q 'select count(*) from multibasy.users') || put_back "the panel's tables are not in the restored database"
if [ -n "$AT" ]; then
    for name in restore_command recovery_target_time recovery_target_action recovery_target_timeline; do
        q "alter system reset $name" >/dev/null || true
    done
    rm -rf "$data/wal_replay"
fi

# The secrets that belong to the restored database. A file that differs, such as one made anew after
# the real one was lost, would not open it; it is kept aside.
if [ "$UPGRADE" = no ] && ! cmp -s "$copy/system-secrets.json" "$DATA/system/secrets.json"; then
    mkdir -p -m 700 "$DATA/system"
    [ ! -f "$DATA/system/secrets.json" ] || mv "$DATA/system/secrets.json" "$DATA/system/secrets.json.before-restore-$stamp"
    install -m 600 "$copy/system-secrets.json" "$DATA/system/secrets.json"
    say "Put back the secrets of that database. Run your usual update or start command once, so that every service reads them."
fi
if [ "$FILES" = yes ] && [ -d "$work/out$DATA/system/storage" ]; then
    [ ! -d "$DATA/system/storage" ] || mv "$DATA/system/storage" "$DATA/system/storage.before-restore-$stamp"
    mv "$work/out$DATA/system/storage" "$DATA/system/storage"
fi

[ "$UPGRADE" = no ] || cp "$before/image" "$DATA/system/upgrade/db-image"

# The log so far belongs to the database that was replaced: it moves aside, still restorable.
if [ -n "$(ls -A "$DATA/wal/$SLUG" 2>/dev/null)" ]; then
    now=$(date +%s)000
    since=$(node -e 'try{const a=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(a[process.argv[2]]||0)}catch{console.log(0)}' "$DATA/shared/pitr-since.json" "$SLUG")
    mkdir -p "$DATA/wal/_history/$SLUG"
    mv "$DATA/wal/$SLUG" "$DATA/wal/_history/$SLUG/$since-$now"
    node -e 'const f=require("fs"),p=process.argv[1];try{const a=JSON.parse(f.readFileSync(p));a[process.argv[2]]=Number(process.argv[3]);f.writeFileSync(p,JSON.stringify(a))}catch{}' "$DATA/shared/pitr-since.json" "$SLUG" "$now"
fi

# shellcheck disable=SC2086
[ -z "$stopped" ] || docker start $stopped >/dev/null
say "Restored: $users accounts. The panel is starting."
say "When you are sure, remove the kept copy: rm -rf $kept $kept_config"
