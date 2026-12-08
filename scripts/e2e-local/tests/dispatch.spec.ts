import {expect, test, type Page} from "@playwright/test";
import {join} from "node:path";
import {hasCreds, SKIP_REASON, state} from "./helpers";
import {botEnv, dep, projectAgent, routingRoot, signIn, tab, TAB, unique} from "./concepts";
import {readFile, sh} from "./helpers";

// What reaches a project's bots. Work is delivered by the extension's own dispatch code with a deterministic stand-in for
// OpenMausBot (`deliver`): nothing here starts an engine. The routing is read from a temporary root, never from the project.
const {admin, member} = state.projects;
const dispatchOf = (p: typeof admin) => require(join(p.dir, "extensions/biz/dispatch.cjs"));

type Agent = Awaited<ReturnType<typeof projectAgent>>;
let owner: Agent, sales: Agent, adminPage: Page;
const created: Record<string, string> = {};

/** The bot stand-in: records what dispatch hands to which bot and answers like OpenMausBot would. */
function bots() {
  const delivered: {bot: string; id: string}[] = [];
  const deliver = async (target: {kind: string; target: string}, _port: string, id: string) => { delivered.push({bot: target.target, id}); return {threadId: `thread-${id}`, sendId: `send-${id}`}; };
  return {delivered, deliver};
}
const request = (mcp: Agent["mcp"], who: Agent, department: string, title: string) =>
  mcp.call("crear_solicitud", {ejecutor: "agente", agente_destino: who.identity, titulo: title, instrucciones: "E2E dispatch: nothing to do.", departamento_id: department}).then((r: any) => r.id as string);

test.describe.serial("dispatch", () => {
  test.beforeEach(() => test.skip(!hasCreds, SKIP_REASON));
  test.beforeAll(async ({browser}) => {
    if (!hasCreds) return;
    adminPage = await (await browser.newContext({viewport: {width: 1360, height: 1000}})).newPage();
    owner = await projectAgent("propietario", admin);
    sales = await projectAgent("miembro", member);
    // Requests addressed to the admin's framework, one per department, and one to the member's own.
    created.ventas = await request(owner.mcp, owner, dep.ventas.id, unique("E2E dispatch Ventas"));
    created.operaciones = await request(owner.mcp, owner, dep.operaciones.id, unique("E2E dispatch Operaciones"));
    created.soporte = await request(owner.mcp, owner, dep.soporte.id, unique("E2E dispatch Soporte"));
    created.member = await request(sales.mcp, sales, dep.ventas.id, unique("E2E dispatch member"));
    await signIn(adminPage, admin, "propietario");
  });

  test("requests addressed to the admin's framework go to the bot of their department", async () => {
    const {delivered, deliver} = bots();
    const env = botEnv(admin, routingRoot({departments: {[dep.ventas.id]: "sales-helper", [dep.operaciones.id]: "ops-helper"}}));
    const result = await dispatchOf(admin).dispatch({env, mcp: owner.mcp, deliver});
    expect(result).toMatchObject({enabled: true, uncertain: 0});
    expect(delivered).toContainEqual({bot: "sales-helper", id: created.ventas});
    expect(delivered).toContainEqual({bot: "ops-helper", id: created.operaciones});
    // Soporte has no bot and there is no default: its request is not delivered, and the reason is recorded.
    expect(delivered.map((d) => d.id)).not.toContain(created.soporte);
    expect(dispatchOf(admin).status({...env, FYSO_ROOT: env.FYSO_ROOT}).skipped).toContainEqual(expect.objectContaining({id: created.soporte, reason: "department_not_mapped"}));
    // Everything handed over was addressed to this very framework: nothing unassigned, nothing of the member's.
    const addressed = new Set((await owner.mcp.call("solicitudes_disponibles")).solicitudes.filter((r: any) => r.agenteDestino === owner.identity).map((r: any) => r.id));
    for (const {id} of delivered) expect(addressed.has(id), `${id} is addressed to ${owner.identity}`).toBe(true);
    expect(delivered.map((d) => d.id)).not.toContain(created.member);
  });

  test("a default bot takes the departments that have none, and a request is handed over once", async () => {
    const {delivered, deliver} = bots();
    const env = botEnv(admin, routingRoot({default: "chief-helper", departments: {[dep.ventas.id]: "sales-helper"}}));
    await dispatchOf(admin).dispatch({env, mcp: owner.mcp, deliver});
    expect(delivered).toContainEqual({bot: "sales-helper", id: created.ventas});
    expect(delivered).toContainEqual({bot: "chief-helper", id: created.operaciones});
    expect(delivered).toContainEqual({bot: "chief-helper", id: created.soporte});
    const before = delivered.length;
    await dispatchOf(admin).dispatch({env, mcp: owner.mcp, deliver});
    expect(delivered.length, "the second run hands nothing over again").toBe(before);
  });

  test("Work saves who receives each department's work in the project's git and shows where each request went", async () => {
    const {delivered, deliver} = bots();
    // Hand over everything addressed to the admin's framework in Ventas first, recorded where the panel reads it: once the routing
    // below is saved the project's own schedule is configured, and it must find nothing new to hand to a real bot.
    const env = botEnv(admin, routingRoot({departments: {[dep.ventas.id]: "sales-helper"}}));
    await dispatchOf(admin).dispatch({env: {...env, FYSO_DATA: join(admin.dir, ".data")}, mcp: owner.mcp, deliver});
    expect(delivered.map((d) => d.id)).toContain(created.ventas);

    const frame = await tab(adminPage, TAB.work);
    const routing = frame.locator('section[aria-labelledby="biz-work-routing"]');
    await expect(routing.getByRole("combobox", {name: dep.ventas.name, exact: true})).toBeVisible({timeout: 60_000});
    await routing.getByRole("combobox", {name: dep.ventas.name, exact: true}).selectOption({label: "Sales Helper"});
    await routing.getByRole("button", {name: /save routing|guardar reparto/i}).click();
    await expect(routing.getByText(/routing saved|reparto guardado/i)).toBeVisible({timeout: 120_000});
    const saved = JSON.parse(readFile(admin, "project/biz-dispatch.json"));
    expect(saved).toMatchObject({enabled: true});
    expect(Object.keys(saved.departments)).toEqual([dep.ventas.id]);
    expect(sh(admin, "git log -1 --format=%s -- project/biz-dispatch.json").trim()).toBe("biz: configure request dispatch");

    // The list of requests says which bot each one was sent to (the bot the stand-in was handed).
    await frame.locator('section[aria-labelledby="biz-work-requests"]').getByRole("button", {name: dep.ventas.name, exact: true}).click();
    const row = frame.locator('section[aria-labelledby="biz-work-requests"] .biz-req').filter({hasText: "E2E dispatch Ventas"}).first();
    await expect(row).toContainText(/sent to sales-helper|enviada a sales-helper/i, {timeout: 60_000});

    // Put the project back as it was: nothing is routed.
    await routing.getByRole("combobox", {name: dep.ventas.name, exact: true}).selectOption({index: 0});
    await routing.getByRole("button", {name: /save routing|guardar reparto/i}).click();
    await expect(routing.getByText(/routing saved|reparto guardado/i)).toBeVisible({timeout: 120_000});
    expect(JSON.parse(readFile(admin, "project/biz-dispatch.json"))).toEqual({enabled: false});
  });

  test("the member's framework never receives the admin's work", async () => {
    const {delivered, deliver} = bots();
    const env = botEnv(member, routingRoot({default: "member-helper"}));
    await dispatchOf(member).dispatch({env, mcp: sales.mcp, deliver});
    expect(delivered).toEqual(expect.arrayContaining([{bot: "member-helper", id: created.member}]));
    const mine = new Set(delivered.map((d) => d.id));
    for (const id of [created.ventas, created.operaciones, created.soporte]) expect(mine.has(id), `${id} is the admin's`).toBe(false);
    const available = (await sales.mcp.call("solicitudes_disponibles")).solicitudes;
    expect(available.map((r: any) => r.id), "Biz does not even list the admin's requests to the member").not.toEqual(expect.arrayContaining([created.ventas]));
  });

  test("a request cannot be addressed to another person's agent", async () => {
    // The member's agent is the member's: the admin cannot name it as a destination, and nothing is created.
    const before = (await owner.mcp.call("listar_solicitudes")).local.length;
    await expect(owner.mcp.call("crear_solicitud", {ejecutor: "agente", agente_destino: sales.identity, titulo: unique("E2E to another person"), instrucciones: "Must be refused", departamento_id: dep.ventas.id}))
      .rejects.toMatchObject({bizCode: "agente_desconocido"});
    expect((await owner.mcp.call("listar_solicitudes")).local.length).toBe(before);
  });

  // B1 (fyso-dev/fyso-business#661): today Biz also resolves `agente_destino` among every active personal MCP token of the organization.
  test.fixme("a request cannot be addressed to another person's personal token (needs fyso-dev/fyso-business#661)", async () => {});

  // B2 (fyso-dev/fyso-business#662): `solicitudes_disponibles` and `listar_solicitudes` accept `departamento_id`.
  test.fixme("Biz filters the available requests by department (needs fyso-dev/fyso-business#662)", async () => {
    const answer = await owner.mcp.call("solicitudes_disponibles", {departamento_id: dep.ventas.id});
    expect(new Set(answer.solicitudes.map((r: any) => r.departamentoId))).toEqual(new Set([dep.ventas.id]));
  });
});
