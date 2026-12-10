# Authorizing again after `reauthorize_required` (BIZ-67)

## Summary

Biz refuses a grant whose embedded Fyso credential expired with HTTP 401/403 `{"error": "reauthorize_required"}`. Against a fake Biz, the extension's own part of the flow (the project's `GET /login`, Biz's consent, `GET /callback`) already replaces the stored grant and the project works again. Two things around it left a person without a way to finish:

1. **The command named no address.** `biz:check`, `biz:context` (the `ext-biz-context` workflow) and the other commands ended with `Fyso Biz: access_denied (reauthorize_required)` and nothing about where to authorize again.
2. **The address answered a bare 403 in the case where it is needed most.** The agent login lives on `biz.<domain>/login` behind the project's policy (`authorize.caddy`, `project-policy.cjs` `appHost`). The policy reads the access report of the person's own panel session. When Biz also asks that session to authorize again (`reauthorizeRequired`), the report has no capabilities, so `GET biz.<domain>/login` was answered **HTTP 403 by the forward-auth check** (Caddy "Forbidden"), with no redirect and no page. The panel itself handles that state (`GET /` goes to the sign-in page with `reauthorize_required`), the `biz.` host did not.

Fix: the commands print the address, and `GET /login` of `biz.` redirects such a session, or a person with no panel session, to the panel's sign-in (303) and the sign-in returns to that address. Nothing else is opened for that session.

## How it was reproduced

Everything against `tests/helpers/fake-biz.cjs`, extended for this: the MCP route (`/mcp`, `/api/mcp`), `biz.expire(token)` (that token is answered 401, or 403, `{"error": "reauthorize_required"}`), `biz.consent(authorizationUrl)` (the person's consent: a single-use code bound to client, redirect and PKCE challenge, and a fresh grant from the token endpoint) and `fakeBiz.serve()` (the same fake on loopback HTTP, so `node extensions/biz/biz.cjs` runs as its own process).

| Step (base code) | Answer |
|---|---|
| `node extensions/biz/biz.cjs check` and the context read, grant refused with 401, then 403 | exit 1, `Fyso Biz: access_denied (reauthorize_required)`, nothing else |
| `GET /login` on the gateway, consent, `GET /callback` | 302 to the panel page; `oauth.json` holds a new access and refresh token, none of the old grant; `client.json` is the only other file written |
| `check` and the context read afterwards | exit 0 |
| Policy check of `GET biz.<domain>/login` for a person whose panel session Biz asks to authorize again | **403** (`appHost`: `capabilities: []` has no `app:panel`); also 403 for `/callback`, `POST /login` and `/` |

The last row is the failing stage: the HTTP response is the policy's 403 on `biz.<domain>/login`, before the gateway sees the request.

The regression test is `tests/reauthorize-recovery.test.cjs`: the two "regression:" tests (no panel session; a session Biz asks to reauthorize), which walk the real policy, sign-in page, `POST /profile/login`, fake Biz consent, profile callback and the gateway login/callback to `check` and the context read exiting 0. Run on the base code (production files restored, tests kept) it fails at the missing address, and "the agent login only offers the panel sign-in…" fails with `403` where a `303` to `/api/ext/biz/profile/sign-in?error=reauthorize_required` is expected.

## What was ruled out

- **The `/login` and `/callback` flow replacing the grant** (`gateway.cjs`, `auth.cjs` `begin`/`finish`/`save`): the grant file is rewritten whole, without the previous grant's refresh token or `connectedAt`; the cached client registration (`client.json`) is reused and accepted by the fake. State, binding cookie, PKCE verifier and redirect all match. Not the cause.
- **`operation_failed` on the context read.** It is not reproduced for 401 or 403: the command prints `access_denied (reauthorize_required)` (`failureOf`: `access_denied` is in `ERRORS`, the `bizCode` is the body's `error`). `operation_failed` is what `failureOf` answers for an error with neither a known message nor an HTTP status, and nothing on this path produces one. The change makes the message actionable rather than changing its code.
- **A cached MCP session in the panel API** (`api.cjs`): it is retried once on `access_denied` with a fresh read of `oauth.json`, so the panel recovers by itself after the grant is replaced.
- **Installed configuration**: copier answers, `.config/mise/conf.d/ext-biz.toml`, `setup.json`, the person's panel grant (`profile-oauth.json`), `project/bots/team.yaml` and the delivered teams and agents are byte-identical after the recovery (test "recovery keeps the installed configuration and the managed teams and agents").

## Not verifiable here (needs a real Biz)

- Whether Biz's authorization endpoint issues a grant with a fresh embedded Fyso credential when the same client already holds a grant. The panel's explicit reconnect adds `prompt=consent` (`POST /profile/login?consent=1`); the agent login does not, and does not need to against the fake. If a real Biz reissues the stale credential silently, `auth.begin` would need the same parameter; no failure of that kind is known.
- Whether Biz's token endpoint ever answers a refresh with `reauthorize_required` itself. `auth.cjs` `grant` treats only `invalid_grant` and `invalid_client` as a refused grant; anything else is `remote_unavailable`. Not changed.
- The panel's Biz page shows "connected" while the stored grant is dead, so its **Connect** link is hidden until **Disconnect** is used. Not changed here (panel bundle); the command line and the `biz.` host now lead to the login directly.

## What changed

- `extensions/biz/biz.cjs`: `reauthorizeHint(error, env)`; the command's failure handler prints a second line with the login address when the error is `access_denied` with `reauthorize_required` and no personal token is in use. First line, code set and exit code are unchanged.
- `extensions/biz/project-policy.cjs` (`appHost`): `GET /login` on `biz.` goes to the panel sign-in (303) with `return_to=<scheme>://biz.<domain>[:port]/login` both for a person with a gateway user but no profile session (the automatic login) and for a session whose report is `reauthorize_required` (the manual page, with `error=reauthorize_required`). Frozen is checked first; `/callback`, other methods and persons without `action:biz:connect-agent` still get 403, and once the session is renewed the normal check (`app:panel` + `action:biz:connect-agent`) decides the 204.
- `extensions/biz/profile-session.cjs`: the sign-in page's form posts to `/api/ext/biz/profile/login?return_to=<encoded>` when the page URL carries a `return_to` that `returnTarget()` accepts, and `POST /profile/login` passes that target to the sign-in (the `consent` parameter still works), so the callback sends the person back to `biz.<domain>/login` instead of the panel overview. Chromium applies the page's CSP `form-action` to every redirect of that form (login, Biz, callback, `return_to`), so the page also allows the exact origin of a cross-origin `return_to` (`new URL(return_to).origin`, only after `returnTarget()` accepted it, never a wildcard); `tests/reauthorize-browser.test.cjs` drives the button in Chromium (skips without Playwright's Chromium) and fails without it. The navigation path (`/extensions/biz/sign-in`, access API 2) is served by the framework outside this repository; `signInOf` already puts `error` and `return_to` in its query, and the policy test covers both route variants for the no-session case.
- Tests and fake: `tests/reauthorize-recovery.test.cjs`, `tests/helpers/fake-biz.cjs` (`mcp` route, `expire`, `consent`, `strictCodes`, `serve`), `tests/helpers/temp-project.cjs` (`writeAgentGrant`).
