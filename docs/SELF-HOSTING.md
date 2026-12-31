# Self-hosting

Install MultiBasy on your own Linux server with one script.

## What you need

A Linux server with ports 80 and 443 free and reachable. We tested Ubuntu 24.04 with 4 CPUs and 4 GB RAM. Plan 30 GB of free disk or more.

## Install

```bash
git clone https://github.com/multibasy/multibasy.git
sudo multibasy/install.sh
```

## Settings

Give them before the command on the first run, for example `sudo PANEL_DOMAIN=panel.example.com PROJECT_DOMAIN=example.com multibasy/install.sh`. They are kept in `/data/install.env`; a value you add or change there goes in single quotes.

| Setting | Meaning |
|---|---|
| `PROJECT_DOMAIN` | projects get `<name>.<domain>`. Point `*.<domain>` at the server. Default `<server address>.sslip.io` |
| `PANEL_DOMAIN` | the panel's name. Default `panel.<project domain>` |
| `ACME_EMAIL` | for certificate notices |
| `SERVER_ADDRESS` | if the script picks the wrong address |
| `INTERNAL_ADDRESS` | an unused private address for project gateways, if `10.0.2.1` is taken |
| `BACKUP_VAULT_REPOSITORY` | a restic repository for the encrypted vault, with `BACKUP_VAULT_KEY` and `AWS_*` or `B2_*` as it needs |
| `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` (and the `AUTH_GITHUB_` pair) | optional sign-in buttons, see [authentication](authentication.md). May be added to `/data/install.env` later |
| `PLATFORM_SMTP_HOST`, `_PORT`, `_USER`, `_PASS`, `_FROM`, `_SENDER_NAME` | the panel's mail. All but the sender name are needed before people can register by email. In `/data/install.env` write the value in single quotes |
| `PRIVACY_URL` | the address of your privacy page. When set, pages show a small "Privacy" link, sign-in and register included |
| `SUPABASE=no` | only PocketBase projects, no 500 MB download |

`sslip.io` is a public DNS service that answers with the address written in the name. Use your own domain for anything that matters.

The panel is served over HTTPS only. On a server without a public address no certificate can be issued and your browser will warn.

## What gets installed

Containers for the panel, its database, Traefik and the shared gateway. Everything they keep is under `/data`. The panel has the Docker socket, so treat its administrator account like root on the server.

## Networks

Each Supabase project uses two Docker networks. With Docker's default address pools a server can make about 31, so about 12 Supabase projects. When none is free, creating a project says so, and after an upgrade the administration page lists the projects that are still on the older layout.

To get more, add address pools to `/etc/docker/daemon.json` (keep what is already in the file). Choose a range that no network or VPN of yours uses:

```json
{ "default-address-pools": [ { "base": "10.200.0.0/16", "size": 24 } ] }
```

Then restart Docker (`sudo systemctl restart docker`). This stops every container for a moment. Networks that exist keep their addresses. Restart the panel afterwards so that the projects left out are done.

## Back up

By default every copy stays on the server, so copy `/data`, including `/data/install.env`, to another machine. The panel can instead keep its encrypted vault elsewhere (`BACKUP_VAULT_REPOSITORY`); we have tried that only against a test S3 server. See [backups](backups.md).

## Upgrade

From 0.1.x to 0.2.0 the panel moves its data into the master database by itself; read
[master-database.md](master-database.md) first.

```bash
cd multibasy && git pull && sudo ./install.sh
```

If you installed a release (`git clone --branch v0.1.0 ...`), `git pull` does not work, because a release is not a branch. Go to the newer release instead:

```bash
cd multibasy && git fetch --tags && git checkout "$(git tag --sort=-v:refname | head -1)" && sudo ./install.sh
```

We tried this once, from the first version of the installer to the current one, with data in a project of each kind. The data survived and both answered. Take a backup first all the same.

## Remove

First delete every project in the panel, which removes its containers and data. Then:

```bash
sudo docker rm -f multibasy-pb-proxy multibasy-pb-controller smbt-shared-gateway
sudo docker compose -f /data/docker-compose.yml --env-file /data/install.env down
sudo docker network rm multibasy-internal multibasy-pb-front multibasy-pb-ctl
sudo rm -rf /data
```

The last command deletes the panel's database and every backup on the server.

## Coolify

See [the Coolify notes](../deploy/coolify/README.md).
