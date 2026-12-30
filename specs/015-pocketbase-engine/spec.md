# 015 PocketBase engine

**Status**: offered in the panel (`available: true`), run in containers on a test machine, including a
server reboot. Not proven: certificates on a public address with the installer, a custom domain.

## Engine behaviour

- A backup, restore or upgrade closes the project briefly: the proxy is told it is paused, the
  container stops and its files are copied while still. A project that was asleep stays asleep.
- A restore first copies the current files, and puts them back if the restored ones do not start.
- Backup files stay after a project is deleted, as for every project of the platform.

## Decisions (owner, 2026-12-29)

- A project sleeps after 1 hour without requests by default. Settable per project, including never.
- Only the latest PocketBase release is offered for new projects.
- The wake proxy is managed by the panel.

## Security improvement: limit what a project's hooks can reach

**Type**: security, improvement. **State**: open, accepted for now.

**Why**: hooks (`pb_hooks`) are server-side JavaScript with access to commands and the network.
Projects are separated from each other, but outgoing connections from a project container are not
restricted beyond Docker's defaults. The same applies to code run by other engines, so one fix
should cover all of them.

**Until it is fixed**: hooks cannot be uploaded from the panel.

**Independent test**: from a hook in a throwaway project, try to connect to the host and to a
private network address.

**Acceptance**

1. **Given** a running project, **when** its code connects to the host or a private network,
   **then** the connection is refused.
2. **Given** the same project, **when** its code connects to a public address, **then** it succeeds.
3. **Given** a server reboot or a new project, **when** either has happened, **then** the
   restriction is in place without a manual step.
