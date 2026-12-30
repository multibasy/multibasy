#!/bin/sh
# Puts the init files where the image looks for them, then starts it as usual.
set -e
i=/docker-entrypoint-initdb.d
s=/secrets/sql
cp $s/_supabase.sql $i/migrations/97-_supabase.sql
cp $s/realtime.sql $i/migrations/99-realtime.sql
cp $s/logs.sql $i/migrations/99-logs.sql
cp $s/pooler.sql $i/migrations/99-pooler.sql
cp $s/privileges.sql $i/migrations/99-privileges.sql
cp $s/webhooks.sql $i/init-scripts/98-webhooks.sql
cp $s/roles.sql $i/init-scripts/99-roles.sql
cp $s/jwt.sql $i/init-scripts/99-jwt.sql
cp $s/multibasy.sql $i/migrations/99-multibasy.sql
set -a
. /secrets/env
set +a
# Before this image touches the database.
sh /secrets/copy-before-upgrade.sh
exec docker-entrypoint.sh postgres -c config_file=/etc/postgresql/postgresql.conf -c log_min_messages=fatal
