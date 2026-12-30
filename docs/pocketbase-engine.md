# PocketBase projects

A PocketBase project is one small container with its own data, made in seconds and asleep when nobody uses it.

## Create

In an organization choose New project, then PocketBase, then a name. The panel shows the admin page, your email as the first administrator and a password. The password is shown once.

The project gets `<name>.<your project domain>`. The first project on a server takes about 20 seconds while the image is built, later ones a few seconds.

## Admin page

The project page has an Open admin page button. It is PocketBase's own admin at `/_/`, where you manage collections, records, files, sign-in methods and mail. PocketBase documents these in its [own documentation](https://ganigeorgiev.com/docs).

## Sleep and wake

A project with no requests for its idle time is stopped and uses no memory. The next request starts it and waits until it answers: under half a second in our tests. An open realtime connection keeps a project awake.

## Idle time

In Project settings choose after 1 minute, 15 minutes, 1 hour, 4 hours or never. The default is 1 hour.

## Backup and restore

A copy is taken every day, and you can take one at any time with Back up now. Taking a copy pauses the project for a few seconds. The Backups page offers Download, Restore and Delete. A restore first copies the current data, and puts it back if the restored data does not start.

Copies stay on the same server. Download the ones you cannot lose. Deleting a project keeps its backup files on the server.

## Upgrade

One PocketBase version is offered, now 0.44.0, pinned with its checksum in `engines/pocketbase/versions.json`. The panel has no upgrade button yet. The engine can upgrade with a copy first and go back if the new version does not start, which our tests run against an older release.

## Custom domain

Set it in Project settings after pointing the name at your server. The generated address keeps working. **Not proven:** we have not run a custom domain from end to end.

## Limits

Each project may use 256 MB of memory, half a CPU and 128 processes. There is no disk limit. Hooks and migration files cannot yet be uploaded from the panel.

## What runs where

| Part | Job | Access |
|---|---|---|
| Project container | PocketBase for one project | its own data volume and network, no access to other projects |
| Wake proxy | receives requests, starts and stops projects | published on one internal address, no Docker access |
| Controller | starts and stops project containers | holds the Docker socket, reachable only by the proxy |
| Panel | creates, backs up and deletes projects | holds the Docker socket |

The proxy and controller keep waking projects while the panel is down, and after a server reboot. More detail: [the engine's own notes](../engines/pocketbase/README.md).
