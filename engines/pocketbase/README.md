# PocketBase engine

One container per project, started on the first request and stopped when idle.

| Part | Job | Docker socket |
|---|---|---|
| `image/` | PocketBase release, checksum verified, non-root | no |
| `router/proxy.mjs` | public side: routes by host name, holds requests while waking, sleeps idle projects | no |
| `router/controller.mjs` | start, stop, inspect of containers labelled `multibasy.engine=pocketbase` | yes, internal network only, no published port |

The proxy reads `routes.json` and needs nothing from the panel, so projects wake while the panel is down:

```json
{ "projects": [ { "container": "name", "hosts": ["name.example.com"], "idleMinutes": 60, "paused": false } ] }
```

`idleMinutes` is 60 when absent; 0 means never sleep.

## New PocketBase release

```sh
node versions.mjs add <x.y.z>   # records its checksum in versions.json
node versions.mjs build <x.y.z>
```

Then set `default` in `versions.json`. Only the default is offered for new projects; keep older
entries while a project still runs them.

## Upgrade and way back

Pause the project (`paused` in `routes.json`), stop it, copy its volume, recreate the container on the
new image, check `/api/health`, unpause. To go back: pause, stop, put the copy back, recreate on the old
image. The copy is what brings the data back; an older release is not expected to read newer data.
A restore follows the same pause first rule.

## Tests

```sh
node --test 'test/*.test.mjs'      # no Docker
node versions.mjs build && node test/docker.integration.mjs   # real Docker, 127.0.0.1:18950
node test/upgrade.integration.mjs  # upgrade with a copy and back, 127.0.0.1:18951
```
