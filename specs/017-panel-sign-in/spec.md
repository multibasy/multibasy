# 017 Panel sign-in and registration

**Input**: owner's request, 2026-12-30: registering with Google must be simple; GitHub, Claude (Anthropic),
ChatGPT (OpenAI) and SSO come later.
**Scope**: signing in to the panel. Sign-in for the users of a project is a different feature and is not
covered here.
**Status**: story 1 is being built. Stories 2 to 5 are planned. Google and GitHub providers exist in
`src/auth.ts`, for people who already have an account or an invitation.

## Who may register

One setting, changed by the panel owner in the interface. One rule in one place, used by every way in.

| Setting | A stranger who signs up |
|---|---|
| Invited only (default on every installation) | is refused |
| Anyone, after approval | gets an account that waits; no access until the owner approves |
| Anyone | gets an account and an organization at once, with a project limit (default 2) |

Rules that hold in every setting:

- **An address has to be proven** before it gives anything: by the provider (`email_verified`), or by a
  link the panel mails to it. An address somebody only typed proves nothing. Without this, a stranger
  could register another person's address and receive that person's later sign-in.
- So email and password registration without an invitation is offered only when the platform can send
  mail, and the account does nothing until the link is opened.
- An account that was never proven loses its password when a provider proves the address for somebody.
- An invitation opened with its link still works as before and needs no approval.
- A waiting or declined account is refused by the server: pages, API, tokens and Studio.
- "Anyone" is for people you do not know; do not choose it before the network egress rules are in place.

## Story 1: Google (now)

**Person sees**: "Continue with Google" across the top of the sign-in and register pages, "or", then email
and password. After approval mode: one page, "Your account is waiting for approval". The owner sees a list
of waiting accounts with Approve and Decline. An approved person finds an organization with their name,
ready for "New project".

**Operator sets up**: an OAuth client in Google Cloud Console, redirect URI
`https://<panel>/api/auth/callback/google`, then `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET` on the panel.
No keys, no button. Button follows <https://developers.google.com/identity/branding-guidelines>.

**Closes it**: tests with a stand-in for Google (no real keys) for a stranger in each setting, an invited
person, an existing account, an unverified address, a disabled account, a waiting account calling the API
directly, and two sign-ups at once; screenshots of the sign-in page and the waiting page.

## One generic OpenID Connect provider

Claude, ChatGPT and most single sign-on systems speak OpenID Connect with PKCE. Build one provider,
configured with issuer, client id, secret, button text and icon, and use it for stories 3 to 5. It applies
the same rule: a missing `email_verified` means not proven. It must allow the client secret to be sent in
the request body, which Claude requires.

## Story 2: GitHub

**Person sees**: "Continue with GitHub".
**Operator sets up**: a GitHub OAuth app, callback `https://<panel>/api/auth/callback/github`,
`AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET`, scope `user:email`.
**Work**: read `GET /user/emails` and take the primary address only when GitHub marks it `verified`. Today
the panel gets no verification from GitHub and falls back to its own record.
**Closes it**: stand-in tests for verified, unverified and hidden addresses in each setting.
Source: <https://docs.github.com/en/rest/users/emails>.

## Story 3: Claude

**Person sees**: "Continue with Claude".
**Operator sets up**: an OAuth app in the Claude Console (Admin role), confidential client, a secret shown
once, exact HTTPS redirect URI. A new app is in testing: only up to 10 listed test users can sign in.
For anybody else it has to be published, which needs a DNS record on a domain the operator controls and a
review by Anthropic. Each installation registers its own app. An app limited to the operator's own
organization needs no review.
**Facts**: beta; issuer `https://identity.anthropic.com/users`; PKCE S256 required; scopes
`openid email profile`; `email_verified` is `true` or absent; `sub` differs per app. Some Claude
Enterprise members cannot sign in, so every account needs another way in.
**Closes it**: stand-in tests, then a real sign-in by a test user.
Sources (read 2026-12-30): <https://platform.claude.com/docs/en/manage-claude/oauth-apps/sign-in-with-claude>
and its setup, scopes and endpoints pages. Not confirmed: the launch date of the beta.

## Story 4: ChatGPT

**Person sees**: "Continue with ChatGPT".
**Operator sets up**: unknown for this product. The page says sign-in is "currently available to selected
commercial partners through a limited trial"; it describes a separate flow without a secret for
open-source tools.
**Facts**: OpenID Connect with PKCE, scopes `openid profile email`.
**Not confirmed**: how a self-hosted web application registers, the issuer and discovery address, redirect
rules, whether `email_verified` is returned.
**Next step**: the owner decides whether to apply. No build before that.
Source (read 2026-12-30): <https://developers.openai.com/siwc/quickstart>.

## Story 5: SSO per organization

**Person sees**: an organization's members sign in through their company's identity provider.
**Operator sets up**: per organization, issuer, client id and secret, and the email domains it speaks for,
proven by a DNS record. A provider of one organization must never sign somebody into an account or
organization outside it.
**Order**: OpenID Connect first, on the generic provider; SAML after.
**Closes it**: two organizations with two stand-in providers; neither can reach the other.
Related: [013 story 4](../013-ideas-backlog/spec.md), issue #65.
