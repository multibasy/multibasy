#!/bin/sh
# Installs MultiBasy on a Linux server from this checkout. Run it again on a newer checkout to upgrade.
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
#   INTERNAL_ADDRESS an unused private address for project gateways, if 10.0.2.1 is taken.
#   BACKUP_VAULT_REPOSITORY, BACKUP_VAULT_KEY, AWS_*, B2_*
#                    where the encrypted vault is kept, when not under /data.
#   AUTH_GOOGLE_ID, AUTH_GOOGLE_SECRET, AUTH_GITHUB_ID, AUTH_GITHUB_SECRET
#                    optional "Continue with ..." sign-in; may be added to install.env later.
#   PLATFORM_SMTP_HOST, _PORT, _USER, _PASS, _FROM, _SENDER_NAME
#                    the panel's mail: invitations, password resets, registration by e-mail.
#   PRIVACY_URL      your privacy page; a "Privacy" link appears in the panel when set.
#   SUPABASE=no      skip downloading what Supabase projects are made from (PocketBase only).
set -eu

# The panel works with this path as a fixed one, inside its container and on the host.
DATA_DIR=/data
# Project gateways listen on this address of the server, reachable from containers only.
WANTED_ADDRESS=${INTERNAL_ADDRESS:-10.0.2.1}
INTERNAL_NETWORK=multibasy-internal
# Container, network, database and image names are the panel's internal ones.
NETWORK=supabase-multitenant-network
IMAGE=webboxes/supabase-multitenant:local
ENVOY_IMAGE=envoyproxy/envoy:v1.39.1

# Optional settings handed to the panel as they are. In install.env their values are in single
# quotes, so that any character of a password survives.
PASSTHROUGH='BACKUP_VAULT_REPOSITORY|BACKUP_VAULT_KEY|AWS_[A-Z_]+|B2_[A-Z_]+|AUTH_(GOOGLE|GITHUB)_(ID|SECRET)|PLATFORM_SMTP_[A-Z_]+|PRIVACY_URL|WILDCARD_CERT_DOMAIN|PROJECT_REF_HOSTS'

say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

SOURCE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -f "$SOURCE_DIR/Dockerfile" ] || fail "run this from a clone of the MultiBasy repository"
[ "$(id -u)" = 0 ] || fail "run as root (sudo)"
[ "$(uname -s)" = Linux ] || fail "only Linux is supported"
command -v openssl >/dev/null || fail "openssl is needed"
command -v ip >/dev/null || fail "ip is needed (package iproute2)"

if ! command -v docker >/dev/null; then
    command -v curl >/dev/null || fail "curl is needed to install Docker"
    say "Installing Docker (get.docker.com)..."
    script=$(mktemp)
    curl -fsSL https://get.docker.com -o "$script" && sh "$script" || fail "could not install Docker"
    rm -f "$script"
fi
docker info >/dev/null 2>&1 || fail "Docker is not running"
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is needed"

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
    case ${ACME_EMAIL:-} in *\'*) fail "ACME_EMAIL must not contain a single quote" ;; esac
    given=$(env | sed -nE "s/^($PASSTHROUGH)=.*/\\1/p")
    for name in $given; do
        eval "value=\$$name"
        case $value in *\'*) fail "$name must not contain a single quote" ;; esac
    done
    mkdir -p "$DATA_DIR"
    (
        umask 077
        {
            say "PANEL_URL=$panel_url"
            say "PROJECT_DOMAIN=$project_domain"
            say "INTERNAL_ADDRESS=$WANTED_ADDRESS"
            for name in $given; do
                eval "value=\$$name"
                say "$name='$value'"
            done
            say "ACME_EMAIL='${ACME_EMAIL:-}'"
            say "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
            say "SESSION_SECRET=$(openssl rand -hex 32)"
            # base64 of user:password, the sign-in of every Supabase project's Studio gateway
            say "GATEWAY_BASIC_AUTH=$(printf 'studio:%s' "$(openssl rand -hex 18)" | base64 | tr -d '\n')"
        } >"$ENV_FILE.tmp"
        mv "$ENV_FILE.tmp" "$ENV_FILE"
    )
fi
# shellcheck disable=SC1090
. "$ENV_FILE"
INTERNAL_ADDRESS=${INTERNAL_ADDRESS:-10.0.2.1}
INTERNAL_SUBNET=${INTERNAL_ADDRESS%.*}.0/24

# A release with another database image copies the master database aside before it starts. Without
# room for that, stop here, where the installed release is still running and nothing was changed.
last_image=$(cat "$DATA_DIR/system/upgrade/db-image" 2>/dev/null || true)
if [ -n "$last_image" ] && [ "$last_image" != "$(cat "$SOURCE_DIR/system/db-image")" ]; then
    volume=$(docker volume inspect -f '{{.Mountpoint}}' supabase-multitenant_master_data 2>/dev/null || true)
    if [ -n "$volume" ]; then
        need=$(du -sk "$volume" | awk '{ print $1 }')
        free=$(df -Pk "$DATA_DIR/system" | awk 'NR == 2 { print $4 }')
        [ "$free" -gt $((need * 2 + 1048576)) ] ||
            fail "not enough free space to copy the database before this upgrade; the installed release keeps running, nothing was changed"
    fi
fi

say "Building the panel from $SOURCE_DIR (a few minutes the first time)..."
docker build -q -t "$IMAGE" "$SOURCE_DIR" >/dev/null

mkdir -p "$DATA_DIR/projects" "$DATA_DIR/postgres" "$DATA_DIR/traefik/dynamic" \
    "$DATA_DIR/traefik/acme" "$DATA_DIR/shared/gateway/envoy" "$DATA_DIR/shared/gateway/admin"
chown 101:101 "$DATA_DIR/shared/gateway/admin"
chmod 700 "$DATA_DIR/shared/gateway/admin" "$DATA_DIR/traefik/acme"

if [ "${SUPABASE:-yes}" != no ] && [ ! -d "$DATA_DIR/core/docker" ]; then
    say "Downloading Supabase (about 500 MB)..."
    # What an interrupted download left is removed; the folder appears only when it is complete.
    rm -rf "$DATA_DIR/core" "$DATA_DIR/core.tmp"
    docker run --rm -v "$DATA_DIR:$DATA_DIR" --entrypoint git "$IMAGE" \
        clone -q --depth 1 https://github.com/supabase/supabase "$DATA_DIR/core.tmp" &&
        mv "$DATA_DIR/core.tmp" "$DATA_DIR/core" ||
        fail "could not download Supabase; run the installer again"
fi

# The internal address exists on the server as the gateway of an otherwise unused network.
if ! ip -4 -o addr show | grep -q " $INTERNAL_ADDRESS/"; then
    docker network create --subnet "$INTERNAL_SUBNET" --gateway "$INTERNAL_ADDRESS" "$INTERNAL_NETWORK" >/dev/null ||
        fail "could not create $INTERNAL_SUBNET; is it already used on this server?"
fi

email_flag=
[ -z "${ACME_EMAIL:-}" ] || email_flag="      - --certificatesresolvers.letsencrypt.acme.email=$ACME_EMAIL"

# The optional settings present in the settings file, named for the panel.
passthrough_environment=$(sed -nE "s/^($PASSTHROUGH)=.*/      \\1: \\\${\\1}/p" "$ENV_FILE")

# The master database stack is the one in the repository's compose file, kept beside the generated
# one so that compose commands go on working if the clone is removed. Its panel and old database
# are left out: this script defines its own, and compose would ask for their variables even unused.
# system-init runs the panel's image, built above: its `build` would be looked up beside this file too.
awk '/^  [a-z]/ { skip = /^  (db|panel):/; init = /^  system-init:/ } /^[a-z]/ { skip = 0; init = 0 }
     /^    [a-z]/ { build = init && /^    build:/ } /^  [a-z]|^[a-z]/ { build = 0 } !skip && !build' \
    "$SOURCE_DIR/docker-compose.yml" >"$DATA_DIR/master-compose.yml"
# What that file builds from the repository goes beside it too, replaced on every run so that an update
# never builds from an old copy.
rm -rf "$DATA_DIR/system/rest"
mkdir -p "$DATA_DIR/system"
cp -R "$SOURCE_DIR/system/rest" "$DATA_DIR/system/rest"
MASTER_SERVICES='master-db auth rest imgproxy storage meta realtime functions studio system-gateway'
MASTER_VOLUMES='master_data master_config secrets-db secrets-gateway secrets-auth secrets-rest secrets-realtime secrets-storage secrets-imgproxy secrets-functions secrets-meta secrets-studio secrets-panel'
master_services=$(for name in $MASTER_SERVICES; do
    printf '\n  %s:\n    extends: { file: master-compose.yml, service: %s }\n' "$name" "$name"
done)
master_volumes=$(for name in $MASTER_VOLUMES; do printf '  %s:\n' "$name"; done)

# The secrets stay in the settings file; the compose file only names them.
cat >"$DATA_DIR/docker-compose.yml" <<EOF
name: supabase-multitenant

networks:
  default:
    name: $NETWORK
  master:
  master-private:

volumes:
$master_volumes

services:
  traefik:
    container_name: supabase-multitenant-traefik
    image: traefik:v3.6
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    volumes:
      - $DATA_DIR/traefik/dynamic:/dynamic:ro
      - $DATA_DIR/traefik/acme:/acme
    command:
      - --providers.file.directory=/dynamic
      - --providers.file.watch=true
      - --entrypoints.http.address=:80
      - --entrypoints.https.address=:443
      - --certificatesresolvers.letsencrypt.acme.storage=/acme/acme.json
      - --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=http
$email_flag

  system-init:
    extends: { file: master-compose.yml, service: system-init }
    image: $IMAGE
    pull_policy: never
$master_services

  # The panel's database before 0.2.0: an upgrade copies it into the master database.
  postgres:
    container_name: supabase-multitenant-postgres
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: supabase_multitenant
      POSTGRES_DB: supabase_multitenant
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - \${POSTGRES_DIR:-$DATA_DIR/postgres}:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U supabase_multitenant -h 127.0.0.1"]
      interval: 3s
      retries: 30

  panel:
    container_name: supabase-multitenant-panel
    image: webboxes/supabase-multitenant:local
    pull_policy: never
    restart: unless-stopped
    networks: [default, master, master-private]
    depends_on:
      postgres: { condition: service_healthy }
    environment:
      SUPABASE_MULTITENANT_MODE: production
      DATABASE_URL: postgresql://supabase_multitenant:\${POSTGRES_PASSWORD}@postgres:5432/supabase_multitenant
      NEXTAUTH_SECRET: \${SESSION_SECRET}
      SHARED_GATEWAY_BASIC_AUTH: \${GATEWAY_BASIC_AUTH}
      DATA_PATH: $DATA_DIR
      AUTH_URL: \${PANEL_URL}
      NEXTAUTH_URL: \${PANEL_URL}
      APP_URL: \${PANEL_URL}
      AUTH_TRUST_HOST: "true"
      SMBT_PROJECT_DOMAIN: \${PROJECT_DOMAIN}
$passthrough_environment
      INTERNAL_ADDRESS: $INTERNAL_ADDRESS
      POCKETBASE_PROXY_BIND: $INTERNAL_ADDRESS:11150
      TRAEFIK_DYNAMIC_PATH: $DATA_DIR/traefik/dynamic
    volumes:
      - $DATA_DIR:$DATA_DIR
      - /var/run/docker.sock:/var/run/docker.sock
      - secrets-panel:/secrets:ro
EOF

say "Starting the database, the proxy and the panel..."
compose() { docker compose --env-file "$ENV_FILE" -f "$DATA_DIR/docker-compose.yml" "$@"; }

# The first version of this script named the containers and the database differently. Its database
# is copied, never changed: it stays in $DATA_DIR/postgres until the copy runs and matches.
put_back() {
    docker rm -f supabase-multitenant-postgres >/dev/null 2>&1 || true
    docker start multibasy-postgres multibasy-traefik multibasy-panel >/dev/null 2>&1 || true
    fail "$1; the earlier installation was left as it was, run the installer again"
}
wait_ready() {
    tries=0
    until docker exec "$1" pg_isready -q -h 127.0.0.1 -U "$2"; do
        tries=$((tries + 1))
        [ "$tries" -lt 60 ] || return 1
        sleep 1
    done
}
row_counts() {
    echo "select format('select %L, count(*) from %I.%I', schemaname || '.' || tablename, schemaname, tablename)
          from pg_tables where schemaname not in ('pg_catalog', 'information_schema')
          order by schemaname, tablename \\gexec" |
        docker exec -i "$1" psql -qAt -v ON_ERROR_STOP=1 -U "$2" -d "$2"
}
if docker inspect multibasy-postgres >/dev/null 2>&1; then
    # POSTGRES_DIR is written only once the copy has been checked.
    if [ -z "${POSTGRES_DIR:-}" ]; then
        say "Copying the database of an earlier installation (the original stays in $DATA_DIR/postgres)..."
        export POSTGRES_DIR="$DATA_DIR/postgres-2"
        docker rm -f supabase-multitenant-postgres >/dev/null 2>&1 || true
        rm -rf "$POSTGRES_DIR"
        docker stop multibasy-panel multibasy-traefik >/dev/null 2>&1 || true
        docker start multibasy-postgres >/dev/null && wait_ready multibasy-postgres multibasy ||
            put_back "the old database did not start"
        (umask 077 && docker exec multibasy-postgres pg_dump -U multibasy --no-owner --no-privileges multibasy >"$DATA_DIR/takeover.sql") ||
            put_back "could not read the old database"
        compose up -d --quiet-pull postgres && wait_ready supabase-multitenant-postgres supabase_multitenant ||
            put_back "the new database did not start"
        docker exec -i supabase-multitenant-postgres psql -q -v ON_ERROR_STOP=1 -U supabase_multitenant -d supabase_multitenant <"$DATA_DIR/takeover.sql" >/dev/null ||
            put_back "could not copy the database"
        before=$(row_counts multibasy-postgres multibasy) || put_back "could not count the old rows"
        after=$(row_counts supabase-multitenant-postgres supabase_multitenant) || put_back "could not count the new rows"
        [ -n "$before" ] && [ "$before" = "$after" ] || put_back "the copy does not match the original"
        docker stop multibasy-postgres >/dev/null
        printf "POSTGRES_DIR='%s'\n" "$POSTGRES_DIR" >>"$ENV_FILE"
        rm -f "$DATA_DIR/takeover.sql"
    fi
    docker rm -f multibasy-panel multibasy-traefik multibasy-postgres >/dev/null 2>&1 || true
fi

# --build: without it an image made by an earlier run is used as it is.
compose up -d --build --quiet-pull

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
# One that was made but never started (its ports were taken) would block every later run.
if [ "$(docker inspect -f '{{.State.Status}}' smbt-shared-gateway 2>/dev/null)" = created ]; then
    docker rm smbt-shared-gateway >/dev/null
fi
if ! docker inspect smbt-shared-gateway >/dev/null 2>&1; then
    # All twenty project ports are published now: they cannot be added to a running container.
    docker run -d --name smbt-shared-gateway --restart unless-stopped --user 0:0 --network "$NETWORK" \
        -p "$INTERNAL_ADDRESS:11130-11149:8100-8119" \
        -v "$gateway:/etc/envoy:ro" -v "$DATA_DIR/shared/gateway/admin:/run/envoy-admin" \
        "$ENVOY_IMAGE" --config-path /etc/envoy/envoy.yaml --log-level warn >/dev/null || {
        docker rm -f smbt-shared-gateway >/dev/null 2>&1
        fail "could not start the gateway; is something using $INTERNAL_ADDRESS ports 11130-11149?"
    }
fi
docker start smbt-shared-gateway >/dev/null

tries=0
until docker exec supabase-multitenant-panel curl -fsS -o /dev/null http://127.0.0.1:3000/api/health 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 120 ] || fail "the panel did not start; see: docker logs supabase-multitenant-panel"
    sleep 1
done

# The proxy picks the panel's address up a few seconds after the panel is ready.
host=${PANEL_URL#https://}
tries=0
until ! command -v curl >/dev/null ||
    [ "$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$host:443:127.0.0.1" "https://$host/api/health")" = 200 ]; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || fail "the panel does not answer through the proxy; see: docker logs supabase-multitenant-traefik"
    sleep 1
done

say ""
say "MultiBasy is running."
say "  Panel:    $PANEL_URL"
say "  Projects: <name>.$PROJECT_DOMAIN (ports 80 and 443 must be reachable)"
say "  Settings and secrets: $ENV_FILE and $DATA_DIR/system/secrets.json (back both up)"
say ""
say "Open the panel now and register: the first account becomes the administrator."
say "On a server without a public address the certificate cannot be issued, and the browser will warn."
