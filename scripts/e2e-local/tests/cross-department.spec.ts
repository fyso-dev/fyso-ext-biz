import {expect, test, type Page} from "@playwright/test";
import {hasCreds, SKIP_REASON, state} from "./helpers";
import {apiPost, dep, otherAgent, projectAgent, signIn, tab, TAB, unique} from "./concepts";

// C4 / B3: work requested of another department, without a destination. Biz decides who takes it.
const {admin, member} = state.projects;
let adminPage: Page, memberPage: Page;
type Agent = Awaited<ReturnType<typeof projectAgent>>;
let owner: Agent, sales: Agent;
const title = unique("E2E cross-department");
let requestId = "";

test.describe.serial("cross-department requests", () => {
  test.beforeEach(() => test.skip(!hasCreds, SKIP_REASON));
  test.beforeAll(async ({browser}) => {
    if (!hasCreds) return;
    const viewport = {width: 1360, height: 1000};
    adminPage = await (await browser.newContext({viewport})).newPage();
    memberPage = await (await browser.newContext({viewport})).newPage();
    owner = await projectAgent("propietario", admin);
    sales = await projectAgent("miembro", member);
    await signIn(adminPage, admin, "propietario");
    await signIn(memberPage, member, "miembro");
  });

  test("the admin asks Operaciones for work from the Work tab, with no destination", async () => {
    const frame = await tab(adminPage, TAB.work);
    const form = frame.locator('section[aria-labelledby="biz-work-new"]');
    await form.locator("select").first().selectOption({label: dep.operaciones.name});
    await form.getByRole("radio", {name: /any agent of a person who is a member or leader|cualquier agente de una persona/i}).check();
    await form.getByLabel(/^(title|título)$/i).fill(title);
    await form.getByLabel(/^(instructions|instrucciones)$/i).fill("Revisar el tablero de operaciones de la semana y avisar si algo se atrasa.");
    await form.getByRole("button", {name: /create request|crear solicitud/i}).click();
    const created = form.getByText(/request created|solicitud creada/i);
    await expect(created).toBeVisible({timeout: 60_000});
    requestId = (await created.textContent())!.split(/:\s*/).pop()!.trim();
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    // Biz made it a request of Operaciones with nobody named.
    const seen = await owner.mcp.call("ver_solicitud", {solicitud_id: requestId});
    expect(seen).toMatchObject({titulo: title, departamentoId: dep.operaciones.id});
    expect(seen.agenteDestino ?? null).toBeNull();
  });

  test("the request appears in Operaciones' list of requests, with nobody assigned", async () => {
    const frame = await tab(adminPage, TAB.work);
    await frame.locator('section[aria-labelledby="biz-work-requests"]').getByRole("button", {name: dep.operaciones.name, exact: true}).click();
    const row = frame.locator('section[aria-labelledby="biz-work-requests"] .biz-req').filter({hasText: title});
    await expect(row).toBeVisible({timeout: 60_000});
    await expect(row).toContainText(/pending|pendiente/i);
    await expect(row).toContainText(/no agent assigned|sin agente asignado/i);
  });

  test("an agent of a Leader of Operaciones is offered it and can take it", async () => {
    // `congelable` leads Operaciones. Their agent is a separate connection from the project's own.
    const leader = await otherAgent("congelable", member);
    const offered = (await leader.call("solicitudes_disponibles")).solicitudes.map((r: any) => r.id);
    expect(offered).toContain(requestId);
    const taken = await leader.call("tomar_solicitud", {solicitud_id: requestId});
    expect(JSON.stringify(taken)).toContain(title);
    await leader.call("soltar_solicitud", {solicitud_id: requestId, motivo: "E2E: only checking who can take it."});
  });

  test("the member, read-only in Operaciones, cannot ask for work there", async () => {
    const refused = await apiPost(memberPage, member, "work", {department: dep.operaciones.id, destination: "department", title: unique("E2E not allowed"), instructions: "Must be refused"});
    expect(refused.body).toEqual({error: "department_not_allowed"});
    // And not even Biz would take it from the member's agent.
    await expect(sales.mcp.call("crear_solicitud", {ejecutor: "agente", titulo: unique("E2E not allowed"), instrucciones: "Must be refused", departamento_id: dep.operaciones.id}))
      .rejects.toMatchObject({bizCode: "acceso_denegado"});
  });

  test("the member asks Ventas, where they are a member, for a request for the department", async () => {
    const created = await apiPost(memberPage, member, "work", {department: dep.ventas.id, destination: "department", title: unique("E2E member to Ventas"), instructions: "Preparar la lista de cuentas para la reunión del lunes."});
    expect(created.body.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  // B3 (fyso-dev/fyso-business#663): only agents of people who are Member or Leader of the department may take a request with no destination.
  test.fixme("the member's agent, read-only in Operaciones, is never offered it (needs fyso-dev/fyso-business#663)", async () => {
    const offered = (await sales.mcp.call("solicitudes_disponibles")).solicitudes.map((r: any) => r.id);
    expect(offered).not.toContain(requestId);
  });
});
