#!/bin/bash
# Makes (or with --remove deletes) the accounts for trying the panel by hand. See docs/testing-roles.md.
# Run it on the server. TOOL_DIR holds this script, test-accounts.cjs and bcryptjs.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=${TEST_ACCOUNTS_FILE:-$HOME/.secure-upload/multibasy/test-accounts.json}
bcrypt=$here/bcryptjs
[ -d "$bcrypt" ] || bcrypt=$here/../node_modules/bcryptjs
[ -d "$bcrypt" ] || { echo "bcryptjs is missing next to this script" >&2; exit 1; }

# The panel: the one running compose service of that name that belongs to this product.
panels=$(docker ps --filter label=com.docker.compose.service=panel --format '{{.Names}}' | while read -r name; do
    docker exec "$name" test -f /app/mail-relay/relay.mjs 2>/dev/null && echo "$name"
done || true)
panel=${PANEL_CONTAINER:-$panels}
[ "$(printf '%s\n' "$panel" | grep -c .)" = 1 ] || { echo "Expected one running panel, found: ${panel:-none}. Set PANEL_CONTAINER." >&2; exit 1; }

inside=/tmp/test-accounts-$$
trap 'docker exec "$panel" rm -rf "$inside" >/dev/null 2>&1 || true' EXIT
docker exec "$panel" mkdir -p "$inside/node_modules"
docker cp "$bcrypt" "$panel:$inside/node_modules/bcryptjs" >/dev/null
docker cp "$here/test-accounts.cjs" "$panel:$inside/test-accounts.cjs" >/dev/null
run() { docker exec -e NODE_PATH=/app/node_modules "$panel" node "$inside/test-accounts.cjs" "$@"; }

umask 077
if [ "${1:-}" = --remove ]; then
    run --remove >/dev/null
    rm -f "$out"
    exit 0
fi
mkdir -p "$(dirname "$out")"
new=$(mktemp "$out.XXXXXX")
if run >"$new"; then
    mv "$new" "$out"
    echo "Passwords and the invitation link: $out (readable by you only)" >&2
else
    rm -f "$new"
    exit 1
fi
