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
administration, and tries again at its next start. It moves nothing while anything else is connected
to the old database (an old panel, a script, `psql`), so that no late write is left behind. Once it has switched, it never goes back to the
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

It is also refused while a project has a third-party provider, or when that cannot be read. Remove
every third-party provider first (System administration lists the projects that have one). An older
release does not check these tokens at the gateway, while REST and Storage still hold the issuer's
keys. A release started by hand, without this step, cannot be stopped from doing so.

Going back also removes the master database's point-in-time receiver and sets its log aside.

If you start the older release **without** this step, it runs on the old database as it was at the
update: everything written since then is missing from it (it is still in the master database).

To move forward again, remove `/data/system/return-to-old` and update.

If you went back **without** that step, worked on the old release and update again, the two databases
differ. The panel then does not start; its log says why. Choose, and restart it:

- `touch /data/system/move-again`: copy the old database again. It replaces what the master database
  holds; what was written there after the first move is only in the vault copy.
- `touch /data/system/keep-master-data`: go on with the master database. The changes made on the old
  release are left behind, in the old database.

The release before knows nothing of the master database. Started without that step, its log may
complain that it cannot follow `multibasy-system`; remove that name from `/data/shared/pitr.json` to silence it, and
stop the container `multibasy-system-walreceiver`.

## Checking an update

```sh
sudo python3 system/accept.py --wait-vault 900
```

Reads only, and prints names and counts, never values: every service healthy, no service holding
another's settings, both databases' row counts, a vault copy made after the move, the sign-in page,
who may open the master Studio, and each project's address.

## Backups and restore

The vault holds a physical copy of the whole database, a dump of the panel's schema, the roles, the
stack's secrets and Storage files. Point-in-time recovery is always on. The first copy is made by the
panel itself, a few minutes after the move; the log says so loudly until it has succeeded.

With the panel broken or gone, on the host:

```sh
sudo scripts/restore-master-db.sh                                  # the newest copy
sudo scripts/restore-master-db.sh --at "2026-12-30 14:05:00+00"    # that moment
```

It keeps the present database beside the restored one, under the time of the restore, puts it back if
the restore fails, and never removes what an earlier restore set aside. It needs
`/data/shared/backup-vault.key`: keep a copy of that key elsewhere.

## If `secrets.json` is lost

`/data/system/secrets.json` holds the passwords and keys of the master database; keep a copy of it.
With the database there and the file gone, the next start stops and says so: it does not make new
ones, which would not open the database. Put your copy back, or run the restore script, which puts
back the secrets of the database it restores; then run your usual update or start command.

## Newer images

The stack's images change only with a release. When a release changes the database image, the new
database container first copies the database, before it starts Postgres, to
`/data/system/upgrade/before-<time>`. To go back: check out the release you had, run your usual
update command, then `sudo scripts/restore-master-db.sh --before-upgrade`. It takes the newest copy
made under the image that is running now. **What was written under the newer image is lost** in the
restored database; it stays in the copy the script keeps beside it.

Remove every third-party provider **before** checking out the older release (see above). The script
refuses while one is there, or when the list cannot be read, also with a database too broken to
answer; then restore from the vault without `--before-upgrade`.

Without enough free space for that copy, `install.sh` stops before anything is changed. With Coolify
or plain compose there is no moment to stop at (the old containers are replaced first): the database
starts without a copy, System administration says so, and the last vault copy is the way back.

Only newer images of the same Postgres major version can be taken this way.
