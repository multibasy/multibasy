#!/bin/sh
set -e

# Wait for the database to be ready
# (Optional: we can rely on Docker Compose healthcheck, but a quick check here is good)

echo "Starting MultiBasy..."

# With a master database (docker-compose.yml): move the data into it if that is still to be done.
# The script stops the start in one case only (exit 3): the old database changed after the move, and
# going on would serve data that is out of date. Otherwise the file it leaves says which database.
system_dir=${SYSTEM_DIR:-/data/system}
if [ -f /secrets/env ]; then
  node /app/system/migrate.mjs || { code=$?; [ "$code" -ne 3 ] || exit 1; }
fi
if [ -f "$system_dir/master-in-use" ] || [ -f "$system_dir/../shared/master-in-use" ]; then
  # The data is there. Starting on the old database instead would show, and change, stale data.
  if [ ! -f /secrets/env ]; then
    echo "Error: this installation's data is in the master database, and its settings are missing." >&2
    exit 1
  fi
  set -a
  . /secrets/env
  set +a
fi

if [ -z "$DATABASE_URL" ]; then
  echo "Error: DATABASE_URL is not set."
  exit 1
fi

# Bring the control-plane schema in line with prisma/schema.prisma.
# NEVER pass --accept-data-loss: it lets a routine redeploy silently drop a column or table that
# holds real data. Without it, prisma refuses the push instead. A refused push must not take the
# panel down either (a crash-loop made every project unmanageable, issue #75) - the panel keeps
# running on the schema it has, and the refusal is logged loudly for an operator to resolve.
echo "Syncing database schema..."
if ! npx prisma db push --skip-generate; then
  echo "WARNING: schema sync was refused (it would lose data or conflicts with existing rows)." >&2
  echo "WARNING: starting on the existing schema. Resolve the change by hand, then redeploy." >&2
fi

# Execute the main command
echo "Starting application..."
exec "$@"
