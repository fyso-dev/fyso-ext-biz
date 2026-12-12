# Integration behavior

This repository owns the Biz page, MCP adapter, connection hook and bot profile. The framework provides only generic static-page hosting, panel SDK v1 or later, encrypted secrets, extension processes and routes, Dagu, native Bot Architect and the bots plan/apply workflows. The OAuth login (`auth.cjs`, `gateway.cjs`) and the team import (`team.cjs`) belong to this extension.

## Native business reads

| Surface | MCP read |
|---|---|
| Departments, KPIs, active objectives/KRs | `contexto({departamento_id?})` |
| Requests | `listar_solicitudes({})`, with selected-department filtering |
| Objective plan, palancas and decisions | `vision_objetivo({objetivo_id})`, only when advertised read-only |

The connected server is authoritative. The adapter discovers tools, accepts JSON/SSE transport, disables redirects, requires HTTPS and bounds response size/time. Missing capabilities and denied reads are explicit; measurements retain null vs zero and range thresholds retain both bounds. Failed refreshes clear previous content. Changing department invalidates pending objective reads.

## Bot and connection lifecycle

The framework invokes the connection hook after installation into a running project and on startup once required secrets are configured: `extensions/biz/connect.cjs` on frameworks that run Node hooks (every system, native Windows included), `extensions/biz/connect.sh` (which hands over to it) on older ones. Native Bot Architect owns the guarded create plan/apply, snapshots and project team commit. Biz Partner receives business instructions and root cwd for the native `fyso-biz` MCP, an offered model, ask approval and computer off.

Repeated connections preserve the same owned bot without overwriting customizations. A conflicting unrelated name fails safely. Removing the extension hides its tab and removes slots while retaining its project-owned bot, encrypted secret and runtime data. Delete that bot explicitly through Bot Architect when desired.

With Biz-managed access (`biz_access_organization` set; `biz_access_project` is optional), the hook then delivers the configured system (`managed-teams.cjs`). It reads the teams of the person's departments from Biz (`departamentos_framework`, each team once) when no project is set, or, when `biz_access_project` is set, the project's teams (`proyectos_framework` with `proyecto_id`, the legacy path). It stops without changing anything when Biz answers for another organization or does not list the project, or when the framework lacks `framework/scripts/managed-bots.cjs` (`managed_bots_not_supported`). Team by team it pulls the department package (`exportar_equipo`, the same pull as the panel, Biz wins), records the departments and bots delivered so far as managed by owner `biz` through the framework helper (which replaces that owner's record and commits `project/bots/managed.json`), and applies the proposed team file through `panel-actions.sh plan`/`apply` (`TEAM_B64`, `TEAM_BASE_B64`, the plan's removal revision); the pull is then marked applied in `project/biz-teams.json` and its record flagged `managed`. A team already at Biz's version (`listar_equipos`) is skipped, so rerunning the hook changes nothing, and a failed apply is retried by the next run. Without managed access the hook only provisions Biz Partner.

Creation of a request, authorization, execution, delivery verification and acceptance remain separate Biz decisions. No panel refresh mutates business records. Native bot mutations need an explicit human instruction and Biz authorization.

## Viewer-scoped panel API

The agent connection belongs to one person, but several people sign in to the panel. With Biz-managed access (`biz_access_organization`, no legacy `biz_access_project`), `viewer.cjs` resolves each request to the signed-in person through the gateway's `Remote-User` (the profile cookie is stripped before the extension routes) and their access report (`departments` with the role of each). `api.cjs` then:

- serves `GET /context`, `GET /department` and `GET /objective` only for those departments (`objective` also needs `department` and checks that Biz lists the objective in it) and lists only them in the selector, each with `role` and `write`;
- filters the available work by the request's department and refuses `POST /work` unless the person is Leader or Member in the department (a custom role needs operate level in objectives or agents); a KR or lever anchor must come with its `objective` and belong to it and to the department;
- answers `{"error": "department_not_allowed"}` (HTTP 200, like every other panel error) otherwise.

Unscoped, as before: managed access off, administrators, a report without departments, local callers without `Remote-User` (the desktop app on the private socket). A signed-in person whose session or report cannot be read sees nothing.

`GET /department?department=<id>` adds the department's levers (one `vision_objetivo` per objective, at most 20), its people when Biz offers `listar_personas_departamento` (`{supported:false}` otherwise) and the local bots of the department's Biz teams (from `project/biz-teams.json`; the teams come from the access report or `departamentos_framework`).

## The environment's access, for local callers

`GET /access` on the panel API socket (`/tmp/fyso-ext-biz-<FYSO_HTTP_PORT>.sock`, D79, owner-only) answers whether this environment's own connection still reaches Fyso Business. The desktop app reads it for running environments; through the panel gateway the managed-access policy refuses it like any undeclared route. Each call is live and bounded at 15 seconds: it renews the token when due and never uses a cached MCP session or access report. The answer is `{access, checkedAt}`, plus `error` (a code from `ERRORS`) when `unreachable` and `reason: "reauthorize_required"` when Biz asked to authorize again.

Which connection answers:

- **The agent's connection** (`.data/ext/biz/oauth.json`, scope `mcp`, or `BOT_FYSO_BIZ_TOKEN`) through MCP `initialize`. Biz refuses every MCP request of a person who is not admin and has no departments (`acceso_denegado`). With the legacy project binding (`biz_access_project`), `proyectos_framework` must also list the project.
- **Without it, the managed-access grant** (`profile-oauth.json`, scope `framework_access`, kept by the Setup tab's connect) through the access report of `/oauth/framework-access`.

| `access` | When |
|---|---|
| `connected` | Biz serves the agent (MCP `initialize` succeeds; with a legacy project, Biz lists it), or the access report is neither `frozen` nor `reauthorize_required` |
| `no_access` | Biz refuses with `acceso_denegado` (not admin, no departments), no longer lists the legacy project, or reports `frozen`. An admin must restore it |
| `revoked` | Biz refuses the grant or its renewal (401/403, `invalid_grant`), or the report asks to authorize again (`reason`). The connection was revoked, expired, or the person was deactivated through Biz, which revokes their grants |
| `unreachable` | anything else: network errors, timeouts, 5xx and 429, unknown tools or answers. Never read as lost access |
| `not_connected` | no connection is stored; Biz is not contacted |

This is the person who brought or connected the environment, not whoever is signed in to the panel: a panel session is sealed under that person's browser cookie and cannot be checked without it.

**The agent grant is the administrator's connection, not a person's login.** With Biz-managed access (`biz_access_organization`) nobody shares an account: each person signs in with their own Fyso Biz account ([The person's panel session](#the-persons-panel-session)) and gets the permissions configured in Biz. The one grant of the project (`oauth.json`, connected at `biz.<domain>/login`) is the connection of whoever installs and configures the extension, and a Biz administrator is the only person who can connect or disconnect it (`action:biz:connect-agent`, `action:biz:disconnect-agent`; see [Access by department](#access-by-department)). Everyone else sees the Biz page read-only by their levels, with Connect and Disconnect hidden, and signs in as themselves. In project mode (`biz_access_project`) Biz decides as before: whoever holds `page:extension:biz` may connect the agent.

## People of the Biz project

`people-sync.cjs` mirrors the people Biz assigns to a project into the human-requests people directory. The project is the `biz_people_project` answer (`FYSO_BIZ_PEOPLE_PROJECT`), or `FYSO_BIZ_ACCESS_PROJECT` when that is empty (the answer defaults to `biz_access_project`, so managed installs need nothing new). Only the extension's own Biz connection is used: no framework access API, and the panel login, `panel-access.caddy`, `authorize.caddy`, `mcp-authorize` and the Workflows and feedback pages stay tied to `biz_access_project` alone. Flow, in this order, so that any failed read changes nothing:

1. Biz: `listar_personas_proyecto({proyecto: <people project>})` on the extension's own MCP session (the hook and workflow open one with `biz.token()`, as `managed-teams.cjs` does). The answer must name the same project and list `{id, nombre}` with a non-empty id and name, or the run stops (`project_mismatch`, `unexpected_response`); Biz's `proyecto_desconocido` and `personas_no_disponibles` are reported as such. The tool is not in the bot proxy's `ALLOWED`: bots read people through the directory, and the extension calls Biz directly, not through the proxy.
2. Organization: the person ids are scoped by the organization slug. It is `FYSO_BIZ_ACCESS_ORGANIZATION` when set; otherwise `proyectos_framework({proyecto_id: <people project>})` on the same session, whose answer carries `organizacion`. A missing or invalid slug (`^[a-z0-9][a-z0-9-]{0,62}$`), or a Biz without `proyectos_framework`, stops the run with `organization_unavailable`.
3. Wiki: all `fyso-people/` pages are listed and read through Dagu's REST API (`http://127.0.0.1:$FYSO_DAGU_PORT/api/v1/wiki…`, the API the panel reaches at `/api/dagu/wiki`) with the project's technical Dagu credential (`FYSO_ADMIN_USER`/`FYSO_ADMIN_PASSWORD`, passed by `run-ext.sh` like every `FYSO_*` variable and used the same way by the framework's `dagu-client.cjs`). Writing through Dagu, not the files under `project/wiki/`, keeps Dagu's own wiki handling in charge.
4. Writes: a person's page is `fyso-people/<id>` where `<id>` is sha256(`fyso-biz-person:<organization>:<biz id>`), first 16 bytes, version 4 and variant 10xx, formatted as a UUID (unchanged since v0.5.0, so the same organization and Biz id keep their page). Its content is `{"version":1,"name":<name>,"source":"biz","biz_id":<biz id>}` and a newline; names are one line, trimmed, at most 80 characters. Missing pages are created (`POST /wiki`), pages whose content differs are rewritten (`PATCH`), and pages marked `"source":"biz"` whose person Biz no longer lists are deleted. Pages without that mark, or not valid JSON, are never written, even at a synced id (counted as `conflicts`).

One run at a time (`.data/ext/biz/people-sync.lock`, stale after ten minutes). Each run records `{at, ok, count, created, updated, removed, conflicts}` or `{at, ok:false, error, detail?}` in `.data/ext/biz/people-sync.json` (`detail` is Biz's own error code, such as `acceso_denegado`, when Biz refused; `connection_failed` means Biz could not be reached), keeping the last good count; `GET /status` adds `people_synced`, `people_count` and `people_sync` from it whenever a people project is configured. The connection hook runs the sync whenever a people project is configured, before the managed-access team delivery, and does not fail on it; the `ext-biz-people-sync` workflow and the `biz:people-sync` task (installed when `biz_people_project` or `biz_access_project` is set) run it hourly and on demand; the workflow fails visibly in Dagu and fails visibly in Dagu. Dagu's wiki has no compare-and-swap, so a person edited in the panel at the same moment can lose that edit; the panel shows synced people read-only.

## Agent identity and the bot proxy

One OAuth grant is one Biz agent, `oauth:<clientId>:<tenantUserId>`, named by its nickname in Biz or the registered client name (`Fyso project <slug>`). A request created with `ejecutor: agente` and `agente_destino` set to that name is reserved for this project. Biz offers the agent work cycle over MCP (ADR 0104/0110/0116/0120/0121): `solicitudes_disponibles` (pull only; no push), `tomar_solicitud` (conditional: a second taker gets `ya_tomada`), `registrar_avance` (plan/paso/medicion/actividad; 24 h without a heartbeat releases the request), `subir_evidencia`, `cerrar_solicitud` (`done`/`failed` with a summary) and `soltar_solicitud`.

Biz has no per-tool scope: the same grant could call person-side decision tools (`aprobar_palanca`, `aceptar_entrega`, `autorizar_ejecucion`, …). Bots therefore never receive the grant. `.mcp.json` declares `fyso-biz` as a stdio server, `framework/scripts/run-ext.sh biz -- node extensions/biz/mcp-proxy.cjs`, which:

- answers `initialize` and `ping` itself and relays `tools/list` and `tools/call` to Biz with `biz.token()` (the personal token when set, else the OAuth access token, refreshed under the store's lock);
- reconnects when the credential changes and retries once after a 401/403, which Biz returns before running anything; other failures are not retried, so a call is never executed twice;
- exposes only the tools in `ALLOWED` (one list in `mcp-proxy.cjs`: reads, selected proposals and the work cycle). Others are filtered from `tools/list` and refused on `tools/call` with JSON-RPC error `-32602` without contacting Biz.

Add a tool to `ALLOWED` only when it reads, or when it belongs to the agent's own work on a request.

## Native team import

A downloaded Biz team becomes an OpenMausBot native team in `project/bots/team.yaml`: `teams: [{name, brief: {file: ${FYSO_ROOT}/project/bots/biz/<slug>/brief.md}}]` (the team prompt, given by OpenMausBot to every member), `team: <name>` on each imported bot and one room `{name, team, members}`. No `chief` or `responder` is set. The import owns the team whose brief is its `brief.md`, the room named after that team and the bots whose soul lives under its directory; it never takes over anything else with the same name (`name_conflict`, `team_conflict`).

## Privacy and identity

The project connection token stays in sops/process environment or `.data/ext/biz/`, never URL parameters, workflow params, browser storage, `.mcp.json` or generated page output. The agent's connection (bots, the Biz page's reads) is that one token's scope; with Biz-managed access each person's own permissions come from their own Fyso Biz sign-in, never from that connection, so separate projects are only needed for separate agent credentials. Dagu retains selected business fields under the project's access and retention rules.

The page is trusted installed code on the authenticated project origin, not a separate identity or sandbox. Compiled assets import the shared SDK through native ES modules; source locales/styles remain owned by this repository.

## The person's panel session

With Biz-managed access each person signs in to the panel with Fyso Business (`profile-session.cjs`, OAuth scope `framework_access`, PKCE). The session survives stopping and starting the environment.

- **Storage.** One file per session in `.data/ext/biz/profile/` (600 in a 700 folder), named by sha256 of the session cookie's secret (`profile-store.cjs`). The person's access and refresh tokens, gateway user and Biz subject are sealed with AES-256-GCM under a random per-session key. That key is stored only wrapped under keys derived (HKDF-SHA256) from the cookie's secret and, once issued, from the remote MCP token's digest. Neither secret is written anywhere, so someone who can read the project folder gets ciphertext and expiry times, not tokens. Opening a session needs the person's browser cookie (or remote MCP token) and the framework's web login for the same gateway user.
- **Lifetimes.** The access token lives as long as Biz's `expires_in` says and is renewed with the rotating refresh token 5 minutes before expiry (at half its life when that is shorter). The session and its cookie last at most 30 days from sign-in. Biz ends it sooner by refusing a renewal, or by asking to authorize again (`reauthorize_required`). Older Biz grants can carry the Biz credential's 8-hour expiry, which is not a panel session limit. New grants omit that expiry. A generic HTTP 408 during renewal preserves the session for the next attempt (v0.8.13 and later). Without a refresh token the session ends with its access token, after an hour at most. A session nobody uses for 7 days ends too (idle expiry, whatever its other limits): its grant is revoked at Biz (unless the managed setup keeps it) and the next request signs in again. Use is recorded at most every 10 minutes (memory, and the store file), so the limit is that precise and ordinary requests do not write it. Both limits (30 days absolute, 7 days idle) are constants in `profile-session.cjs` (`SESSION_MAX`, `SESSION_IDLE`).
- **Temporary failures and reauthorization.** A general HTTP failure while renewing, or a temporary failure reading the encrypted record, leaves the stored session available for a later attempt. An explicit OAuth `invalid_grant` or `invalid_client` ends the session. If Biz explicitly requires reauthorization, the gateway offers a manual reconnect at the panel root and denies protected requests until the person reconnects.
- **Sign-in diagnostics.** An authorization callback can fail during the token exchange or while Biz validates the profile. The extension logs the stage and a known error category, without callback URLs or credentials.
- **Rotation and one owner.** One renewal at a time per session; the new refresh token is written (fsync, then rename) before it is used. Biz keeps only a grant's current and previous refresh token, so a grant has one owner. When the session hands its grant to the managed setup (Connect, or signing in again after a paused sync), the saved grant (`profile-oauth.json`) records which session it came from; that session then renews through it under the setup's refresh lock, never hands its own copy over again, and never revokes it.
- **What ends it.** Sign-out (`/api/session/logout`, `/profile/logout`) deletes the record and revokes a grant only the session holds, at the metadata's `revocation_endpoint` (best effort). A refused renewal (a 4xx other than 429 whose OAuth error is `invalid_grant` or `invalid_client`) ends it and the panel shows the sign-in page on its next load. Outages (5xx, 429, any other 4xx such as a 408 without one of those errors, network errors, timeouts) never end a session and never grant anything: the current access token is kept and the policy answers 503 when Biz cannot answer. Biz asking to authorize again (`reauthorize_required`, as the 200 flag or a 401 with that error) stops renewal: the session lasts until its current access token expires, the Setup tab offers **Authorize again** meanwhile, and then the panel shows the sign-in page. A new sign-in by the same person revokes their earlier grants for this installation in Biz, including another browser's session.
- **A failed renewal signs in again.** A renewal Biz refuses drops the session (record included); the next request finds none and the policy sends the person to the automatic login below. Concurrent requests share one renewal per session (single flight), so a rotating refresh token is spent once.
- **Damaged store.** An unreadable or tampered record signs that person out and is deleted. A store that cannot be written keeps sessions in memory until the environment stops. App hosts (omb., dagu.) receive no cookie, so after a restart they find a person's session only once the panel was opened.

`FYSO_BIZ_PROFILE_REFRESH_AHEAD` (seconds, development only) renews that long before expiry, to exercise rotation against a real Biz without waiting an hour.

The panel session's own limits are the two above: 30 days from sign-in (absolute) and 7 days without use (idle). The 8-hour expiry that older Biz grants can carry belongs to the Biz credential: it is when Biz may ask to authorize that credential again (`reauthorize_required`), and it is not when a panel session ends. While Biz accepts renewals, the session keeps renewing past it.

### Upgrading from a release that lost panel sessions

Releases v0.8.6 to v0.8.12 read any HTTP 4xx from the OAuth token endpoint during renewal (except 429) as a refused grant. A gateway timeout (408) or another generic 4xx therefore deleted the person's stored panel session, and the next request sent them to sign in again, well before the 30-day or 7-day limit. v0.8.13 (PR #57) ends a session only on an explicit OAuth `invalid_grant` or `invalid_client`. v0.8.6 is the first release that stored and renewed panel sessions, and v0.8.12 is v0.8.11 plus a sign-in fix, without PR #57.

To check an installation, read `_commit` in the project's `.copier-answers.ext-biz.yml` (Copier records the installed tag there). An installation is affected when it reads `v0.8.6` to `v0.8.12`. From the clean project root, update to v0.8.13 or later. The latest release is the recommended target:

```sh
mise run ext:update biz -- --defaults --vcs-ref v0.8.15
```

Then check that `_commit` reads `v0.8.13` or later.

- A session still on disk (`.data/ext/biz/profile/`) when you upgrade keeps working: the same browser cookie opens it and it renews with its stored refresh token, without a new sign-in.
- Upgrading does not restore a session the old release already deleted. That person signs in to the panel once to create a new session, and its 30-day limit starts then.

### Automatic login

`GET /profile/login` (`/api/ext/biz/profile/login` through the gateway) goes straight to Biz's authorization page: no page to click. It is the same sign-in as the sign-in page's `POST` (PKCE, one-time `state`, the binding cookie of this browser and the gateway's `Remote-User`; the callback is unchanged). The policy's redirect for a person with no panel session (`GET /` on the panel, and on any app host) now points at it. On a framework with access API 2 the redirect goes to its navigation path instead, `/extensions/biz/sign-in?auto=1` (Firefox refuses a cross-site redirect to `/api/*`): with `auto=1`, `GET /profile/sign-in` continues to Biz by itself; a framework route that drops the query shows the page, which still works as before (`POST /profile/login` stays too).

- **`return_to`.** A path of the panel's origin, or an address on the panel's scheme and port at the panel or any `<app>.<domain>` host of the project, brings the person back where they started (the policy sends the app host's own address). Any other value (another site, userinfo, a backslash or control character, the sign-in routes themselves, more than 2048 characters) is ignored and the panel's overview is used. A browser that already holds this gateway user's session is sent to `return_to` without signing in again, which also lets a host that lost track of the session after a restart find it.
- **No redirect loops.** A sign-in that ends without a session (Biz error or denial, an expired or foreign `state`, a failed token exchange, `identity_mismatch`) answers with the sign-in page and the reason (`access_denied` 403, `invalid_state` 400, `sign_in_failed` 502, `identity_mismatch` and `sign_in_refused` 403) instead of redirecting; `/profile/sign-in?error=<code>` shows the page and never continues by itself, even for a web login made with Fyso Business. The person starts again with the button.
- **Consent.** Biz asks for consent on every authorization; the automatic login removes the extra click on our side, not Biz's.

### Identity binding

The panel session must belong to the person the web login signed in. A web login made with Fyso Business (subject as `Remote-User`) is checked by subject, as before. If Biz's userinfo for the `framework_access` token carries an `email` and `Remote-User` looks like an email address (another web provider), they must be equal, case-insensitively: otherwise the sign-in is refused with 403 `identity_mismatch`, no session is opened and the grant just obtained is revoked (best effort). Biz's `framework_access` userinfo has no `email` today, so nothing is compared then and the previous behaviour holds; Biz will add it, and the check starts applying with it (no change here). A local user name that is not an address is never compared.

## Sign in with Fyso Business

With Biz-managed access (`biz_access_organization`, without `panel_publication`) the environment's web login signs people in with Fyso Business, so nobody types a local password to open the panel. It uses Tinyauth's own OAuth support through the framework's provider slot; nothing here is an OAuth server.

**Setup, by the connection hook** (`web-login.cjs`, on install, update and every `up`; idempotent):

- Registers a confidential client in Biz (`/oauth/register`, `client_secret_basic`) for the login's exact callback, `<scheme>://auth.<web_domain>[:port]/api/oauth/callback/fyso-biz`, and stores its id and secret encrypted (`FYSO_AUTH_BIZ_LOGIN_CLIENT_ID`, `FYSO_AUTH_BIZ_LOGIN_SECRET`). The provider fragment (`tinyauth.providers.yaml`) reads both; while either is missing the provider stays pending and only the password login exists. A new address (domain or port) registers a new client. `.data/ext/biz/web-login-client.json` records which address the stored client is for (a fresh `.data` registers again).
- The values are committed (`biz: sign in to this environment with Fyso Business`). On a project whose `secrets.enc.yaml` already has an uncommitted change (the framework's first `up` re-encrypts it for the project key and asks the person to commit it) they are added to that change and left for the person to commit.
- In `project/auth/tinyauth.yaml`, each app without an `oauth` rule gets `oauth: {whitelist: "/.+/", groups: <organization>}`, and `oauth.autoRedirect: fyso-biz` is set unless the project chose a value. An app the project already gave an `oauth` rule is left as is. The change is committed (`biz: let people of the organization sign in with Fyso Business`); with pending edits to that file the hook changes nothing and says so.
- Restarts the login only when something changed (it reads its configuration at start; sessions survive).

**Identity.** Biz's `framework_access` scope is the one every member of the organization can grant (`perfil` is accepted only from a Biz platform account). Its userinfo names the person by `sub` and their `organization`, without an email, so the provider maps `sub` to the login's user and email, and `organization` to its group. `Remote-User` is therefore the person's Biz subject: each person has their own web identity, and app hosts (`forUser`) find that person's own session instead of "the latest sign-in under one web user". The panel header shows `nombre` when Biz sends it in that userinfo; today it shows the subject.

**Who gets in.** Three checks, in order: the login's app rule needs the token's organization to be this one (`groups`), so someone of another organization is refused by the login itself; the panel sign-in then checks the profile token's organization (`identity`) and, for a web login made with Fyso Business, that its subject is the login's user; then the policy (`authorize.caddy`, the access report) decides each request as before. Someone who is not a member of any organization cannot sign in to Biz at all.

**Flow.** Opening the panel: the login shows a short "redirecting" card and sends the browser to Biz; Biz sign-in (skipped with a live Biz session); Biz consent for the web login client; the login's short "continue" page; Biz consent for the panel session client (`/profile/sign-in` starts it by itself when `Remote-User` equals `Remote-Email`, which only this provider produces: a local user's address is `<user>@<domain>`); the panel. Two consents: they are two clients, and Biz asks for consent on every authorization.

**Emergency key.** `auth.<domain>/login` opened directly (without a return address) shows the password form next to the Fyso Business button. A local user then gets the panel's sign-in page and signs in to Biz as before; the policy still needs a Biz session for the panel.

**Fyso desktop app.** The app shows the panel in its own window, which has no Biz session: the person's Biz session (and their SSO) is in their browser. The app signs its window in to the web login with the project's local password (the emergency key above, which the app already reads), then starts the panel session's sign-in with `POST /api/ext/biz/profile/handoff?redirect_uri=http://127.0.0.1:<port>/callback` from that window. The answer is JSON (`url`, `state`) plus the usual binding cookie; the app opens `url` in the person's browser, which signs in to Biz (skipped with a live Biz session) and shows the consent. Biz redirects the browser to the app's one-shot loopback listener (RFC 8252), and the app requests the panel's callback (`/extensions/biz/oauth/callback?state&code`) from its window, which holds the binding cookie and the same gateway user. The callback is the one above: same state, binding, PKCE verifier (kept by the extension, never by the app) and organization checks. The loopback uses its own public client, registered once without a port (`http://127.0.0.1/callback`, `.data/ext/biz/profile-loopback-client.json`), so it never replaces the web callback's client; only `http://127.0.0.1:<1024–65535>/callback` is accepted. The browser that received the code holds neither the binding cookie nor the app's gateway user, so the code is useless there.

**Desktop app: the grant left at creation.** When the app creates an environment from Fyso Business, the same browser tab authorizes the environment's connection (`mcp`, `oauth.json`) and, right after, the person's panel session (`framework_access`), each its own grant with the app's client (Biz rotates refresh tokens, so one grant has one owner). The app leaves the second one in `.data/ext/biz/panel-grant.json` (owner-only), and its panel window claims it with `POST /api/ext/biz/profile/handoff/claim`: the extension removes the file before anything else, accepts it only for this Biz origin and within a day of creation, renews an access token about to expire, and opens the session with the callback's checks (organization, and for a web login made with Fyso Business, the same subject). 204 with the session cookie, or 404 when there is nothing to claim, in which case the app uses the handoff above.

**Remote MCP.** Unchanged. Under managed access the remote MCP accepts only the extension's delegated credential (`/profile/mcp-token`, HTTPS), which now belongs to the person's own web identity. The framework's own OAuth sign-in for `/mcp` (D90/D91) refuses every non-delegated principal here, as before; its login page would also go straight to Fyso Business now.

**Removal.** `ext:remove` drops the provider fragment and restarts the login; Tinyauth then refuses every session of that provider. The app rules and the stored client stay in the project (inert without the provider).

## Native sign-in for remote environments (D113)

Managed access only, on a framework with access API 3 (`framework/panel/access-api.json`). The Fyso shell reaches a remote environment over SSH and cannot use the browser cookie, so it signs in once and then sends `Authorization: Bearer <opaque>`. Older frameworks never import the two slots below and work as before; the person signs in on the panel.

**The helper never holds a Fyso Biz token.** The extension does the code exchange with its own client and gives the helper opaque tokens that exist only in this environment.

- `native-sign-in.caddy` (panel host, outside the web login) routes `GET /.well-known/fyso-native-sign-in`, `POST /extensions/biz/native/token` and `POST /extensions/biz/native/logout` to the extension.
- `bearer.caddy` asks the extension's `/native/check` (`forward_auth`) about a bearer request and copies `Remote-User`, `Remote-Name`, `Remote-Email` and `Remote-Groups`, with the same values the Biz login provider maps (`sub`, `nombre`, `sub`, `organization`). Unknown, expired, revoked or foreign tokens are 401.
- One public OAuth client per environment (`token_endpoint_auth_method: none`, redirect `http://127.0.0.1/callback`, `authorization_code` and `refresh_token`), registered at Biz on first use (`/oauth/register`) and kept in `.data/ext/biz/native-client.json` (0600).

`GET /.well-known/fyso-native-sign-in` answers `{version: 1, issuer, authorization_endpoint, client_id, scope: "framework_access", organization, token_path, logout_path}`. The helper opens `authorization_endpoint` with PKCE S256, `client_id`, `scope`, `organization`, `state` and `redirect_uri=http://127.0.0.1:<port>/callback`, then posts `{code, code_verifier, redirect_uri}` as JSON (at most 4 KB, `Content-Type: application/json`) to `token_path`.

| Request | Answer |
| --- | --- |
| `POST token_path {code, code_verifier, redirect_uri}` | 200 `{access_token, refresh_token, token_type: "Bearer", expires_in: 3600}`; 400 `invalid_request` or `invalid_grant`; 403 `access_denied` (another organization, or not `framework_access`; the Biz grant is revoked); 429; 502 |
| `POST token_path {grant_type: "refresh_token", refresh_token}` | a new pair, the old one spent; 400 `invalid_grant` when it is unknown, ended or Biz refused the grant |
| `POST logout_path` with the bearer | 204; the token and the Biz grant are revoked; 401 when it is not a live token |

`redirect_uri` must be exactly `http://127.0.0.1:<port>/callback`, port 1024-65535. Opaque tokens are 32 random bytes (base64url). Sessions live in `.data/ext/biz/native/`, in the same encrypted store as the panel sessions (`profile-store.cjs`): the file is named by the hash of the access token, the Biz tokens are sealed under keys derived from the opaque access and refresh tokens, and nothing on disk can open a session. The access token lasts an hour, the refresh token 30 days from its last use. Biz tokens are renewed by the extension when a request needs them, and a renewal Biz refuses ends the session. Tokens never reach logs; errors answer a code only.

**Authorization.** `/project-access/check` reads the `Authorization` header the gateway forwards, opens the native session and checks the person against `Remote-User` (a mismatch is 401). It then asks Biz for the capabilities with the person's own Biz token, so the result matches the cookie path. `/profile/access` (`/api/panel-access`) answers the same way for a bearer. The gateway must keep the `Authorization` header through `authorize.caddy` and `panel-access.caddy` and remove it only before proxying to the app.

## Feedback receipt recovery

The extension uses the signed-in person's Biz access token server-side for
feedback. When it has no usable local receipt, it looks up the report with
authenticated `GET /oauth/framework-feedback`, scoped by organization, project
and report ID. A 404 means Biz has no receipt, a 409 means confirmation is
pending, and an unavailable lookup blocks a new submission. An unreadable or
invalid local receipt also blocks submission unless Biz can recover it.

An available receipt can be returned after the local Markdown is archived.
A first submission requires the local Markdown. If GitHub publication is
confirmed but the local cache write fails, reopening the report retries
receipt recovery and storage without another publication request.

## Compatibility and tests

Copier reads `framework/panel/extension-api.json` through native external data. API v1 or later is required before initial installation. The compatibility validator tolerates the empty temporary destination Copier uses to render the previous tagged template during updates; tagged-upgrade tests exercise that path with the real Copier consumer.

See the root [README](../README.md) for current commands, requirements and versioned installation. The initial integration evidence under `artifacts/` is a historical snapshot from before this repository was extracted. Unit tests cover the adapter and bot orchestration; packaging tests cover owned slots, unsupported hosts and native tag-to-tag upgrades.


## Access by department

Contract with Biz (additive; the project-based forms keep working). `GET /oauth/framework-access?organization=<slug>[&project=<uuid>][&capability=<name>]`:

- With `capability`: `{"allowed": boolean}`.
- Without it: `{"capabilities": string[], "admin": boolean, "departments": [{id, name, role: {id, name, custom, levels}, teams: [{id, name}]}], "policy": {"preset": "cuidado|equilibrado|libre|personalizado", "extensions", "mcp_servers", "bots", "read", "write", "shell", "publish", "ai"}}`. Only `capabilities` is required; a non-`string[]` fails closed. Malformed `departments` entries are dropped and an unknown `preset` is shown as `personalizado`; both are display data only.
- Without a project, an old OAuth grant whose identity Biz cannot recover answers HTTP 200 with `{"capabilities": [], "reauthorize_required": true}` (or `{"allowed": false, "reauthorize_required": true}`). The report exposes it as `reauthorizeRequired`; `/api/panel-access` returns `reauthorizeRequired: true` and the **Your departments** tab asks the person to reconnect Fyso Biz instead of showing no departments. The managed-teams delivery skips (`skipped: "reauthorize_required"`) and changes nothing; an unreadable report never blocks it. Administrators and owners get the `libre` preset at its maximum, and people without a stored policy are `equilibrado`.
- `project` is sent only when `biz_access_project` is set. `FYSO_BIZ_ACCESS_ORGANIZATION` alone turns on the panel and MCP policy, the template slots (`authorize.caddy`, `panel-access.caddy`, `mcp-authorize`, the Workflows and feedback pages), the feedback endpoint (`/oauth/framework-feedback`, `project` optional) and the managed-teams delivery. The people sync still needs a project (`biz_people_project`).
- `GET /api/panel-access` (the framework's rewrite to `/profile/access`) returns `capabilities`, `remoteCredentialPath`, `admin`, `departments` and `policy` for the panel's **Your departments** tab.
- Report cache: `project-access.cjs` keeps each person's access report for 30 s (keyed by the sha256 of the profile token, at most 100 entries) and shares one in-flight request among concurrent callers, so a page load makes one Biz call instead of one per request; `can()` is answered from a fresh cached report. Failures are never cached. When Biz fails transiently (5xx or network) a report under 5 minutes old is served instead; HTTP 401/403 and a fresh `reauthorize_required` or `frozen` answer always take effect at once. Login, logout and setup confirm/disconnect drop the entry (`access.invalidate(token)`).

Capability mapping in `project-policy.cjs`: the action capability of each route still decides. When Biz sends a `policy`, `frameworkRequirement()` additionally requires `framework:mcp_servers:catalog` for MCP server management (`action:connectors:manage`). It narrows access and never widens it, so a Biz without policy behaves as before.

Other hosts of the project (`omb.`, `dagu.`, `docs.`, `biz.`, an app's own): `authorize.caddy` runs on every site that imports `fyso_login`, so the policy also decides for them (it used to answer 403 for any host but `panel.`). Allowed iff the person has a live profile session and the access report grants `app:panel` and the host's app capability (matched with `allows()`, so wildcards and derived grants work); any method and path, since those UIs have their own semantics. Frozen: reads only. Host to capability: `omb.` is `app:omb`, `dagu.` is `app:dagu`, and an app file (`framework/apps`, `project/apps/*/app.yaml`, `extensions/*/app.yaml`) whose `url` host is `<sub>.${FYSO_WEB_DOMAIN}` maps `<sub>.` to `app:<id>` (`docs.` is `app:silverbullet`); an app cannot claim `omb`, `dagu`, `panel`, `auth` or `biz`. `biz.` only serves the agent's own Biz login (`GET /login`, `GET /callback`) and needs `action:biz:connect-agent`, which only a Biz administrator holds (refused entirely when frozen); having the Biz page (`page:extension:biz`) is not enough. A session whose report is `reauthorize_required` is sent by `GET /login` (and only that) to the panel's sign-in with `error=reauthorize_required`, the same manual reconnect the panel offers, instead of a 403 with nowhere to go; `biz:check`, `biz:context` and the other commands print this address when the agent grant is the one Biz asks to authorize again. In project mode the report adds `action:biz:connect-agent` for whoever has `page:extension:biz`, as before. Anything else is 403. Session: the profile cookie is `__Host-` (host-only on `panel.`), so these hosts never receive it; the policy takes the most recent live session whose user equals the gateway's `Remote-User` (`profiles.forUser`). That identity is the same trust the panel's cookie check already applies (`session.user === Remote-User`). With no session: 403, and `GET /` redirects to the panel's [automatic login](#automatic-login), asking to come back to that host. If several people sign in under one web user (the local password), the latest sign-in wins on these hosts; with [sign-in with Fyso Business](#sign-in-with-fyso-business) each person has their own web user.

Still needing a framework-core hook (no panel action or gate exists in the extension): `framework:extensions:catalog|any` (extension install and which catalogs), `framework:mcp_servers:any` (catalog vs custom server, the body is not visible to the policy), `framework:bots:create` (creating bots, which shares the `fyso-bots-apply` workflow with pulling Biz teams), `framework:machine:read|write[:ask]`, `framework:shell[:ask]` (agent computer, file and command permissions), `framework:publish` and `framework:ai:standard|high` (model choice and consumption).

### Temporary: department capabilities derived locally

TEMPORARY until Biz sends page/action capabilities. In department mode (no `FYSO_BIZ_ACCESS_PROJECT`) Biz sends `app:panel`, `app:mcp`, `framework:*`, `admin` and `departments[].role.levels` (`objetivos`, `agentes`, `fuentes`, 0 to 2), but not the page and action capabilities the panel and `project-policy.cjs` check. `department-capabilities.cjs` adds them once to the access report (so `/profile/access` and the gateway policy see the same set), keeping Biz's own. Delete the file, and the `expandCapabilities` call in `project-access.cjs`, when Biz sends them.

- Applies only when `app:panel` is granted and the report is not `frozen` or `reauthorize_required`. Project mode is unchanged.
- `admin: true` counts as level 2 in every area. A member gets the highest level of each area across departments (0 none, 1 read, 2 operate):
  - `agentes` 1: bots, skills, observability, workflows list/runs, `workflow:*:read|read-outputs`, wiki read, `page:extension:*`, the Bots, Observability and Apps pages and extension/project apps; 2 adds `workflow:*:run`, wiki write, `action:extension:*` and the Dagu and chat apps.
  - `fuentes` 1: `action:connectors:read` and the Connectors page; 2 adds manage, authorize, test and configure.
  - `objetivos` 1: the `action:biz:read-*` ones; 2 adds `create-work` and `manage-mailboxes`.
  - Everyone with the panel: `action:feedback:submit`, `page:extension:biz` and the Setup page.
  - Biz administrators (`admin: true`) only: `action:biz:connect-agent` (the `biz.` host's agent login) and `action:biz:disconnect-agent` (`POST /api/ext/biz/logout`). Others see the Biz page by their levels, and the panel hides Connect and Disconnect without these. Project mode adds `action:biz:connect-agent` for whoever has `page:extension:biz` (`withLegacyConnectAgent`). The Dagu workflow the panel falls back to on a framework without the direct route (older than D79) is gated by `workflow:ext-biz-team:run`, not by these.
  - `frameworkRequirement()` still narrows on top.
- The gateway matches wildcard grants (`workflow:*:run`, `page:extension:*`, `action:extension:*`; `*` is one `:` segment, a trailing `*` is the rest). The panel matches exactly, so the report also lists the concrete ids it checks (`page:panel:<id>`, `app:<id>`, `page:extension:<ext>`, `workflow:<dag>:run`, `action:extension:<ext>:configure`), read from the project root (the process directory) when the report is fetched: `.copier-answers.ext-*.yml`, `framework/apps`, `project/apps/*/app.yaml`, `extensions/*/app.yaml` and `project/workflows`, `framework/workflows`. `/profile/access` omits the wildcard entries. The list follows installs within the 30 s report cache.
- In department mode `can()` is answered from this report, since Biz does not know the derived capabilities.

## Biz-managed setup (v0.7.0)

Needs Biz's managed-setup endpoints (`GET /oauth/framework-access` with `setup`, `etag`, `recipients_pending`, `frozen`; `/setup`; `/recipient`; `/recipients`, all with `?organization=`) and the framework's Biz transport (`dist:key`, `dist:plan --json`, `dist:add biz`, `dist:update`, `dist:publish`).

- **Credential:** the `framework_access` profile grant. The panel session keeps it only on **Connect** (`profile-oauth.json` under `.data/ext/biz/`, renewable); Cancel and Disconnect delete it. `profile-token.cjs` prints a fresh token for `FYSO_DIST_BIZ_TOKEN_CMD`.
- **Connect:** `/api/ext/biz/profile/setup/{status,preview,confirm,cancel,publish,disconnect}` (`managed-setup.cjs`). `preview` registers the age key and returns the plan and removals; `confirm` takes the digest of what was shown (`preview_changed` if it moved), snapshots, installs, delivers teams and removes.
- **Sync:** `ext-biz-sync` runs `managed-setup.cjs sync`. State is `.data/ext/biz/setup.json`; notices appear in the Setup tab.
- **Freeze:** state `frozen` makes `project-policy.cjs` refuse non-read requests and `mcp-policy.cjs` refuse non-read tools, and removes the delivered secrets (`sops unset`, needs sops 3.9+). Unfrozen when Biz answers `frozen: false`; the setup is then installed once more, so the delivered secrets return when the published version was encrypted for this installation's key. A project that never started commits only before a change (git is its state), as `dist.sh` does.
- **Limits:** "in the setup" is `contents` of `dist:plan --json` (the full sets of the incoming version); with an older framework it falls back to what earlier plans listed as added. Catalog extensions are those that `marketplace.cjs resolve` maps to the installed source; catalog MCP servers are those of `framework/mcp.json`.
- **Several admins:** `dist:publish` exits 3 (`stale_base`) when Biz has a newer version. The panel then offers **Update and merge** (`/profile/setup/merge`: snapshot, `dist:update` merge, publish again); exit 4 (conflict, project unchanged) lists the files from `.data/dist/merge-conflicts.json` and stops. The sync's automatic republish merges once and retries; on a conflict it pauses (`publishPaused`) with a panel notice, and a later manual publish clears it. The admin's edits are never discarded.
- **Exit 5 and conflict resolution:** `dist:publish` exit 5 is `setup_not_installed` (the panel offers the normal connect preview/confirm to install the current setup, then publish). A merge conflict lists each file with Keep mine / Take the published one; **Resolve and merge** runs `dist:update --ours <files> --theirs <files>` and publishes. A successful merge clears a paused auto-republish.
- **Preview before publishing:** `POST /api/ext/biz/profile/setup/publish-preview` runs `mise run -q dist:publish --dry-run --json` (after registering the admin's key) and returns the checked contract (`version`, `base`, `changed`, `files`/`bots` added-modified-removed, `extensions`, `mcp_servers`, `secrets` names, `recipients`, `checks`) plus a `digest`. A failed check (exit 1 with `checks` containing `failed`) is returned as `{blocked: true, error, checks}` with nothing to confirm; exit 3 is `stale_base` (or `setup_not_installed` when the base is `none`); a framework without `--dry-run` or an answer that is not JSON is `framework_update_required`; a JSON that does not match the contract is `unexpected_response`.
- **Publish needs the preview:** `POST .../setup/publish` takes `{version, digest}` (`preview_required` 400 without them). It runs the dry run again and publishes (`dist:publish <version>`) only if `changed`, the version and the digest are the ones shown; otherwise 409 `preview_stale` and the panel shows the new preview. The digest is the sha256 of the validated preview only (keys sorted, without the digest itself): a commit that touches nothing published (a snapshot of memory, a log) does not make it stale, while a change to the version, file lists, bots, extensions, MCP servers, secret names, recipients or framework does. The publish flow commits nothing before the dry run (only "Update and merge" snapshots, and it publishes without a preview), so preview and confirm read the same committed state. "Update and merge" and the automatic republish publish without a preview (the admin asked for the merge; the automatic one only re-encrypts for new recipients).
- **After a publish:** the version printed by `dist:publish` (`published vN (M files) ...`, else `dist:status`) is saved as `version` and `selfPublished`, and a `published` notice is added. Failed commands keep their stderr; notices and the panel show its last 300 characters with secrets redacted (`detail`), and `dist:key` is tried twice.
