# Authentication

Three ways in: **email + password**, **Google**, and **GitHub**. The last two are
optional and appear on the sign-in screen only when they are configured.

## Who may register

The panel owner chooses it under **System administration → Who may register**:

| Setting | A stranger who signs up |
|---|---|
| Invited only (default) | is refused |
| Anyone, after approval | gets an account that waits until the owner approves it |
| Anyone | gets an account and an organization, with a project limit (default 2) |

A stranger's address has to be proven first: Google has to report it verified, or, for email and
password, the link the panel mails has to be opened and the same password given there. Email
registration for strangers is therefore offered only when the panel can send mail
(`PLATFORM_SMTP_*`). When a provider proves the address of an account somebody else typed in, that
account's password, links and tokens are removed. A waiting or declined account has no access to
pages, API or Studio. An invitation from somebody who registered themselves does not lift the limit
or the wait.

GitHub does not report verification, so a stranger cannot register with it yet
([specs/017](../specs/017-panel-sign-in/spec.md)).

### Testing it

`tests/signin-walk.mjs` runs every case against a panel with an empty database, with
`tests/signin-stand-in.mjs` in place of Google and the mail server. Start the panel with
`AUTH_GOOGLE_ISSUER=http://127.0.0.1:3112`, `AUTH_GOOGLE_ID=stand-in-client` and any `AUTH_GOOGLE_SECRET`,
`PLATFORM_SMTP_HOST=127.0.0.1`, `PLATFORM_SMTP_PORT=3113`, any `PLATFORM_SMTP_USER` and `_PASS`, `PLATFORM_SMTP_FROM=panel@example.com` and `DOCKER_HOST=tcp://127.0.0.1:1`
(so it cannot touch containers), then run the script with `PANEL` and `PSQL` set, as its first
lines show. Never set `AUTH_GOOGLE_ISSUER` on a real panel.

## While it is "invited only"

Registration is closed after the first (bootstrapping) account. New people arrive
by invitation:

- **Email + password** - someone can only register if a live invitation exists for
  their exact address (`POST /api/auth/register`, which needs the token of the invitation link as `invite`).
- **OAuth** - a Google or GitHub sign-in is **refused unless the address already
  has an account here or holds a live invitation** (`src/lib/oauth.ts`, enforced in
  the `signIn` callback).

This gate is not optional decoration. Without it, a bare OAuth provider would turn
an invite-only panel into a public one: Auth.js and its Prisma adapter create an
account for anyone who completes the provider's flow.

### Why the gate also checks verification

The providers are configured with email-matching account linking enabled, so that
an existing user can sign in with Google or GitHub instead of a password. That is
only safe if the provider vouches for the address - otherwise someone could
register an unverified address equal to a real user's and attach their OAuth
identity to that account.

| Provider | Reports `email_verified`? | How the gate decides |
|---|---|---|
| Google | Yes | `true` required. An explicit `false` is always refused. |
| GitHub | No | Falls back to our own record: the address must exist here *and* be verified in the panel, or carry a live invitation. |

"Not reported" is never treated as "verified".

## Enabling Google

1. **Google Cloud Console** → *APIs & Services* → *OAuth consent screen*. Fill it in
   and publish it (an app in "Testing" only accepts listed test users).
2. *Credentials* → **Create credentials** → *OAuth client ID* → *Web application*.
3. **Authorised redirect URI** - this must match exactly:

   ```
   https://<your-panel-domain>/api/auth/callback/google
   ```

4. Copy the client ID and secret into the panel's environment and restart:

   ```bash
   AUTH_GOOGLE_ID="....apps.googleusercontent.com"
   AUTH_GOOGLE_SECRET="GOCSPX-..."
   ```

That is the whole setup. The "Continue with Google" button appears as soon as both
values are present, and disappears if either is removed.

## Enabling GitHub

Same shape. GitHub → *Settings* → *Developer settings* → *OAuth Apps* →
*New OAuth App*, with the callback URL:

```
https://<your-panel-domain>/api/auth/callback/github
```

```bash
AUTH_GITHUB_ID="..."
AUTH_GITHUB_SECRET="..."
```

## Refusals are explained, not silent

A refused OAuth sign-in redirects back to the sign-in screen with a reason, taken
from a fixed set of codes (`no_email`, `email_unverified`, `invite_only`,
`provider_unverified`) that map to sentences in the login page. The server never
sends free text.

## Password reset

`/auth/forgot-password` issues a single-use, one-hour token; only its sha256 hash is
stored, and redeeming one invalidates every other outstanding token for that
account. The request endpoint answers with one neutral sentence whatever happens, so
it cannot be used to discover which addresses exist.

**While no mail transport is configured** the API returns the link instead of
emailing it, and the screen labels it "shown once". That trades away enumeration
resistance - a link coming back reveals the address exists. Setting `PLATFORM_SMTP_HOST`, `_PORT`,
`_USER`, `_PASS` and `_FROM` flips the response to `delivery: "email"` and stops returning
links, with no other change.

## Known limitation

Sessions are JWTs, so a password reset does **not** sign other devices out. Closing
that needs a session version on the user, tracked in issue #76. The reset screen
says so plainly rather than implying otherwise.
