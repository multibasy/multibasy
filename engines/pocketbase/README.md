# PocketBase engine

One container per project, started on the first request and stopped when idle.

| Part | Job | Docker socket |
|---|---|---|
| `image/` | PocketBase release, checksum verified, non-root | no |
| `router/proxy.mjs` | public side: routes by host name, holds requests while waking, sleeps idle projects | no |
| `router/controller.mjs` | start, stop, inspect of containers labelled `multibasy.engine=pocketbase` | yes, internal network only, no published port |

The proxy reads `routes.json` and needs nothing from the panel, so projects wake while the panel is down:

```json
{ "routerSecret": "random", "projects": [ { "container": "name", "hosts": ["name.example.com"], "idleMinutes": 60, "paused": false } ] }
```

`idleMinutes` is 60 when absent; 0 means never sleep.

An unknown host gets a 404 and starts nothing. Requests to a sleeping project share one start, and at most
`MAX_CONCURRENT_STARTS` (4) projects start at once; this limits the rate of waking, not how many end up awake.

## In the panel

`src/lib/engines/pocketbase` creates the containers and writes the proxy's routes from the database.
`reconcile()` at panel start replaces the proxy and controller when their code changed.

| Setting | Default |
|---|---|
| `POCKETBASE_PROXY_BIND` | `10.0.2.1:11150` in production, `127.0.0.1:11150` otherwise |
| `POCKETBASE_PREFIX` | `multibasy-pb`, the start of the shared container and network names |
| `SMBT_PROJECT_DOMAIN` | the parent of the panel's host; `<name>.localhost` without one |

`DATABASE_URL=<throwaway> POCKETBASE_INTEGRATION=1 npx vitest run tests/pocketbase-engine` runs the
whole contract against real Docker.

## Where it listens

Published on the router's host-side address only, never on every address, and on a network of its own
(not the panel's): `-p 10.0.2.1:11150:8090`. Before a real project uses it, check on the server that
`ss -ltn` shows that port on `10.0.2.1` only, and from another machine that the public and the LAN
address refuse it or time out.

Any container on the host can reach that address past the router, and all connections arrive from the
same gateway address. So each project's router file adds the secret header, and only then are forwarded
addresses believed:

```yaml
middlewares:
  name-router:
    headers:
      customRequestHeaders:
        X-Multibasy-Router: "<routerSecret>"
```

Without it, `X-Forwarded-*`, `X-Real-IP` and `Forwarded` are replaced with the connection's own address.
PocketBase should be told to read the visitor address from `X-Real-IP`.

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
A restore follows the same pause first rule. The proxy never wakes or stops a paused project.

## Tests

```sh
node --test 'test/*.test.mjs'      # no Docker
node versions.mjs build && node test/docker.integration.mjs   # real Docker, 127.0.0.1:18950
node test/upgrade.integration.mjs  # upgrade with a copy and back, 127.0.0.1:18951
```
