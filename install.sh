#!/bin/sh
# Installs MultiBasy on a Linux server from this checkout. Run it again after `git pull` to upgrade.
#
#   git clone https://github.com/multibasy/multibasy.git
#   sudo multibasy/install.sh
#
# Settings are read from the environment on the first run and kept in $DATA_DIR/install.env:
#   PANEL_DOMAIN     the panel's name. Default: panel.PROJECT_DOMAIN. Always HTTPS.
#   PROJECT_DOMAIN   projects get <name>.PROJECT_DOMAIN. Point *.PROJECT_DOMAIN here.
#                    Default: <server address>.sslip.io, a public DNS service that answers
#                    with the address in the name.
#   ACME_EMAIL       optional, for certificate notices from Let's Encrypt.
#   SERVER_ADDRESS   the address people reach this server at, if detection picks the wrong one.
#   SUPABASE=no      skip downloading what Supabase projects are made from (PocketBase only).
set -eu

# The panel works with this path as a fixed one, inside its container and on the host.
DATA_DIR=/data
# Project gateways listen on this address of the server, reachable from containers only.
INTERNAL_ADDRESS=10.0.2.1
INTERNAL_SUBNET=10.0.2.0/24
INTERNAL_NETWORK=multibasy-internal
NETWORK=multibasy
IMAGE=multibasy-panel:local
TRAEFIK_IMAGE=traefik:v3.6
POSTGRES_IMAGE=postgres:16-alpine
ENVOY_IMAGE=envoyproxy/envoy:v1.39.1

say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

SOURCE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -f "$SOURCE_DIR/Dockerfile" ] || fail "run this from a clone of the MultiBasy repository"
[ "$(id -u)" = 0 ] || fail "run as root (sudo)"
[ "$(uname -s)" = Linux ] || fail "only Linux is supported"
command -v openssl >/dev/null || fail "openssl is needed"

if ! command -v docker >/dev/null; then
    command -v curl >/dev/null || fail "curl is needed to install Docker"
    say "Installing Docker (get.docker.com)..."
    curl -fsSL https://get.docker.com | sh
fi
docker info >/dev/null 2>&1 || fail "Docker is not running"

ENV_FILE=$DATA_DIR/install.env
FIRST_RUN=no
[ -f "$ENV_FILE" ] || FIRST_RUN=yes

if [ "$FIRST_RUN" = yes ]; then
    for port in 80 443; do
        if command -v ss >/dev/null && [ -n "$(ss -ltnH "sport = :$port")" ]; then
            fail "port $port is already in use"
        fi
    done
    address=${SERVER_ADDRESS:-$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')}
    [ -n "$address" ] || fail "could not find the server address; set SERVER_ADDRESS"
    project_domain=${PROJECT_DOMAIN:-$address.sslip.io}
    # HTTPS only: the panel's sign-in does not work over plain HTTP, and should not.
    panel_url=https://${PANEL_DOMAIN:-panel.$project_domain}
    mkdir -p "$DATA_DIR"
    (
        umask 077
        {
            say "PANEL_URL=$panel_url"
            say "PROJECT_DOMAIN=$project_domain"
            say "ACME_EMAIL=${ACME_EMAIL:-}"
            say "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
            say "SESSION_SECRET=$(openssl rand -hex 32)"
            # base64 of user:password, the sign-in of every Supabase project's Studio gateway
            say "GATEWAY_BASIC_AUTH=$(printf 'studio:%s' "$(openssl rand -hex 18)" | base64 | tr -d '\n')"
        } >"$ENV_FILE"
    )
fi
# shellcheck disable=SC1090
. "$ENV_FILE"

say "Building the panel from $SOURCE_DIR (a few minutes the first time)..."
docker build -q -t "$IMAGE" "$SOURCE_DIR" >/dev/null

mkdir -p "$DATA_DIR/projects" "$DATA_DIR/postgres" "$DATA_DIR/traefik/dynamic" \
    "$DATA_DIR/traefik/acme" "$DATA_DIR/shared/gateway/envoy" "$DATA_DIR/shared/gateway/admin"
chown 101:101 "$DATA_DIR/shared/gateway/admin"
chmod 700 "$DATA_DIR/shared/gateway/admin" "$DATA_DIR/traefik/acme"

if [ "${SUPABASE:-yes}" != no ] && [ ! -d "$DATA_DIR/core/docker" ]; then
    say "Downloading Supabase (about 500 MB)..."
    rmdir "$DATA_DIR/core" 2>/dev/null || true
    docker run --rm -v "$DATA_DIR:$DATA_DIR" --entrypoint git "$IMAGE" \
        clone -q --depth 1 https://github.com/supabase/supabase "$DATA_DIR/core" ||
        fail "could not download Supabase; run the installer again"
fi

docker network inspect "$NETWORK" >/dev/null 2>&1 || docker network create "$NETWORK" >/dev/null

# The internal address exists on the server as the gateway of an otherwise unused network.
if ! ip -4 -o addr show | grep -q " $INTERNAL_ADDRESS/"; then
    docker network create --subnet "$INTERNAL_SUBNET" --gateway "$INTERNAL_ADDRESS" "$INTERNAL_NETWORK" >/dev/null ||
        fail "could not create $INTERNAL_SUBNET; is it already used on this server?"
fi

remove() { docker rm -f "$1" >/dev/null 2>&1 || true; }

say "Starting the database..."
if ! docker inspect multibasy-postgres >/dev/null 2>&1; then
    POSTGRES_PASSWORD=$POSTGRES_PASSWORD docker run -d --name multibasy-postgres --restart unless-stopped \
        --network "$NETWORK" -e POSTGRES_USER=multibasy -e POSTGRES_DB=multibasy -e POSTGRES_PASSWORD \
        -v "$DATA_DIR/postgres:/var/lib/postgresql/data" "$POSTGRES_IMAGE" >/dev/null
fi
docker start multibasy-postgres >/dev/null
tries=0
until docker exec multibasy-postgres pg_isready -q -h 127.0.0.1 -U multibasy; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || fail "the database did not start; see: docker logs multibasy-postgres"
    sleep 1
done

say "Starting the proxy..."
remove multibasy-traefik
set -- --providers.file.directory=/dynamic --providers.file.watch=true \
    --entrypoints.http.address=:80 --entrypoints.https.address=:443 \
    --certificatesresolvers.letsencrypt.acme.storage=/acme/acme.json \
    --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=http
[ -z "${ACME_EMAIL:-}" ] || set -- "$@" "--certificatesresolvers.letsencrypt.acme.email=$ACME_EMAIL"
docker run -d --name multibasy-traefik --restart unless-stopped --network "$NETWORK" \
    -p 80:80 -p 443:443 \
    -v "$DATA_DIR/traefik/dynamic:/dynamic:ro" -v "$DATA_DIR/traefik/acme:/acme" \
    "$TRAEFIK_IMAGE" "$@" >/dev/null

say "Starting the gateway for Supabase projects..."
gateway=$DATA_DIR/shared/gateway/envoy
if [ ! -f "$gateway/envoy.yaml" ]; then
    cat >"$gateway/envoy.yaml" <<'EOF'
dynamic_resources:
  cds_config:
    path_config_source:
      path: /etc/envoy/cds.yaml
      watched_directory: { path: /etc/envoy }
    resource_api_version: V3
  lds_config:
    path_config_source:
      path: /etc/envoy/lds.yaml
      watched_directory: { path: /etc/envoy }
    resource_api_version: V3
node: { cluster: smbt_shared, id: smbt_shared_node }
admin:
  address:
    pipe:
      path: /run/envoy-admin/admin.sock
      mode: 0600
EOF
    say 'resources: []' >"$gateway/cds.yaml"
    say 'resources: []' >"$gateway/lds.yaml"
    chmod 644 "$gateway"/*.yaml
fi
if ! docker inspect smbt-shared-gateway >/dev/null 2>&1; then
    # All twenty project ports are published now: they cannot be added to a running container.
    docker run -d --name smbt-shared-gateway --restart unless-stopped --user 0:0 --network "$NETWORK" \
        -p "$INTERNAL_ADDRESS:11130-11149:8100-8119" \
        -v "$gateway:/etc/envoy:ro" -v "$DATA_DIR/shared/gateway/admin:/run/envoy-admin" \
        "$ENVOY_IMAGE" --config-path /etc/envoy/envoy.yaml --log-level warn >/dev/null
fi
docker start smbt-shared-gateway >/dev/null

say "Starting the panel..."
remove multibasy-panel
export DATABASE_URL="postgresql://multibasy:$POSTGRES_PASSWORD@multibasy-postgres:5432/multibasy"
export NEXTAUTH_SECRET="$SESSION_SECRET" SHARED_GATEWAY_BASIC_AUTH="$GATEWAY_BASIC_AUTH"
docker run -d --name multibasy-panel --restart unless-stopped --network "$NETWORK" --network-alias panel \
    -e DATABASE_URL -e NEXTAUTH_SECRET -e SHARED_GATEWAY_BASIC_AUTH \
    -e SUPABASE_MULTITENANT_MODE=production -e DATA_PATH="$DATA_DIR" \
    -e AUTH_URL="$PANEL_URL" -e NEXTAUTH_URL="$PANEL_URL" -e APP_URL="$PANEL_URL" -e AUTH_TRUST_HOST=true \
    -e SMBT_PROJECT_DOMAIN="$PROJECT_DOMAIN" -e TRAEFIK_DYNAMIC_PATH="$DATA_DIR/traefik/dynamic" \
    -v "$DATA_DIR:$DATA_DIR" -v /var/run/docker.sock:/var/run/docker.sock \
    "$IMAGE" >/dev/null

tries=0
until docker exec multibasy-panel curl -fsS -o /dev/null http://127.0.0.1:3000/api/health 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 120 ] || fail "the panel did not start; see: docker logs multibasy-panel"
    sleep 1
done

# The proxy picks the panel's address up a few seconds after the panel is ready.
host=${PANEL_URL#https://}
tries=0
until ! command -v curl >/dev/null ||
    [ "$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$host:443:127.0.0.1" "https://$host/api/health")" = 200 ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || fail "the panel does not answer through the proxy; see: docker logs multibasy-traefik"
    sleep 1
done

say ""
say "MultiBasy is running."
say "  Panel:    $PANEL_URL"
say "  Projects: <name>.$PROJECT_DOMAIN (ports 80 and 443 must be reachable)"
say "  Settings and secrets: $ENV_FILE (back this file up)"
say ""
say "Open the panel now and register: the first account becomes the administrator."
say "On a server without a public address the certificate cannot be issued, and the browser will warn."
