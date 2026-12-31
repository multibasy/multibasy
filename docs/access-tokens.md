# Access tokens for the official CLI and MCP server

Account, Access tokens. Any person can make one for an organization they belong to, or for one
project of it.

- `sbp_` and 40 hex characters, the form the official CLI accepts. Shown once; only its hash is kept.
- Ends after 30 days unless you choose otherwise, at most a year.
- **Read**: lists and read-only SQL. **Full**: also change, deploy and reveal keys.
- Never more than you may at the moment of the call. Remove a person, change their role, disable
  their account or move a project, and the token stops reaching it.
- No token makes tokens, deletes a project or an organization, or changes members.
- **A read token sees every row of its projects, the auth tables included.**
- The organization's activity log has who, which token and which route, never the SQL or values
  sent: a row for each change and each refusal, and for successful reads one row for each token,
  route and project in an hour, with the count.
- 120 calls a minute for each token; failed tokens count against their address.
- Organization administrators see the tokens that reach their organization, under its settings,
  and can revoke them.

## What answers so far

`/v1/profile`, `/v1/organizations`, `/v1/projects` and, for one project: its keys, storage limit,
database types (`gen types`) and an empty pooler list, so that `link` goes through. A read token is
shown the anon and publishable keys only.

SQL: `supabase db query --linked` and the MCP tools for tables, SQL and migrations. A read token's
SQL runs as the database's read-only role: one statement, 30 seconds, 10,000 rows or 5 MiB, two at
once per project. A full token's runs as `postgres`, 2 minutes.

**No direct database connection.** There is no public database port, so `db push`, `db pull`,
`migration list` and `migration up` do not work. The CLI reports this as
"IPv6 is not supported on your current network"; its advice to run `link` again does not help. Apply migrations with the MCP tool
`apply_migration`; it records them where the CLI would.

**Functions and secrets** (full token): `functions deploy --use-api` (without the flag the CLI
bundles locally, which this server does not take), `secrets set`, `unset` and `list`, and the MCP
server's `deploy_edge_function`. A function starts at `index.ts`; `_shared` files go along; 100 files
or 5 MiB. New secrets apply at once: the functions service restarts.

Whether a function checks the caller's token is **one setting for the whole project**
(`FUNCTIONS_VERIFY_JWT`, off for new projects). A deploy that asks for the other is refused: with a
new project, use `--no-verify-jwt` or switch the setting on first. A new function deployed without
saying counts as asking for the check, as on the hosted platform.

**Logs** (full token): there is no log database. The server answers only the MCP server's own
query per service (`postgres_logs`, `auth_logs`, `storage_logs`, `realtime_logs`, `function_logs`),
with its limit (up to 1,000) and a window of up to 24 hours, from what that service printed. Any
other SQL is refused and the refusal lists the queries that work. No request logs. A project's
Postgres prints only fatal messages, so `postgres_logs` is usually quiet; SQL errors come back to
whoever sent the SQL.

PocketBase projects are not part of `/v1`. The same token reaches them on `/api/platform`: list,
state, logs (full), pause and resume (full), backups (list; full takes one).

Several statements in one `database/query` with a full token run as one transaction: if one fails,
none of them stays. A `commit` or `rollback` written into the query ends that transaction there.

**Connection info** (full personal token only): `GET /api/platform/projects/<ref>/connection` gives a Supabase project's ref, slug, database name, in-container port, the panel's stored status word, the panel version and `token_expires_at`, the calling token's own expiry — no host, password or key. A read token gets 403, no token or a platform token/session 401, and another organization's project or a PocketBase one 404.

## Project refs

Every project has a **ref**, 20 lowercase letters that never change and are never given out again.

The official CLI also builds `https://<ref>.<your domain>` by itself. A project's API answers there
when a wildcard certificate covers the name (`WILDCARD_CERT_DOMAIN`), or when you set
`PROJECT_REF_HOSTS=1`, which asks the certificate issuer for one more certificate per project and so
counts against its weekly limit.

Without it, everything that goes to the panel still works. What the CLI misses: `link` cannot read
the versions of the project's services, `storage` commands against the linked project fail, and the
SSO commands print an address that does not answer.
