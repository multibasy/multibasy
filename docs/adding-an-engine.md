# Adding an engine

An engine is one kind of project; the panel talks to every kind through one interface.

The interface is `Engine` in [`src/lib/engines/types.ts`](../src/lib/engines/types.ts). PocketBase, in [`src/lib/engines/pocketbase`](../src/lib/engines/pocketbase), is the smaller of the two to read.

## Steps

1. Add the id to `ENGINE_IDS` in `types.ts`.
2. Write the engine in `src/lib/engines/<id>/` and register it in `src/lib/engines/index.ts`.
3. Keep `available: false` until a person can create, open and delete a project in a browser.

## What the engine must do

| Member | Promise |
|---|---|
| `versions` | the versions offered for new projects |
| `create` | make a running project, or leave nothing behind and throw |
| `start`, `stop` | resume and pause it |
| `delete` | remove its containers, data, routes and row |
| `status` | running, starting, sleeping, paused, stopped or failed |
| `upgrade` | copy first, return to the old version if the new one is not healthy |
| `backup`, `restore` | make and put back a copy recorded as a `ProjectBackup` |
| `logs`, `usage` | recent log lines; CPU, memory and disk |
| `adminUrl`, `connection` | where its own admin is and what a client needs |
| `domainChanged`, `settingsChanged` | apply a custom domain or a changed idle time |

`capabilities` says what a project of this kind can do, such as `sql` or `sleep`. Pages ask for a capability and never test the engine's name.

The caller has already checked permission and holds the project lock. Throw errors with a message a person can act on.

## Isolation

Give each project its own network and volume, limits on memory, CPU and processes, and no access to the Docker socket.
