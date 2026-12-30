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
- Each call is in the organization's activity log: who, which token, which route. Not the SQL or
  values sent. 120 calls a minute for each token; failed tokens count against their address.
- Organization administrators see the tokens that reach their organization, under its settings,
  and can revoke them.

This first part answers `/v1/profile`, `/v1/organizations` and `/v1/projects`.

Every project also has a **ref**, 20 lowercase letters that never change. Its API answers on
`https://<ref>.<your domain>` as well as on its usual address, because the CLI builds that address
itself. Without a wildcard certificate, the router asks for one more certificate per project.
