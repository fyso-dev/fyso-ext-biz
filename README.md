# Fyso Biz extension

Fyso Biz also supports [optional HTTPS panel publication and SSO](docs/panel-publication.md).

Independent Copier extension for the Fyso Agentic Framework: a business-context page, the native Fyso Biz MCP connection, and a dedicated **Biz Partner** bot with OKR/KPI/palanca context.

## Requirements

- A generated Fyso project with **panel extension API v4 or later** (project identity, framework v0.1.5), extension connection hooks and Bot Architect. These framework capabilities are introduced by [framework PR #14](https://github.com/fyso-dev/agentic-framework/pull/14).
- Access to this private repository through your normal GitHub credentials.
- A Fyso Business account. Connect it from the panel (OAuth); a personal MCP token is an optional alternative. The connected account's permissions scope the connection.

Installation refuses an older framework before writing extension slots. Check `framework/panel/extension-api.json` in the generated project.

## Install

```sh
# From the official catalog (latest release tag):
mise run ext:add biz -- --defaults
# Or pin a stable release explicitly:
mise run ext:add gh:fyso-dev/fyso-ext-biz -- --vcs-ref v0.8.15 --defaults

# Then open the panel → Fyso Biz → "Connect to Fyso Business".
mise run biz:status
mise run biz:check
```

Default origin: `https://fyso.biz`. To choose another origin, add `-d biz_url=https://example.org` when installing. A local Biz (`npm run dev:local` in fyso-business) works with `-d biz_url=http://localhost:8787`; HTTP is accepted only for `localhost`/`127.0.0.1`.

## Connect (OAuth)

The extension runs a small login process (`ext-biz-login`, the extension port) behind the environment's sign-in (the Fyso Business session in a managed environment, the web login otherwise) at `http://biz.<web_domain>:<port>`. "Connect to Fyso Business" registers a public OAuth client with Biz (dynamic registration), sends the person to Biz with PKCE (S256), and stores the grant in `.data/ext/biz/oauth.json` (mode 600, never in git). Access tokens last one hour and refresh automatically; Biz rotates refresh tokens. "Disconnect" forgets the grant locally; revoke it in Biz under *Conectar mis agentes*.

OAuth grants call Biz on `/mcp`; a personal `fyb_` token (`BOT_FYSO_BIZ_TOKEN`, optional, through `mise run secrets`) calls `/api/mcp` and takes precedence when set.

## Bots in Fyso Business

The OAuth grant is one **agent** in Biz: `oauth:<clientId>:<user>`, named after the registered client (`Fyso project <slug>`) unless the person gives it a nickname in Biz. Requests addressed to that name are this project's work.

Bots and coding agents load the `fyso-biz` MCP server from `.mcp.json`. It is a local stdio proxy (`extensions/biz/mcp-proxy.cjs`, started through `run-ext.sh`) that forwards to Biz with the project's current credential, refreshing the OAuth token as needed, so no credential is written to `.mcp.json` or given to a bot. Biz has no per-tool scopes, so the proxy enforces an allow-list (`ALLOWED` in `mcp-proxy.cjs`):

- reads: `contexto`, `buscar_contexto`, `como_trabajar_en_fyso`, `explicar_kpi`, `obtener_alineacion`, `vision_objetivo`, `listar_objetivos`, `listar_solicitudes`, `listar_checkins`, `listar_historial_kpi`, `listar_equipos`, `ver_solicitud`, `ver_entrega`, `ver_nota`, `ver_resumen_contexto`, `listar_propuestas_contexto` (the person's own proposals only);
- the request work cycle: `solicitudes_disponibles`, `tomar_solicitud`, `soltar_solicitud`, `registrar_avance`, `subir_evidencia`, `cerrar_solicitud`, `crear_nota`, `reemplazar_nota`.
- proposals: `crear_solicitud`, `guardar_plan_objetivo`. Cloud execution through `crear_solicitud` is blocked because Biz authorizes and queues it immediately.

Every other tool is hidden from `tools/list` and refused on `tools/call` with a JSON-RPC error. Person-side decisions (approving palancas, authorizing execution, accepting deliveries) stay in Biz. Agents find assigned work with `solicitudes_disponibles`. The personal-token path goes through the same proxy and allow-list.

When `project/biz-dispatch.json` enables dispatch, the OAuth connection listens for a Biz wake-up and checks the same MCP list for the original request. The 15-minute Dagu workflow also checks that list. Dispatch waits to reserve a request until the configured recipient can use the required Biz tools. The agent OAuth callback refreshes the existing project-owned native connector's health if it was tested before consent.

A note a bot writes carries the bot's name (`_meta["fyso.biz/bot"]`) next to the person's, on a framework and operating system that can tell which bot a conversation belongs to. Elsewhere the note is written without it.

## Proposals for the shared context

In a Biz that asks for approval, what a bot writes with `crear_nota` or `reemplazar_nota` is a proposal: nobody else reads it until a person approves it in Fyso Business.

- **Bots cannot decide or look ahead.** No tool approves a proposal, and `archivar_nota` stays out of the allow-list. A bot reads its own person's proposals with `listar_propuestas_contexto`; the proxy refuses any `de` other than `mias` with `own_proposals_only`, before Biz is asked, because Biz cannot tell a leader's bot from the leader.
- **The panel shows each person their own.** With Biz-managed access, Fyso Biz → *Context* lists the signed-in person's proposals (state, department, bot, rejection reason, expiry) and links to Fyso Business to decide. They are read with this environment's connection, only after Biz's `identidad` tool says it is the signed-in person's; otherwise the panel answers `environment_of_another`.
- **Sharing from the wiki** has the same check, so nothing is written in another person's name. A Biz without `identidad`, and a project without Biz-managed access, share with the environment's connection as before. The panel says the note is waiting when Biz answers with a proposal, and that it is shared when Biz answers with a note. An unclear answer is never sent again.

## Shared context when a conversation starts

A bot starts each conversation already knowing its person's organization and departments: people, objectives, documents and shared notes, as Biz's `ver_resumen_contexto` summarizes them for that person. No request, skill or scheduled job is involved.

- **How.** The `fyso-biz` proxy answers the engine's `initialize` with that summary in the MCP `instructions`, read live with the environment's connection. It is that person's context, so whoever talks to a bot of this environment reads with that account. Biz decides what the summary says and what fits.
- **Size.** Claude Code cuts instructions at 4,096 characters unless `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` raises it. A framework that sets it to 10,000 and passes it to extensions gets up to 9,500 characters of summary; an older one gets 3,900.
- **When Biz does not answer** (network, HTTP 5xx or 429, or more than 4 seconds) the bot gets the last copy, with a line that gives its date. The copy sits next to the environment's connection, under `.data/ext/biz/context/`, readable only by the user that runs the project. It serves for at most one day: during an outage the copy may still name a department the person has just left.
- **When Biz refuses,** no copy serves. An expired or refused connection, *Disconnect* and a new connection each delete the copy, and `mise run doctor` deletes the ones left over. With a Biz without the tool the bot gets the fixed text of earlier versions.
- **A conversation keeps the summary it started with,** even after the engine restarts: changes in Biz arrive with the next conversation.

The `biz:context-sync` task of earlier versions is gone: bots read live. `mise run doctor` deletes the files it left under `.data/ext/biz/context/`.

## Download an agent team

Panel → Fyso Biz → *Agent teams* lists the teams in the connection's scope (`listar_equipos`). *Download* reads the team's export (`exportar_equipo`, format `fyso-equipo/v1`) and:

1. writes `project/bots/biz/<team>/souls/<agent>.md` (soul and instructions), `brief.md` (the team prompt), `skills/<skill>/SKILL.md` and `source.json` (team id and version), scans them with gitleaks and commits them (`biz: import team <slug> v<version>`);
2. proposes `project/bots/team.yaml` with an OpenMausBot **native team** — a `teams:` entry named after the Biz team whose `brief` is `brief.md`, `team: <name>` on one bot per agent, and one room with the team's name and all its bots — and runs the framework's own `fyso-bots-plan` preview;
3. on *Apply team*, runs `fyso-bots-apply`, which snapshots, applies to OpenMausBot and commits the team file.

Only configuration travels. New bots use the engine of the project's first non-chief bot, `approval: ask` and the team's skills; local changes to model, approval or tools survive a later download. Downloading again updates the bots, the team (found by its brief file, so a rename in Biz follows) and its room in place, removes agents retired in Biz (also from other rooms), keeps comments and unrelated bots and rooms, and refuses to take over a bot, team or room with the same name that did not come from the import. A room's `responder` you add survives while it stays a member. Connectors per agent are not part of the export yet.

The extension contributes its own tab/page through `extensions/biz/pages/overview.yaml` and compiled assets in `extensions/biz/panel/`. It appears only while installed, at `/#/extensions/biz/overview`, using the host's theme/language and optional panel SDK.

After installation and once services are available, its connection hook creates **Biz Partner** through native Bot Architect plan/apply. It uses an offered model, project-root MCP access, business instructions, `ask` approval and computer off. Reconnection reuses the owned bot without overwriting customizations or duplicating it. A collision with an unrelated bot fails safely.

## Publish, synchronize and propose changes to departments

With a framework that supports department templates (D82), the **Teams** tab lists this project's departments (OpenMausBot teams) with their sync state. **Fyso Business is the source of truth**: its teams flow down one way. A department with no Biz team yet is published once (*Publish to Biz*, `publicar_equipo`), which creates the team. After that a local change is never written back: *Send proposal* sends it as a change proposal (`proponer_cambio_equipo`, Biz ADR 0127) and a person accepts or rejects it on Biz. An accepted proposal is a new Biz version that comes down through the normal pull; a rejected one is shown with its reason. The panel reads the decision again every minute while a proposal waits, and on every *Check*.

The brief of a downloaded or managed team ends with a generated, delimited "Fyso Biz departments" section listing the departments the team belongs to (`departamentos_framework`), so its bots anchor Biz reads and writes to one of them. It is added when the team is applied and left out of the digest, the sync state, publications and proposals; a change in the team's departments applies it again.

A department travels as the framework's native package (`omb-team/1`: shared instructions, bots with soul, model, approval and skills, and group chats). `project/biz-teams.json` records, per department and keyed by the Biz team's name, the Biz team id, its version, the package digest at the last publish or pull (for a pull, as the package reads back once applied: OpenMausBot gives a room without a responder its first member), its bots and the last proposal; every change to it is committed. The Biz team id is the department's one identity, and a department downloaded before packages (its `source.json`) is recorded under its Biz team id the first time the sync list is read (`biz: link department …`).

| Local change | New version in Biz | Synchronize |
|---|---|---|
| no | no | in sync |
| no | yes | pull it: review the plan, then apply |
| yes | no | *Send proposal*; then *proposal sent*, *rejected* (with the reason) or, once accepted, pull |
| yes | yes | stops: *Pull from Biz* (local edits stay in git history) or *Propose mine* on the current Biz version |

**The Biz name always wins.** On every sync the record takes the Biz team's current name, with or without a new version. A department renamed locally (found again by its bots) is shown under its Biz name: *Restore* prepares the team file with the Biz name for review and apply, and *Propose* sends the new name as a proposal. Design and the Biz contract: [docs/proposals.md](docs/proposals.md).

**Biz-managed projects.** When the project is installed with Biz-managed access, the connection hook also delivers the teams Biz configured for the project (`proyectos_framework`): each is pulled, its bots are recorded as managed by Biz (`project/bots/managed.json`, framework `managed-bots.cjs` required) and applied through the panel's plan/apply. Rerunning the hook is a no-op while the versions match. In the Teams tab those departments show *managed by Fyso Business*, are never published, and offer proposals only with `workflow:ext-biz-team:run` and pull/restore only with `workflow:fyso-bots-apply:run`. See [docs/integration.md](docs/integration.md#bot-and-connection-lifecycle).

**Access by department.** Managed access needs only `biz_access_organization`. `biz_access_project` is optional and legacy: installs that still set it keep working unchanged, and the extension sends `project` to Biz only when it is set. Without a project, Biz derives the person's capabilities from their role in each department plus their framework-freedom policy (Cuidado, Equilibrado, Libre or Personalizado); organization admins get every capability. The extension reads `capabilities` (required, a `string[]`; anything else fails closed with 503) and, when Biz sends them, `admin`, `departments` and `policy` from `GET /oauth/framework-access`. A Biz that does not send the new fields works as before. The connection hook delivers the teams of the person's departments (`departamentos_framework`, each team once) when no project is set; when `biz_access_project` is set it keeps the legacy `proyectos_framework` path (same teams and errors: `organization_mismatch`, `project_not_assigned`). The panel adds a **Your departments** tab, shown under managed access, listing each department with the person's role and what it allows, and their framework-freedom level; it reads `GET /api/panel-access`, which now also returns `admin`, `departments` and `policy` (display data, never a gate). With a policy present, adding, changing or removing an MCP server also requires `framework:mcp_servers:catalog`. The other policy capabilities (`framework:extensions:*`, `framework:bots:create`, `framework:machine:*`, `framework:shell*`, `framework:publish`, `framework:ai:*`) have no panel action to gate here and need framework-core hooks; see [docs/integration.md](docs/integration.md#access-by-department).

**One sign-in.** Under managed access the environment has one sign-in authority (framework D115, `FYSO_AUTH_MODE=managed`, framework access API 4): this extension's own Fyso Business session. People open the panel and every other host (OpenMausBot, Dagu) with their own Biz account and nothing else; Tinyauth is not involved, and a local session (such as Admin) opens nothing. An environment is either local or Biz-managed, never both. With D113 on access API 3 or later, the Fyso shell also signs in over SSH through a separate public native client and receives opaque, environment-bound bearer tokens; the helper never holds a Biz token. See [one authentication mode](docs/integration.md#one-authentication-mode-per-environment), [sign in with Fyso Business](docs/integration.md#sign-in-with-fyso-business) and [native sign-in](docs/integration.md#native-sign-in-for-remote-environments-d113).

Nothing merges concurrent edits. Credentials, memory and conversations never travel. See the framework's `docs/team-templates.md`.

## People of the Biz project

Set `biz_people_project` to a Fyso Biz project UUID and the people assigned to that project in Fyso Biz become this project's people. It needs only the project's normal Biz connection: it does not turn on Biz-managed access and does not change how anyone signs in to the panel.

```sh
mise run ext:update biz -- --defaults --data biz_people_project=<biz project uuid>
```

With Biz-managed access the answer defaults to `biz_access_project`, so managed installs sync their project without setting it. The extension mirrors the people into the people directory of the [human-requests extension](https://github.com/fyso-dev/fyso-ext-human-requests) (Dagu wiki pages `fyso-people/<uuid>`). Biz is read with `listar_personas_proyecto` on the extension's own session; bots do not get this tool. Each person gets one page `{"version":1,"name":"…","source":"biz","biz_id":"…"}` at a stable UUID derived from the organization slug and the Biz user id. The organization is `biz_access_organization` when managed access sets it, otherwise the `organizacion` Biz reports for the project (`proyectos_framework`); without a valid slug the sync fails (`organization_unavailable`) and changes nothing. The UUIDs are the same as in v0.5.0, so pages already synced are kept. Missing people are created, renamed people updated, and people Biz no longer lists removed. Pages without `"source":"biz"` (people added by hand) are never touched. If Biz or the wiki cannot be read, nothing changes.

The sync runs from the connection hook (install, update and `up`), every hour (`ext-biz-people-sync` workflow) and on demand (`mise run biz:people-sync`, or run the workflow); the workflow and task are installed when `biz_people_project` (or `biz_access_project`) is set. `GET /api/ext/biz/status` reports `people_synced`, `people_count` and `people_sync` (time and error of the last run); the last outcome is kept in `.data/ext/biz/people-sync.json`. Requires a Biz that offers `listar_personas_proyecto` (`people_not_supported` otherwise). See [docs/integration.md](docs/integration.md#people-of-the-biz-project).

## Check-in preparation

The `ext-biz-checkin` workflow (cron `biz_checkin_schedule`, default `0 9 * * 1-5`, local time of the Dagu host) and `mise run biz:checkin` (on demand; `FYSO_BIZ_DEPARTMENT` limits it to one department) ask a bot to prepare the check-ins that are due. Per department in scope it lists the active objectives (`listar_objetivos`) and their check-ins (`listar_checkins`); a check-in is due when it is `vencido`, or `pendiente` with `esperado_en` today or earlier. For each one the department's bot is asked to read `vision_objetivo`, propose to reinforce, cut or keep levers with `guardar_plan_objetivo`, and tell the person, with a link (`<Biz>/objetivos/<id>`) to complete the check-in in Biz. The bot never completes it: `completar_checkin` is not offered by the MCP proxy.

The bot is the department's entry in `project/biz-dispatch.json` (`departments`: Biz department id to bot id) or, without one, the file's single target; a department with no bot is skipped and the reason is kept in `.data/ext/biz/checkin/last-run.json`. The handoff is dispatch's (`openmausbot run --bot` on this project's explicit port, never auto-discovered). Each check-in id is reserved in `.data/ext/biz/checkin/` before it is sent, so it is asked for at most once, even if the send is uncertain; at most 20 prompts go out per run. Dispatch must be enabled (`enabled: true`) for it to run.

## Project identity

With the extension installed, the panel menu gets an **Identity** page (`extensions/biz/pages/identity.yaml`). It edits the project's look: name, accent (a palette or a custom colour), typography, corners, icon and login background. Changes preview live on the panel and are saved through the `ext-biz-brand` workflow, which runs the framework's `brand.cjs` and commits the result. The framework applies the saved identity everywhere (D92); this page only edits it.

The editor is enabled only for a session opened with **Fyso Biz** (the `fyso-biz` login provider, `panel_publication=true`). With a local login the page shows a lock and a button that signs out so the person can sign in again with Fyso Biz.

## Recovering from early panel sign-outs

Check `_commit` in the generated project's `.copier-answers.ext-biz.yml`. On v0.8.6 to v0.8.12 (v0.8.11 included), an HTTP 408 or another generic 4xx while refreshing the panel's OAuth token can delete a renewable session. From the clean project root, run `mise run ext:update biz -- --defaults --vcs-ref v0.8.15` (or any release from v0.8.13 on) and verify that the recorded release is v0.8.13 or later. This assumes the recorded source tracks the official release tags. Details: [Upgrading from a release that lost panel sessions](docs/integration.md#upgrading-from-a-release-that-lost-panel-sessions).

Reopen the panel with the same browser or Desktop profile. An existing session can retry the refresh with its saved grant. If the old extension already deleted the session, sign in to the panel once to create a new one. The 30-day limit runs from sign-in.

## Updates and removal

```sh
mise run ext:update biz -- --defaults
mise run ext:remove biz
```

Copier records the source and tag in `.copier-answers.ext-biz.yml`. Updates follow the framework's normal clean-tree lifecycle. Removal hides the page and deletes extension slots; it preserves the project-owned bot, runtime data and encrypted secret. Delete the bot explicitly through Bot Architect if desired.

## Privacy and behavior

The page reads native Biz context, KPIs, objectives/KRs, objective visions, palancas, requests and teams through the private extension API and Dagu. The Work tab maps each department to the bot that receives its requests (a versioned Dagu workflow), lists a department's requests with their progress and creates requests, for this environment's agent or for the department; see [dispatch](docs/dispatch.md). The Collaboration page consults other people of the organization, shares rooms and hands work over, from each person's own environment; see [collaboration](docs/collaboration.md). Tokens stay in `.data/ext/biz/` or sops, never in browser storage, URLs or workflow parameters. Project gateway users share the connected account's scope.

Bots act in Biz under the project's single agent identity; Biz cannot tell one project bot from another. A bot's approval mode (`ask`) still asks before each MCP call unless the project allows it.

No secrets, organization data or test credentials belong in this repository. The initial integration evidence uses synthetic screenshots; real authenticated reads were checked separately.

## Development

Runtime installs use committed compiled assets and need no frontend build. For authoring, point to a framework checkout/project with API v1 or later and its pinned panel dependencies installed:

```sh
export FYSO_FRAMEWORK_ROOT=/path/to/framework-checkout
mise run build
mise run test
python3 -m unittest discover -s tests -p 'test_packaging.py'
```

The contract tests against a local Biz, the end-to-end sweep and the checklist for production are in [docs/testing.md](docs/testing.md).

The build reuses that framework's pinned TypeScript/Vite tools and SDK types. It emits only extension-owned assets; the browser imports the host SDK as a native ES module. Development files are excluded by Copier.

[Detailed integration behavior](docs/integration.md) · [Initial validation evidence](artifacts/delivery-evidence/initial-integration/README.md).

### Canary branch

`main` is the stable line. `canary` is the rolling integration branch: `main` plus work in progress merged into it by hand, never merged back into `main`; each change reaches `main` only through its own pull request. Environments created by the Fyso Canary desktop app install and update this extension from it (agentic-framework D114). `main` carries only the automation GitHub must find on the default branch: `.github/workflows/canary-sync.yml` (daily at 06:00 UTC, on every push to `main` and on dispatch) checks out `canary`, merges `main` into it with `scripts/canary-sync.sh` from `canary` (`--no-ff`; when only the built panel `extensions/biz/panel` conflicts, it is rebuilt with `scripts/build.cjs` against agentic-framework's `canary`), pushes it, and dispatches `tests.yml` on `canary`, plus `e2e-local.yml` on scheduled and manual runs. Any other conflict pushes nothing and opens or updates the issue "canary: conflict merging main" (label `canary`); resolve it by hand on `canary`. The dispatched runs use `canary`'s workflow files, which open "canary: tests failing" or "canary: e2e failing" when they fail. Each issue closes on the next run without the problem.

## License

Copyright (C) 2026 Fyso.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, version 3 (`AGPL-3.0-only`). It is distributed WITHOUT ANY WARRANTY; see [LICENSE](LICENSE) for the full text.

### Incoming agent email

With a Biz OAuth project connection, open **Biz → Teams → Agent email** and activate email for a local bot. Copy its address from the same row. Activation binds the mailbox to the bot's current thread. The recipient address is generated by Biz and remains stable when reactivated.

With managed project access, grant `action:biz:read-mailboxes` to view addresses and `action:biz:manage-mailboxes` to activate or deactivate them.

The project gateway polls Biz over HTTPS every 30 seconds. Mail received while the project is offline stays pending on Biz. Delivery includes the SMTP sender, subject and decoded message body. Incoming attachments are saved in the project runtime data and delivered as local paths with their original names. The gateway acknowledges the message after OpenMausBot returns a receipt for the selected bot and thread. Retrying the same delivery uses the same native send ID.

To send a text email from an active bot mailbox, pass a JSON object containing `bot`, `to`, `subject` and `text` on stdin to `framework/scripts/run-ext.sh biz -- node extensions/biz/email.cjs`. Biz chooses the From address from the authenticated project's mailbox. If the send is unconfirmed, verify delivery before retrying.

### Signing in to the panel with managed access

There is no shared account: each person signs in with their own Fyso Business account and gets the permissions configured in Biz. A person without a session is sent to Biz and returns to where they started. The encrypted session survives environment restarts, is bound to that Biz subject, and its secure cookie covers every host in a managed environment. It renews with Biz's refresh token; the access token follows Biz's `expires_in`, while the session lasts at most 30 days and ends after 7 days without use. Temporary renewal failures preserve it; an explicit reauthorization refusal shows the reconnect flow. See [the panel session](docs/integration.md#the-persons-panel-session), [automatic login](docs/integration.md#automatic-login), and [temporary failures and reauthorization](docs/integration.md#the-persons-panel-session).
The project's one **agent connection** (`.data/ext/biz/oauth.json`, connected at `biz.<domain>/login`, used by the bots and the Biz page's reads) is not a person's login. It is the connection of whoever installs and configures the extension: only a Biz administrator can connect or disconnect it, and everyone else sees the Biz page read-only by their levels, without those buttons.

### Running managed workflows from the panel

A project with managed access enabled adds a **Workflows** panel page. Grant
`app:panel` and `page:extension:biz` to open it. The page lists only workflow
names in the user's current permissions. For each workflow, grant
`workflow:<name>:run` to submit it, `workflow:<name>:read` to view its status,
and `workflow:<name>:read-outputs` to view outputs from a known run. Grant
workflow execution only when the user can run that workflow with its
supported parameters.

### Human requests with managed access

The [human-requests extension](https://github.com/fyso-dev/fyso-ext-human-requests) needs, besides `app:panel` and `page:extension:human-requests`:

- `action:workflows:list-runs` and `workflow:ext-human-requests-request:read` (and `read-outputs`) to list and open pending requests;
- `workflow:ext-human-requests-request:run` to answer, ask back or resume one (`POST …/human-tasks/…`);
- `action:wiki:read` to read the People directory (Dagu's wiki), and `action:wiki:write` to add or edit people by hand. The policy cannot see which wiki page is requested, so these grant the whole project wiki.

### Report framework issues through Biz

In a Biz-managed project, sign in to Biz and open **Report to Fyso**. Grant
users `app:panel`, `page:extension:biz` and `action:feedback:submit` in their Biz
project access level. Enter the local `fyso_feedback` report path or ID and
select **Review report**. Confirm the displayed ID, remove private information
from the title and content, and select **Send to GitHub**. For a correction,
enter the original report's path or ID in the dedicated field before sending.

The page shows the GitHub receipt after publication. If confirmation or local
receipt storage is pending, use **Review report** with the same ID to check
the status and recover the receipt. See [receipt recovery](docs/integration.md#feedback-receipt-recovery).

Coordinate rollout with the AF merge that
publishes the [AF setup and verification guide](https://github.com/fyso-dev/agentic-framework/blob/main/docs/biz-feedback-delivery.md)
and with availability of the authenticated Biz receipt lookup.

Biz-managed setup (organization setup published in Biz, connect/sync/freeze): see docs/integration.md.
