# How to test the Biz extension

This is the runbook: what to run, in which order, and what a pass looks like. The reasoning behind the tiers, the regressions they guard and the known gaps are in the [testing plan](testing-plan.md).

| Tier | Needs | Time | Run it when |
|---|---|---|---|
| 1. Unit and panel | Node and mise | about 1 minute | Every change. CI runs it on every pull request. |
| 2. Contract | Docker and a `fyso-business` checkout | about 5 minutes | A change touches what the extension sends to or reads from Biz. |
| 3. End-to-end sweep | Docker, `fyso-business` and `agentic-framework` checkouts | about 10 minutes | Before any release that touches sign-in, setup, publishing or teams. |
| 4. Production checklist | A test organization in Fyso Business | manual | After a release of the extension, the framework or Biz. |

## 1. Unit and panel tests

```bash
mise run test                                   # node:test, no network
mise exec -- node scripts/check-coverage.cjs    # fails under 85% on the four critical modules, 70% elsewhere
npm ci && npm run test:panel                    # panel screens (Vitest)
python3 -m unittest discover -s tests -p 'test_packaging.py'   # needs Python 3.11 or later
```

A test that touches the network, the real home directory or a real `mise` fails by design: `tests/isolation-preload.cjs` is loaded into every test process.

## 2. Contract tests against a local Biz

The local Biz lives in `fyso-business` (`infra/local`). It is seeded, needs no internet and never talks to the real Fyso.

```bash
# in fyso-business
npm run local:full:up      # Postgres, migrations, seed, fake Fyso and Biz; a few minutes the first time
npm run local:smoke        # sign-in, OAuth and access reports

# in this repository
cp .env.local-biz.example .env.local-biz   # set BIZ_CONTRACT_CREDENTIALS to <fyso-business>/.data/local/credentials.env
set -a; . ./.env.local-biz; set +a
npm run test:contract
```

Pass: every contract test passes and none is skipped. Without `BIZ_CONTRACT_URL` the suite skips itself, so a run with skips proves nothing.

The stack's people and passwords are generated per stack in `.data/local/credentials.env` of the Biz checkout. Never commit or paste that file.

```bash
# in fyso-business, when done
npm run local:full:down
```

## 3. End-to-end sweep

Two disposable framework projects (an admin's and a member's) and a real browser, against the same local Biz.

```bash
export FYSO_BUSINESS_ROOT=<path to fyso-business>
export E2E_FRAMEWORK_REPO=<path to agentic-framework>
scripts/e2e-local/run.sh --fresh
```

The default suite has 68 tests: 63 pass and 5 are `test.fixme` for Biz features not shipped yet (reported as `FIXME`). Look for Playwright’s pass count and the final `OVERALL: PASS`.

- `--fresh` restarts the stack so the organization has no published setup. Use it for a result you intend to rely on.
- `--reuse` uses a stack that is already up and never stops it.
- `--keep` keeps the generated project directories after shutting down their processes.
- `--preflight-only` runs only the checks before connecting.

Logs, screenshots and Playwright traces are described in [`scripts/e2e-local/README.md`](../scripts/e2e-local/README.md).

### Published departments and permissions

With the seeded Docker stack running and both checkout variables above set, run:

```bash
scripts/e2e-local/run.sh --reuse --teams
```

The Biz checkout must include fake-fyso record creation and the local `miembro2`/Soporte seed. The runner checks the required credentials, provisions three independent port blocks and runs the 12 serial team cases in a separate Playwright project. Its own setup resets fake-fyso and obtains fresh grants for the admin, Ventas and Soporte. A failure among the 18 preflight, setup and sign-in cases still allows the teams project to run. A complete run reports **30 passed** and **OVERALL: PASS** when Biz includes the optional lead seed, proposal enforcement and version-aware access etags. The setup sweep uses the organization's current setup version as its starting point in this mode. The new team itself must always start at version 1.

| Persona | Evidence checked |
|---|---|
| `propietario` (admin) | Publishes **Soporte E2E** to Biz department **Soporte** (d4) through the Teams picker. The Biz export and local record match the running OMB export by digest and canonical content, including two distinct souls and skill files, models, approvals, computer settings, brief and room membership. A second publish returns `linked_to_biz`. |
| `miembro2` (Soporte) | Lists the team in d4 and receives it via managed plan/apply. The applied export and record match the expected package. Both bots are declared and managed. The panel displays managed ownership and disabled actions. Biz denies an update to the existing team with `acceso_denegado`. |
| `propietario` (publish validation) | Unit tests (`tests/teams-sync.test.cjs`): a synthetic secret in an exported skill blocks publication with `secret_detected` before anything reaches Biz. Not in the e2e: the framework already refuses the key when the department is imported or applied (gitleaks on both paths), so a live project cannot carry one into OpenMausBot without bypassing those scans. |
| `miembro2` (local name collision) | A local **Soporte E2E** with bot **Mío** produces `name_taken`. The local export and bot remain intact. |
| `lider` (Soporte d4) | Direct v2 publication returns `propuesta_requerida`. The lead proposes, the admin accepts, and `ext-biz-sync` applies the accepted digest. The case skips if the Biz seed lacks `lider` credentials. |
| `miembro2` (moves to Ventas) | Editing the person’s preferences removes d4 from access. `ext-biz-sync` records the withdrawal and removes the delivered bots from the declaration and running OMB. Cleanup restores the preferences. |
| `miembro` (Ventas) | Sees and retains Equipo Ventas and Equipo Transversal. Soporte is absent from delivery and exporting its ID returns `not_found`. |
| `sinacceso` | The profile sign-in works and its access report is frozen with no capabilities. Biz refuses the agent (MCP) consent with HTTP 403, so no MCP token is ever issued. |
| `congelable` (Operaciones) | Starts active with Equipo Transversal. After fake-fyso deactivation the report is frozen and managed delivery skips. Git state, team records and the running team's digest are compared before and after delivery. The MCP grant issued before the deactivation is refused (`acceso_denegado`) when it asks for the delivered team's package. Cleanup reactivates the person. |
| `inactiva` | Login returns HTTP 401. |


An active person who loses access to a department has its delivered bots withdrawn on the next sync. A frozen project becomes read-only. It keeps its delivered bots and removes delivered secrets.


## 4. Production checklist

The local tiers cannot prove production: the local stack uses a fake Fyso and plain HTTP. After a release, use a test organization and a test project updated to the released framework and extension.

1. **Setup without an agent.** On a project that has signed in but has no agent connected, the Setup tab is visible.
2. **Publish.** Preview, then confirm. The panel keeps responding while it publishes, and the status line shows the new version at once.
3. **Stale preview.** Preview, change a file the preview already listed, then confirm. The panel asks for a new preview and publishes nothing.
4. **Recipients.** A member who registered a key is listed as a recipient and receives the secrets on the next sync.
5. **Past version 9.** In an organization at v9 or later, publishing succeeds.
6. **Read-only member.** On the Teams tab the member sees the teams, disabled actions and a line explaining the read-only access, with no red error.
7. **Overlapping operations.** While a publish runs, Preview and Disconnect answer that another change is in progress.
8. **Expired credential.** After the Biz credential expires (8 hours), the panel offers **Authorize again** and the sync resumes after signing in.
9. **Update waiting for consent.** In a disposable project whose agent grant Biz refuses (`reauthorize_required`), confirm a setup update from the Setup tab. Record, and attach to the pull request:
   - the hook output `extension installed; team sync pending reauthorization` and the marker `.data/ext/biz/managed-teams-pending.json`;
   - the Teams tab, the agents, `project/bots/team.yaml`, `project/biz-teams.json` and the team ownership record, unchanged while the marker exists;
   - after **Authorize again**, a single team sync with the new grant (one `initialize` in the Biz log), the marker gone, and no second `dist:update` in the panel log;
   - a second consent that finds nothing pending.

   The unit test `panel path` in `tests/managed-teams-reauthorize.test.cjs` covers the same sequence with a counted `dist:update`; this item is the evidence from a real panel run.

Items 4, 5, 8 and 9 depend on Biz, item 3 on the framework release that returns the preview fingerprint.

## Single auth mode: client entry-point verification

Fyso Desktop is a separate app, and `/api/session` is the framework's endpoint, not this repository's, so neither can run in the automated tiers. What the extension owns is automated; the rest is these manual checks, repeated in each mode: **local** (a web login through Tinyauth, no Biz organization or panel publication) and **Biz-managed** (`FYSO_AUTH_MODE=managed`, people sign in with Fyso Business).

Manual, with the real client, a browser and a test project:

1. **Fyso Desktop.** Managed: create the environment from the app and open its panel window (the app's grant claim), then also sign in through the app's browser handoff. In the window, `GET /api/session` must name the Biz subject, the panel's "Fyso Biz" screen must show the same person (`/api/ext/biz/profile/status`), and the panel must open with their permissions. Local (no Biz): the window opens after the Tinyauth login (Admin), `GET /api/session` names that user, and no Fyso Biz sign-in is offered.
2. **Browser on `omb.`** Managed: open `omb.<domain>` in a browser with no session. It must go to Fyso Biz, come back to `omb.<domain>`, and OpenMausBot must show the same subject as the panel and `/api/session`. Open the panel and `omb.<domain>` in the same browser: both must answer for the same permissions. Local (no Biz): `omb.<domain>` opens after the Tinyauth login, as the same user `/api/session` names, without going to Fyso Biz.
3. **Two sessions of one person.** Managed only: sign the same account in from two browsers whose Biz grants differ (for example, one with OpenMausBot and one without). Each browser must get its own answer on the panel and on `omb.<domain>`, never the other browser's.
4. **Another account.** Sign in as a person Biz denies the panel; the page must offer "Use another Fyso Biz account" next to "Sign in again". Choosing it ends the denied session, goes to Fyso Biz, and the new account's session opens, coming back to where the person was.
5. **Local session in managed mode.** A local web login (such as Admin) in a Biz-managed environment must open nothing, and the state page must say so.

What the automated tests cover of each check:

| Check | Automated test |
|---|---|
| 1, 2: the clients' request sequences over HTTP, same subject on `/session/check`, `/profile/status`, the panel gate and the OpenMausBot gate, managed and with panel publication | `tests/client-entry.test.cjs` (the handoff and callback, the claim, the sign-in navigation, with the headers Caddy and Tinyauth forward) |
| 1, 2: local, no Biz: the same entry points open with the Tinyauth login and the Biz routes are absent | `tests/client-entry.test.cjs` ("an environment without Biz keeps opening with its local Tinyauth account") |
| 1, 2: the same through a real Caddy and the framework's gateway template (managed) | `tests/gateway/managed-gateway.gateway.cjs` (`npm run test:gateway`, needs `caddy`, `uvx` and the framework template) |
| 1, 2: the handlers each client's route reaches | `tests/single-auth-mode.test.cjs` ("Desktop entry", "Browser entry on omb.") |
| 3: omb. follows the request's cookie, and agrees with the panel | `tests/single-auth-mode.test.cjs` ("two live sessions of one subject"), `tests/client-entry.test.cjs` ("two windows of one person") |
| 4: switch account | `tests/single-auth-mode.test.cjs` ("switch account"), and the managed gateway test's panel-denied state |
| 5: local session refused | `tests/single-auth-mode.test.cjs` ("a local Tinyauth session opens no host") |

The automated tests replay the clients' requests and stand in for `/api/session` and OpenMausBot, so they do not replace checks 1 and 2. Before merging a change to authentication, run those checks with the real Fyso Desktop and a browser against the commit under review and attach the evidence to the pull request, one row per client and mode:

| Client | Mode | Commit | `/api/session` user | Panel "Fyso Biz" subject | OpenMausBot user | Result |
|---|---|---|---|---|---|---|
| Fyso Desktop | local (no Biz, Tinyauth) | | | n/a | | |
| Browser on `omb.` | local (no Biz, Tinyauth) | | | n/a | | |
| Fyso Desktop | Biz-managed | | | | | |
| Browser on `omb.` | Biz-managed | | | | | |

In Biz-managed mode the three identity columns must hold the same Biz subject.

## If something fails

- **A tier-1 test fails only on your machine.** Check the Node version (`mise install`) and that nothing in your shell exports `FYSO_*` variables.
- **The stack does not come up.** `docker compose -p fyso-biz-full -f infra/local/compose.yml logs` in the Biz checkout; a port in use is the usual cause (`BIZ_LOCAL_PORT`, `BIZ_LOCAL_PG_PORT`, `BIZ_LOCAL_FAKE_PORT`).
- **The sweep fails at a step.** Re-run with `--keep` and open the kept project's panel; the step's screenshot and trace are in the run's log folder.
