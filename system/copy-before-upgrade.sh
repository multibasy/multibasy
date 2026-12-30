#!/bin/sh
# Run by the master database's own container before Postgres starts (db.sh). When the release brings
# another database image than last time, the database is copied aside first, the way back if the new
# image makes trouble: scripts/restore-master-db.sh --before-upgrade.
#
# It happens here because here nothing can be writing: this container replaces the one that ran the
# database, and Postgres is not started yet. An init step that runs earlier has no such guarantee.
data=${1:-/var/lib/postgresql/data}
config=${2:-/etc/postgresql-custom}
store=${3:-/upgrade}
image=${4:-$(cat /secrets/db-image)}

last=$(cat "$store/db-image" 2>/dev/null || true)
if [ -n "$last" ] && [ "$last" != "$image" ] && [ -f "$data/PG_VERSION" ]; then
    to=$store/before-$(date -u +%Y%m%d-%H%M%S)
    need=$(du -sk "$data" "$config" | awk '{ sum += $1 } END { print sum }')
    free=$(df -Pk "$store" | awk 'NR == 2 { print $4 }')
    if [ "${FREE_KB:-$free}" -gt $((need + need / 4 + 102400)) ] && mkdir -p -m 700 "$to.partial" &&
        cp -a "$data" "$to.partial/data" && cp -a "$config" "$to.partial/config" &&
        printf '%s\n' "$last" >"$to.partial/image" && mv "$to.partial" "$to"; then
        rm -f "$store/warning.txt"
        echo "master database: copied to $to before the change from $last to $image"
    else
        rm -rf "${to:?}.partial"
        # Not starting would leave the panel down, and this hook cannot bring the old image back.
        printf '%s\n' "The database image changed from $last to $image without a copy first: there was not enough free space. The last vault copy is the way back." >"$store/warning.txt"
        echo "WARNING: master database: $(cat "$store/warning.txt")" >&2
    fi
fi
mkdir -p "$store" && printf '%s\n' "$image" >"$store/db-image"
