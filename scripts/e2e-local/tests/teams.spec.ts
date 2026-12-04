import {expect, test, type Page} from "@playwright/test";
import {readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {bizFetch, bizFrame, bizSignInAndConsent, projectCommand, readFile, restoreFrozenSetup, setPersonActive, settle, sh, state, webLogin, type Project} from "./helpers";
import {config, persona} from "./personas";
const {login, parseEnvFile} = require("../../../tests/contract/real-biz.cjs");

const {admin, member} = state.projects;
const member2 = state.projects.member2!;
const team = "Soporte E2E";
const d4 = "00000000-0000-4000-8000-0000000000d4";
const scripts = resolve(__dirname, "..");
const records = (p: Project) => JSON.parse(readFile(p, "project/biz-teams.json")).departments;
const lastJson = (output: string) => JSON.parse(output.trim().split("\n").at(-1)!);
function teamPackage(p: Project, op: "export"|"canonical"|"as-applied"|"raw-export"|"seed-local"|"remove-local"|"runtime-bots", pkg?: object) {
  return lastJson(projectCommand(p, "mise", ["exec", "--", "node", join(scripts, "team-package.cjs"), op], {input: JSON.stringify(pkg ?? null)}));
}
function deliver(p: Project) {
  return lastJson(sh(p, "mise exec -- node extensions/biz/managed-teams.cjs"));
}
function runSync(p: Project) {
  settle(p);
  projectCommand(p, "mise", ["exec", "--", "bash", "-c",
    'FYSO_COMPOSIO_AGE_KEY_FILE="$MISE_SOPS_AGE_KEY_FILE" DAGU_HOME="$FYSO_DATA/dagu" dagu start -q project/workflows/ext-biz-sync.yaml']);
}

function connectSetup(p: Project) {
  settle(p);
  projectCommand(p, "mise", ["exec", "--", "node", "-e", `
    const setup = require('./extensions/biz/managed-setup.cjs').setup();
    (async () => {
      // Like the panel: a preview that changed before confirming (queued bot runs still landing) is shown again and confirmed.
      for (let attempt = 1; !setup.status().connected; attempt++) {
        try { await setup.apply({digest: (await setup.preview()).digest}); }
        catch (error) { if (error.message !== 'preview_changed' || attempt === 3) throw error; await new Promise(r => setTimeout(r, 2000)); }
      }
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
  `]);
}

async function moveSupportToSales() {
  const stack = config();
  const credentials = parseEnvFile(readFileSync(process.env.E2E_CREDENTIALS_FILE!, "utf8"));
  const headers = {authorization: "Bearer " + credentials.FAKE_FYSO_API_KEY, "content-type": "application/json"};
  const base = stack.fakeFysoUrl + "/api/entities/preferencias_usuario/records";
  const email = stack.persona("miembro2").email;
  const response = await bizFetch(base + "?" + new URLSearchParams({"filter.usuario": email}), {headers});
  expect(response.ok).toBe(true);
  const {data: {items: [row]}} = await response.json();
  expect(row).toBeDefined();
  const update = async (fields: object) => {
    const result = await bizFetch(base + "/" + row.id, {method: "PUT", headers, body: JSON.stringify(fields)});
    expect(result.ok).toBe(true);
  };
  const d1 = "00000000-0000-4000-8000-0000000000d1";
  await update({departamentos_ids: JSON.stringify([d1]), roles_departamento: JSON.stringify({version: 1, roles: {[d1]: "miembro"}})});
  return () => update({departamentos_ids: row.departamentos_ids, roles_departamento: row.roles_departamento});
}

async function teamsTab(page: Page, p: Project, key: string) {
  await webLogin(page, p);
  const {loginStatus} = await bizSignInAndConsent(page, config().persona(key), p);
  expect(loginStatus).toBe(200);
  await page.waitForURL(url => url.hostname.startsWith("panel."));
  await page.goto(p.panel + "/?lang=en#/extensions/biz/overview");
  const frame = bizFrame(page);
  await frame.getByRole("tab", {name: /^(teams|equipos)$/i}).click();
  return frame;
}
type Agent = Awaited<ReturnType<typeof persona>>;
let owner: Agent, support: Agent, sales: Agent;
let id: string, source: ReturnType<typeof teamPackage>, published: any;
let reactivate: string | undefined;

test.describe.serial("department publication and delivery", () => {
  test.setTimeout(360_000);
  test.beforeAll(async () => {
    const stack = config();
    const response = await bizFetch(stack.fakeFysoUrl + "/__admin/reset", {
      method: "POST", redirect: "error", headers: {authorization: "Bearer " + stack.fakeFysoToken},
    });
    expect(response.status, "reset fake-fyso").toBe(200);
    owner = await persona("propietario", admin);
    support = await persona("miembro2", member2);
    sales = await persona("miembro", member);
    restoreFrozenSetup(member);
    await owner.mcp.initialize();
    await support.mcp.initialize();
    await sales.mcp.initialize();
  });
  test.afterAll(async () => {
    if (reactivate) await setPersonActive(reactivate, true);
  });

  test("admin publishes the running department to Soporte through the panel", async ({page}) => {
    const before = await owner.mcp.call("departamentos_framework");
    expect(before.departamentos.find((d: any) => d.departamento_id === d4)).toMatchObject({nombre: "Soporte", equipos: []});
    projectCommand(admin, join(scripts, "seed-admin.sh"), [admin.dir, "--teams"]);
    source = teamPackage(admin, "export");
    const frame = await teamsTab(page, admin, "propietario");
    const row = frame.locator(".biz-sync-row").filter({hasText: team});
    const picker = row.getByRole("combobox");
    await expect(picker.getByRole("option", {name: "Soporte", exact: true})).toHaveAttribute("value", d4);

    // An action-only trace starts after both logins. Never capture form values, network snapshots or source.
    await page.context().tracing.start({screenshots: false, snapshots: false, sources: false});
    try {
      await picker.selectOption(d4);
      await row.getByRole("button", {name: /publish to biz|publicar en biz/i}).click();
      await expect(row).toContainText(/published as version 1|publicado como versión 1/i, {timeout: 120_000});
    } finally {
      await page.context().tracing.stop({path: join(state.logs, "team-publish.trace.zip")});
    }
    const record = records(admin)[team];
    expect(record).toMatchObject({equipoId: expect.any(String), version: 1, digest: source.digest});
    expect(record.digest).toMatch(/^[a-f0-9]{64}$/);
    id = record.equipoId;
  });

  test("Biz exports the admin's complete canonical package", async () => {
    const remote = await owner.mcp.call("exportar_equipo", {equipo_id: id});
    expect(remote.equipo).toMatchObject({id, version: 1});
    published = remote.paquete;
    expect(teamPackage(admin, "canonical", published)).toEqual(source);
  });

  test("the admin cannot create a second Biz team from the linked department", () => {
    const response = lastJson(sh(admin, "FYSO_BIZ_LOCAL_DEPARTMENT='Soporte E2E' mise exec -- node extensions/biz/biz.cjs team-publish"));
    expect(response.error).toBe("linked_to_biz");
  });

  test("delivery refuses a same-named unmanaged local department", () => {
    teamPackage(member2, "seed-local");
    try {
      const before = teamPackage(member2, "raw-export");
      const output = sh(member2, "mise exec -- node extensions/biz/managed-teams.cjs", {allowFail: true});
      expect(output).toContain("name_taken");
      expect(output).toContain(id);
      expect(teamPackage(member2, "raw-export")).toEqual(before);
      expect(readFile(member2, "project/bots/team.yaml")).toContain("Mío");
    } finally {
      teamPackage(member2, "remove-local");
    }
  });

  test("miembro2 receives the package, sees managed read-only controls and cannot publish", async ({page}) => {
    const listing = await support.mcp.call("departamentos_framework");
    const department = listing.departamentos.find((d: any) => d.departamento_id === d4);
    expect(department).toMatchObject({nombre: "Soporte", rol: {id: "miembro"}});
    expect(department.equipos).toContainEqual(expect.objectContaining({equipo_id: id}));
    expect((await support.mcp.call("listar_equipos")).equipos).toContainEqual(expect.objectContaining({id, nombre: team}));
    const delivered = deliver(member2);
    expect(delivered.skipped).toBeUndefined();
    expect(delivered.teams).toEqual([expect.objectContaining({equipoId: id, version: 1, applied: true})]);
    const received = teamPackage(member2, "export");
    expect(received).toEqual(teamPackage(member2, "as-applied", published));
    const record = records(member2)[team];
    const bots = ["Mesa E2E", "Seguimiento E2E"];
    expect(record).toMatchObject({equipoId: id, version: 1, digest: received.digest, managed: true, bots});
    expect(record.pending).toBeUndefined();
    const managed = JSON.parse(readFile(member2, "project/bots/managed.json")).owners.biz;
    expect(managed.departments).toContain(team);
    for (const bot of bots) {
      expect(readFile(member2, "project/bots/team.yaml")).toContain(bot);
      expect(managed.bots[bot]).toMatch(/^[a-f0-9]{64}$/);
    }
    const frame = await teamsTab(page, member2, "miembro2");
    const card = frame.getByRole("article").filter({hasText: team});
    await expect(card).toContainText(/manages this department|administra este departamento/i);
    const buttons = card.getByRole("button");
    expect(await buttons.count()).toBeGreaterThan(0);
    for (const button of await buttons.all()) await expect(button).toBeDisabled();
    await expect(support.mcp.call("publicar_equipo", {equipo_id: id, version_base: 1, paquete: published}))
      .rejects.toMatchObject({bizCode: "acceso_denegado"});
  });

  test("moving out of Soporte withdraws its delivered bots through ext-biz-sync", async () => {
    connectSetup(member2);
    runSync(member2);
    const bots: string[] = records(member2)[team].bots;
    expect(bots).toEqual(["Mesa E2E", "Seguimiento E2E"]);
    const restore = await moveSupportToSales();
    try {
      const access = await support.report();
      expect(access.frozen).not.toBe(true);
      expect(access.departments.map((d: any) => d.id)).not.toContain(d4);
      runSync(member2);
      expect(records(member2)[team].managed).toBeUndefined();
      const runtime = teamPackage(member2, "runtime-bots").bots.map((b: any) => b.name);
      for (const bot of bots) {
        expect(runtime).not.toContain(bot);
        expect(readFile(member2, "project/bots/team.yaml")).not.toContain(bot);
      }
      expect(sh(member2, "git log -5 --format=%s -- project/biz-teams.json")).toContain("withdrawn departments");
    } finally {
      await restore();
      runSync(member2);
    }
  });

  test("Ventas keeps its two teams and cannot list, export or pull Soporte", async () => {
    const listed = (await sales.mcp.call("listar_equipos")).equipos;
    expect(listed.map((e: any) => e.nombre).sort()).toEqual(["Equipo Transversal", "Equipo Ventas"]);
    await expect(sales.mcp.call("exportar_equipo", {equipo_id: id})).rejects.toMatchObject({bizCode: "not_found"});
    const result = deliver(member);
    expect(result.skipped).toBeUndefined();
    expect(result.teams.map((e: any) => e.equipoId).sort()).toEqual(listed.map((e: any) => e.id).sort());
    const local = records(member);
    expect(Object.values(local).map((r: any) => r.equipoId)).not.toContain(id);
    const declared = readFile(member, "project/bots/team.yaml");
    for (const e of listed) {
      const entry = Object.entries(local).find(([, r]: [string, any]) => r.equipoId === e.id);
      expect(entry).toBeDefined();
      const [department, record] = entry as [string, {managed?: boolean; pending?: boolean; bots: string[]}];
      expect(record.managed).toBe(true);
      expect(record.pending).not.toBe(true);
      expect(declared.includes(department), department).toBe(true);
      for (const bot of record.bots) expect(declared.includes(bot), bot).toBe(true);
    }
    expect(declared.includes(team)).toBe(false);
  });

  test("sinacceso has a frozen report and MCP refuses access", async () => {
    // The profile sign-in still works and reports the person frozen, without capabilities.
    const who = await persona("sinacceso", member, {isolated: true, agent: false});
    expect(await who.report()).toMatchObject({frozen: true, capabilities: []});
    // Biz refuses the agent (MCP) consent itself, so no MCP token is ever issued.
    await expect(persona("sinacceso", member, {isolated: true, profile: false})).rejects.toThrow(/HTTP 403/);
  });

  test("a frozen profile stops managed delivery before the project changes", async () => {
    // Reuse the Ventas environment after its assertions, with this person's own
    // project grants and an already delivered team shared with Operaciones.
    const who = await persona("congelable", member);
    expect((await who.report()).frozen).not.toBe(true);
    await who.mcp.initialize();
    const shared = (await who.mcp.call("listar_equipos")).equipos.find((e: any) => e.nombre === "Equipo Transversal");
    expect(shared).toBeDefined();
    expect(deliver(member).teams).toContainEqual(expect.objectContaining({equipoId: shared.id}));
    const {paquete} = await who.mcp.call("exportar_equipo", {equipo_id: shared.id});
    reactivate = config().persona("congelable").email;
    await setPersonActive(reactivate!, false);
    expect((await who.report()).frozen).toBe(true);
    const snapshot = () => ({
      head: sh(member, "git rev-parse HEAD"), status: sh(member, "git status --porcelain"),
      files: ["project/biz-teams.json", "project/bots/team.yaml", "project/bots/managed.json"].map(f => readFile(member, f)),
      runtime: projectCommand(member, "mise", ["exec", "--", "node", "-e",
        "require('./framework/scripts/team-template.cjs').exportDepartment(process.argv[1]).then(t => console.log(t.digest))", paquete.departamento]),
    });
    const before = snapshot();
    const result = deliver(member);
    expect(result).toMatchObject({managed: true, skipped: "frozen", teams: []});
    expect(snapshot()).toEqual(before);
    // The grant issued before the deactivation must not reach the package either: Biz refuses
    // MCP for a person who is no longer an active member.
    await expect(who.mcp.call("exportar_equipo", {equipo_id: shared.id})).rejects.toMatchObject({bizCode: "acceso_denegado"});
  });

  test("inactiva cannot sign in", async () => {
    await expect(login(config(), "inactiva")).rejects.toThrow(/^login of inactiva failed \(HTTP 401\)$/);
  });
  test("the lead must propose v2 and the next sync applies the accepted digest", async () => {
    try { config().persona("lider"); }
    catch (error) {
      if (!String(error).includes("LIDER_EMAIL / _PASSWORD")) throw error;
      test.skip(true, "Missing fyso-business lider seed for Soporte (d4): LIDER_EMAIL / LIDER_PASSWORD");
    }
    const lead = await persona("lider", member2, {isolated: true, profile: false});
    await lead.mcp.initialize();
    const access = await lead.mcp.call("departamentos_framework");
    expect(access.departamentos.find((d: any) => d.departamento_id === d4)).toMatchObject({rol: {id: "lider"}});
    connectSetup(member2);
    runSync(member2);
    const before = teamPackage(member2, "raw-export");
    expect(records(member2)[team].version).toBe(1);
    const args = {equipo_id: id, version_base: 1, paquete: {...published,
      team: published.team.replace("Resolver las consultas", "Priorizar las consultas")}};
    const expected = teamPackage(member2, "as-applied", args.paquete);
    expect(expected.digest).not.toBe(before.digest);
    await expect(lead.mcp.call("publicar_equipo", args)).rejects.toMatchObject({bizCode: "propuesta_requerida"});
    const {propuesta} = await lead.mcp.call("proponer_cambio_equipo", args);
    const decided = await owner.mcp.call("decidir_propuesta_equipo", {propuesta_id: propuesta.id, decision: "aceptar"});
    expect(decided.propuesta).toMatchObject({estado: "aceptada", version_resultante: 2});
    runSync(member2);
    expect(records(member2)[team]).toMatchObject({version: 2, digest: expected.digest});
    expect(teamPackage(member2, "raw-export").digest).toBe(expected.digest);
  });

});
