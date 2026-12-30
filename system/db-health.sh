#!/bin/sh
# Healthy means the panel can sign in, not only that the server listens.
. /secrets/env
PGPASSWORD="$MULTIBASY_DB_PASSWORD" exec psql -h 127.0.0.1 -U multibasy -d postgres -qAtc 'select 1' >/dev/null
