import {expect, test, type Page} from "@playwright/test";
import {join, resolve} from "node:path";
import {bizFrame, bizSignInAndConsent, projectCommand, readFile, restoreFrozenSetup, setPersonActive, sh, state, webLogin, type Project} from "./helpers";
import {config, persona} from "./personas";
const {login} = require("../../../tests/contract/real-biz.cjs");

const {admin, member} = state.projects;
const member2 = state.projects.member2!;
const team = "Soporte E2E";
const d4 = "00000000-0000-4000-8000-0000000000d4";
const scripts = resolve(__dirname, "..");
const records = (p: Project) => JSON.parse(readFile(p, "project/biz-teams.json")).departments;
const lastJson = (output: string) => JSON.parse(output.trim().split("\n").at(-1)!);
function teamPackage(p: Project, op: "export"|"canonical"|"as-applied", pkg?: object) {
  return lastJson(projectCommand(p, "mise", ["exec", "--", "node", join(scripts, "team-package.cjs"), op], {input: JSON.stringify(pkg)}));
}
function deliver(p: Project) {
  return lastJson(sh(p, "mise exec -- node extensions/biz/managed-teams.cjs"));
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
    const response = await fetch(stack.fakeFysoUrl + "/__admin/reset", {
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
});
