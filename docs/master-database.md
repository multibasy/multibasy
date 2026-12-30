# The master database

From 0.2.0 the panel keeps its data in a full Supabase stack of its own, started by the compose file
and by `install.sh` before the panel. It is not a project: it cannot be deleted, paused, renamed or
put to sleep from the panel. Sign-in to the panel is unchanged.

## Who can read it

The panel's tables are in schema `multibasy`, which no API key (`anon`, signed-in user,
`service_role`) can reach through REST, GraphQL or Realtime; CI checks this against a running stack
(`system/check-closed.mjs`). The `postgres` role can read schema `multibasy`, so anyone with the
master Studio or the database passwords can read all of the platform's data.

The Studio is opened from System administration, by the platform owner only. No part of the stack has
a public address.

## Updating from 0.1.x

Update as you always do (Coolify deploy, `docker compose up -d --build`, or `install.sh` on the newer
checkout). The new panel copies its data into the master database before it serves anything, compares
row counts, checksums and sequences table by table, and only then switches. The old database is only
read and stays where it is.

If anything goes wrong, the panel keeps running on the old database, says so in System
administration, and tries again at its next start. Once it has switched, it never goes back to the
old database on its own: with the master database down it shows errors.

Measured with 4 GB of memory, with more data than the first installation has: the panel was
unreachable for 13 to 20 seconds, the copy took 4 to 8 seconds, and memory peaked at 2.5 GB.

## Going back to 0.1.x

```sh
touch /data/system/return-to-old     # then restart the panel
```

At its start the panel saves the old database to `/data/system/old-database-before-return.dump`,
copies everything from the master database back into it, compares counts, checksums and sequences in
the same way, and runs on it. Then start the older release. Nothing written since the update is lost.
It is refused, and nothing changes, when the old database holds no tables (its volume is gone).

If you start the older release **without** this step, it runs on the old database as it was at the
update: everything written since then is missing from it (it is still in the master database).

To move forward again, remove `/data/system/return-to-old` and update.

## Backups and restore

The vault holds a physical copy of the whole database, a dump of the panel's schema, the roles, the
stack's secrets and Storage files. Point-in-time recovery is always on.

With the panel broken or gone, on the host:

```sh
sudo scripts/restore-master-db.sh                                  # the newest copy
sudo scripts/restore-master-db.sh --at "2026-12-30 14:05:00+00"    # that moment
```

It keeps the present database beside the restored one, and puts it back if the restore fails. It
needs `/data/shared/backup-vault.key`: keep a copy of that key elsewhere.

## Newer images

The stack's images change only with a release. When a release changes the database image, the
database is first copied to `/data/system/before-upgrade`. To go back: check out the release you had,
and run `sudo scripts/restore-master-db.sh --before-upgrade`.
