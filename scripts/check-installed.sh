#!/bin/sh
# For CI, after install.sh on a throwaway machine: every service is up and healthy, and the sign-in
# page answers through the proxy.
set -eu
compose() { docker compose --env-file /data/install.env -f /data/docker-compose.yml "$@"; }
tries=0
while :; do
    # system-init writes the configuration and ends; everything else keeps running.
    waiting=$(compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}} {{.Health}}' |
        awk '$1 == "system-init" { if ($2 != "exited" || $3 != 0) print; next } $2 != "running" || ($4 != "" && $4 != "healthy") { print }')
    [ -z "$waiting" ] && break
    tries=$((tries + 1))
    [ "$tries" -lt 90 ] || { echo "not healthy:"; echo "$waiting"; compose logs --tail 40; exit 1; }
    sleep 5
done
compose ps -a --format '{{.Service}} {{.State}} {{.Health}}'
host=$(sed -n 's|^PANEL_URL=https://||p' /data/install.env)
code=$(curl -sk -o /tmp/sign-in.html -w '%{http_code}' --resolve "$host:443:127.0.0.1" "https://$host/auth/login")
echo "sign-in page: $code"
[ "$code" = 200 ]
# The form itself is drawn in the browser: the page must be the panel's, and its sign-in must answer.
grep -q '/_next/static/' /tmp/sign-in.html
curl -sk --resolve "$host:443:127.0.0.1" "https://$host/api/auth/providers" | grep -q '"credentials"'
