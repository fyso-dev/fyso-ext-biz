# Local end-to-end sweep ("barrida local")

Runs the Biz-managed framework setup end to end on your machine, before any deploy, against the **local Biz stack** of fyso-business (`infra/local`, the `feat/stack-local-biz` branch: version ordering past v9, recipients joined by email, a Fyso 401 asking to reauthorize, and the teams-export and agent-catalog routes of fake-fyso): a seeded Biz at `http://localhost:8787` and a fake Fyso instead of the Fyso backend. Nothing calls `fyso.biz` or `api.fyso.dev`.

- the REAL Biz worker (Next.js via OpenNext on workerd) with its own Postgres, started and stopped through the stack's orchestrator;
- two disposable framework projects by default (admin and Ventas), plus a third for Soporte with `--teams`, generated with Copier against that Biz;
- a real headless Chrome (Playwright) driving the real panel UI.

It exists to catch the class of bugs that only show up when the three repos run together: a CSP `form-action` blocking the OAuth redirect, an extension process running with stale env, `/oauth/framework-access` answering 503 to an organization admin, the Setup tab invisible before connecting, a failed preview deleting the profile grant.

## Run

```
export FYSO_BUSINESS_ROOT=<path to fyso-business>        # a checkout with infra/local
scripts/e2e-local/run.sh [--framework-ref REF] [--ext-ref REF] [--fresh] [--reuse] [--keep] [--preflight-only] [--teams] [--workbench]
```

- Stack: if nothing answers at `E2E_BIZ_URL` (default `http://localhost:8787`) the runner starts it (`orquestador.mjs up --background`, `--skip-build` when `.open-next` exists; the very first start builds OpenNext, a few minutes) on Postgres port `E2E_PG_PORT` (default 5467, never the 5457 of `infra/postgres-local`) and stops it at the end (credentials are kept). A stack that was already up is reused and left running. `--fresh` restarts a running stack so the organization has no setup (the sweep publishes `v1`); `--reuse` insists on an existing stack.
- Credentials: read from the stack's `credentials.env` (`E2E_CREDENTIALS_FILE` to point elsewhere), never printed or copied: `propietario` is the admin, `miembro` the member. The old `E2E_BIZ_ADMIN_*`, `E2E_BIZ_ORG_API_KEY` and `~/.config/fyso-e2e` are gone.
- Defaults are the current checkouts: `../agentic-framework` (`E2E_FRAMEWORK_REPO`) and this repository. A `--*-ref` runs that ref from a temporary git worktree. The framework and explicit extension refs use committed templates. With `--teams` and no `--ext-ref`, Copier uses a disposable copy of the working tree’s runtime template, including its compiled panel.
- `--preflight-only` runs just the `@preflight` checks; `--keep` keeps the temp dir with the generated projects.
- `--workbench` prepares the stack and the projects as usual, then opens Playwright's UI mode instead of a headless run: every case is listed (sweep and, with `--teams`, the team matrix), you run all or one, and watch the live browser and each step's timeline. It implies `--keep`; close the window to finish. The UI's timeline records what the browser typed, sign-in passwords of the disposable stack included: it stays on this machine and is never uploaded.
- Browsers: Playwright's cache of this machine is used as is. Nothing is downloaded unless you set `E2E_INSTALL_BROWSERS=1`.

Needs: docker running, `mise`, node, network for Copier and the tools of the generated projects (cached after the first run).

### Output

A pass/fail table at the end. Logs and a copy of each project's `.data/logs` are kept in `~/.local/state/fyso-e2e/<timestamp>/` (`E2E_LOG_ROOT` to move them): `run.log`, one log per phase, `biz-stack.log`, `playwright.json`, failure screenshots, and an HTML report of every case with its steps and durations (`npx playwright show-report ~/.local/state/fyso-e2e/<timestamp>/report`). Login traces are off. The teams phase emits an action-only publication trace after sign-in, with screenshots, network snapshots and sources disabled. With `E2E_SHOTS_DIR` set, the sweep also saves a few PNGs of the panel (admin Setup, publish preview, member preview and apply, frozen member) as evidence; they never show a sign-in form.

### Department publication

Set `FYSO_BUSINESS_ROOT` to the checkout with the local team-publication seed (`feat/local-team-publish` while under development) and `E2E_FRAMEWORK_REPO` to the framework checkout. Start Biz with `npm run local:full:up` in its checkout. The full check then runs with one command:

```sh
scripts/e2e-local/run.sh --reuse --teams
```

Use a disposable local organization. The phase resets fake-fyso, discarding prior test teams and sessions, then obtains fresh per-person OAuth grants. It leaves the existing Docker stack up. In addition to the admin and Ventas projects it creates `e2e-member2` on ports 47650–47669 (`E2E_MEMBER2_PORT_BASE` overrides the base). The teams project runs independently of the sweep result and keeps its 12 cases in publication order. For publication cases, `seed-admin.sh <project-dir> --teams` imports the two-bot fixture, previews its plan and applies it to the admin's running OMB. This timing keeps the department out of the shared setup bundle. Playwright publishes it from the Teams tab. Headless assertions use the extension's real MCP client and the generated projects’ pinned framework. See the [permission matrix](../../docs/testing.md#published-departments-and-permissions).

The nightly and manually dispatched workflow requires `FYSO_BUSINESS_READ_TOKEN` with contents-read access to both dependency repositories. Manual dispatch accepts a Biz ref. CI keeps the phase summary, result table and publication trace. Credential files, grants and generated project state stay outside the artifact.

## What it checks

Phases (`run.sh`): stack up (or reused) and health (OAuth metadata on the local origin, `/login`, fake-fyso); two projects generated (ports `47610..47629` and `47630..47649`, never the 85xx block); stacks up with `mise run up` (only those two projects, started from a clean environment so no other Dagu/OpenMausBot can be reached); then Playwright:

`tests/preflight.spec.ts` (no sign-in): Biz OAuth metadata on the local origin; an unconnected admin reaching Biz automatically after the project's web login; that page's CSP `form-action` allows exactly the local Biz origin (no wildcard); the "Continue" button really reaches Biz (client registered, no CSP violation); the extension API answers behind the panel login.

`tests/sweep.spec.ts`: admin sign-in page -> Biz login -> consent -> back in the panel, Setup tab and its Connect action visible right after that profile sign-in (no agent consent needed); Preview and apply; `/oauth/framework-access` answers 200 (not 503) to the admin with the real token; publish (`v1`, so use `--fresh`); member signs in, the preview warns about the files it would replace, confirm, sync applies (no secret yet: v1 was sealed before the member had a key); the member sees the admin-only connection notice, the fixture obtains a separate agent grant and the managed teams are delivered; Biz lists the member's key and counts the people with access and no key, the admin's sync republishes (`v2`) and the member receives the secret; admin changes the setup, publishes (`v3`), member sync applies it; a failing preview keeps a connected member's grant; the member is deactivated through fake-fyso (`/__admin/users/deactivate`), then the host denies the Biz screen, the authenticated setup status records the revocation, writes are refused and the delivered secret is gone. Cleanup reactivates the member and syncs the local setup.

`tests/zz-sign-in-with-biz.spec.ts` (after the sweep): a member opens the panel in a fresh browser and reaches it, with their departments, through Biz only (no gateway password form, no panel sign-in page). The browser follows local framework authorization redirects automatically and clicks consent when Biz shows it. After fake-fyso removes the member from the organization, the test checks that Biz rejects the login and the project stays inaccessible. Cleanup restores the membership. The sweep's own steps sign in with the local password at `auth.<domain>/login`, as the emergency key does.

### Biz core concepts

The `concepts` Playwright project runs after the sweep, on the projects the sweep left connected (and before `teams`, which registers more agent grants for the same people). It reads the department, OKR, lever, request and shared-context data the local Biz seed carries (`fyso-business` `infra/local/seed/organizacion.json`: Ventas, Operaciones and Soporte; the admin is `propietario`, the member `miembro`, Member in Ventas and read-only in Operaciones). A bot's turn is never run: the specs call the extension's own `dispatch` and `checkin` code with a deterministic stand-in for OpenMausBot, or call the same MCP proxy a bot loads, so no engine is involved.

| Spec | Covers |
| --- | --- |
| `okr-progress.spec.ts` | A1: key result progress in the panel (50% for 80 to 100 at 90, and for a key result that goes down), for the admin and the member |
| `levers.spec.ts` | A2/E2: Work offers only approved recurring levers; a forced single-trigger or unapproved anchor gets Biz's own error; lever detail (state, pending change, learnings, decide-in-Biz link, next round) |
| `departments.spec.ts` | C1: the delivered team briefs list the departments; C3: the member sees Ventas fully and Operaciones read-only, and the extension API refuses writes and any Soporte read; E1: department dashboard; a person with no department sees nothing |
| `dispatch.spec.ts` | requests addressed to the admin's framework reach the bot of their department; the member's framework never receives them; another person's agent is refused as a destination |
| `cross-department.spec.ts` | B3/C4: a request for another department with no destination; who can take it; the read-only member cannot ask for work there |
| `shared-context.spec.ts` | D1-D3: a bot finds only its departments' notes, notes a learning on close, replaces it instead of duplicating, never archives; sharing a wiki page from the Context tab |
| `checkin.spec.ts` | F1: `ext-biz-checkin` hands each due check-in to its department's bot once; the bot proposes and nothing is completed |
| `sweep.spec.ts` | the Department, Work and Context pages open for both people |

Behaviour that depends on Biz features not shipped yet is `test.fixme` with the issue: fyso-dev/fyso-business#661 (personal-token destinations), #662 (department filter of the available requests), #663 (a request with no destination goes only to Members and Leaders of its department), #664 (`listar_personas_departamento`). They show as `FIXME` in the results table and do not fail the run, whereas a `SKIP` (missing credentials) still does with `--teams`.

## Status

The earlier preflight and setup sweep passed its 16 cases against a fresh organization. The current default also includes two Biz-only sign-in cases (18 in total). With `--teams` Playwright discovers 30 cases. The runner reports the execution result separately from test discovery.

Harness notes:

- The disposable projects get no extra mise configuration for the age key: `run.sh` starts them with `SOPS_AGE_KEY_FILE` / `MISE_SOPS_AGE_KEY_FILE` pointing at the project's own key, and the framework's `run-ext.sh` now forwards `SOPS_AGE_KEY_FILE` to extension processes (needs an `agentic-framework` with that change), so the `mise run dist:key|dist:publish` the extension starts can decrypt. A real project keeps its key in the default location and needs nothing.
- The Biz consent button is clicked again until the redirect happens (the page is a Next app that may not be hydrated on the first click).
- `--fresh` only restarts a stack that is up when `--reuse` is not given; to start from a fresh organization with `--reuse`, restart the stack first.
- Biz is the `FYSO_BUSINESS_ROOT` checkout: its `.open-next` build must come from the same sources (`orquestador.mjs up --rebuild` after changing Biz code); a worktree without `node_modules` can take an APFS clone of another checkout's (`cp -cR`, same `package-lock.json`).

## Known gaps of the stack under test

- The 8 h expiry of the embedded credential is Biz's own clock; fake-fyso cannot advance it, so expiry-driven pauses are not covered here (see `tests/contract/`).
- Durable Objects of the separate agendador worker are "not connected": SSE invalidations, schedules and cloud runs do not work. Not needed by the managed setup.
- Plain `http://*.localhost` instead of HTTPS: `Secure` cookies, `__Host-` cookie names and the remote MCP token (HTTPS only) are not covered.
- `scripts/` is not part of the packaged extension (`copier.yml` `_exclude`).
