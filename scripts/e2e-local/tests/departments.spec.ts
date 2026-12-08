import {expect, test, type Page} from "@playwright/test";
import {hasCreds, readFile, SKIP_REASON, state} from "./helpers";
import {apiGet, apiPost, dep, department, projectAgent, seed, signIn, tab, TAB, unique} from "./concepts";
import {config, persona} from "./personas";
import {bizSignInAndConsent, bizFrame, webLogin} from "./helpers";

const {admin, member} = state.projects;
let adminPage: Page, memberPage: Page;

test.describe.serial("departments", () => {
  test.beforeEach(() => test.skip(!hasCreds, SKIP_REASON));
  test.beforeAll(async ({browser}) => {
    if (!hasCreds) return;
    const viewport = {width: 1360, height: 1000};
    adminPage = await (await browser.newContext({viewport})).newPage();
    memberPage = await (await browser.newContext({viewport})).newPage();
    await projectAgent("propietario", admin);
    await projectAgent("miembro", member);
    await signIn(adminPage, admin, "propietario");
    await signIn(memberPage, member, "miembro");
  });

  test("C1: the brief of each delivered team lists the departments it works in", () => {
    const team = readFile(member, "project/bots/team.yaml").replace(/\s+/g, " ");
    // `Equipo Transversal` is in Ventas and Operaciones; `Equipo Ventas` only in Ventas.
    const section = (name: string) => {
      const start = team.indexOf(`- name: ${name} brief:`);
      expect(start, `team ${name} is in team.yaml`).toBeGreaterThanOrEqual(0);
      return team.slice(start, team.indexOf("<!-- /fyso-biz:departments -->", start));
    };
    const shared = section("Transversal");
    expect(shared).toContain(`Operaciones (id: ${dep.operaciones.id})`);
    expect(shared).toContain(`Ventas (id: ${dep.ventas.id})`);
    const sales = section("Ventas");
    expect(sales).toContain(`Ventas (id: ${dep.ventas.id})`);
    expect(sales).not.toContain("Operaciones");
    const record = JSON.parse(readFile(member, "project/biz-teams.json")).departments;
    expect(record.Transversal.departments.map((d: any) => d.name).sort()).toEqual(["Operaciones", "Ventas"]);
    expect(record.Ventas.departments.map((d: any) => d.name)).toEqual(["Ventas"]);
  });

  test("C3: the member's panel lists Ventas and Operaciones, and only those", async () => {
    const frame = await tab(memberPage, TAB.department);
    await expect(frame.locator(".biz-picker select option")).not.toHaveCount(0, {timeout: 60_000});
    await expect(frame.locator(".biz-picker select option").nth(1)).toBeAttached({timeout: 60_000});
    const options = await frame.locator(".biz-picker select option").allTextContents();
    expect(options.filter((o) => !/choose|elegí/i.test(o)).sort()).toEqual([dep.operaciones.name, dep.ventas.name]);
  });

  test("C3: Ventas is fully usable and Operaciones is read-only for the member", async () => {
    let frame = await department(memberPage, dep.ventas.name);
    await expect(frame.getByText(/you have read-only access|tenés solo lectura/i)).toHaveCount(0);
    await expect(frame.locator(".biz-picker")).toContainText(/member|miembro/i);
    frame = await department(memberPage, dep.operaciones.name);
    await expect(frame.locator(".biz-picker")).toContainText(/read.?only|solo lectura/i);
    // The Work form refuses to create there.
    const work = await tab(memberPage, TAB.work);
    const form = work.locator('section[aria-labelledby="biz-work-new"]');
    await form.locator("select").first().selectOption({label: dep.operaciones.name});
    await expect(form.getByRole("button", {name: /create request|crear solicitud/i})).toBeDisabled();
    await form.locator("select").first().selectOption({label: dep.ventas.name});
    await expect(form.getByRole("button", {name: /create request|crear solicitud/i})).toBeDisabled();  // nothing typed yet
    await form.getByLabel(/^(title|título)$/i).fill("probe");
    await form.getByLabel(/^(instructions|instrucciones)$/i).fill("probe");
    await expect(form.getByRole("button", {name: /create request|crear solicitud/i})).toBeEnabled();
  });

  test("C3: the extension API refuses the member a write in Operaciones, and any read of Soporte", async () => {
    for (const target of [dep.operaciones, dep.soporte]) {
      const write = await apiPost(memberPage, member, "work", {department: target.id, destination: "mine", title: unique("E2E refused"), instructions: "Must be refused"});
      expect(write.body, `write in ${target.name}`).toEqual({error: "department_not_allowed"});
    }
    for (const route of ["context", "department", "notes"]) {
      const read = await apiGet(memberPage, member, `${route}?department=${dep.soporte.id}`);
      expect(read.body, `read ${route} of Soporte`).toMatchObject({error: "department_not_allowed"});
    }
    // Reading Operaciones is allowed: the member has the read-only role there.
    const operations = await apiGet(memberPage, member, `context?department=${dep.operaciones.id}`);
    expect(operations.body.department).toBe(dep.operaciones.id);
    expect(operations.body.departments.map((d: any) => [d.name, d.write])).toEqual(expect.arrayContaining([[dep.ventas.name, true], [dep.operaciones.name, false]]));
    expect(operations.body.departments.map((d: any) => d.name)).not.toContain(dep.soporte.name);
  });

  test("E1: the department dashboard shows indicators, objectives, levers, requests and the team's bots", async () => {
    const frame = await department(adminPage, dep.ventas.name);
    const kpis = frame.locator("#biz-kpis").locator("..");
    await expect(kpis.locator("article").filter({hasText: "Tasa de conversión"})).toContainText(/24/);
    await expect(kpis.locator("article").filter({hasText: "Tasa de conversión"})).toContainText(/on track|en rango/i);
    await expect(kpis.locator("article").filter({hasText: "Ciclo de venta"})).toContainText(/off track|fuera de rango/i);
    await expect(kpis.locator("article").filter({hasText: "Satisfacción de clientes nuevos"})).toContainText(/no data|sin datos/i);
    await expect(frame.locator(".biz-objective")).toHaveCount(2);
    await expect(frame.locator('section[aria-labelledby="biz-levers"] li')).toHaveCount(5);
    const open = frame.locator('section[aria-labelledby="biz-open-requests"]');
    await expect(open).toContainText("Preparar el resumen semanal de oportunidades abiertas");
    await expect(open).not.toContainText("Calificar la cartera de cuentas inactivas");  // done: not open
    await expect(open).not.toContainText("Ordenar la cola de consultas sin responder");  // Soporte's
  });

  test("E1: the member's dashboard lists the local bots of the team of the department", async () => {
    let frame = await department(memberPage, dep.ventas.name);
    const bots = frame.locator('section[aria-labelledby="biz-dept-bots"]');
    await expect(bots).toContainText("Asistente de Ventas", {timeout: 60_000});
    await expect(bots).toContainText("Asistente Transversal");
    frame = await department(memberPage, dep.operaciones.name);
    await expect(frame.locator('section[aria-labelledby="biz-dept-bots"]')).toContainText("Asistente Transversal", {timeout: 60_000});
    await expect(frame.locator('section[aria-labelledby="biz-dept-bots"]')).not.toContainText("Asistente de Ventas");
  });

  test("E3: Work lists a department's requests with their state, last progress and where to answer", async () => {
    const frame = await tab(adminPage, TAB.work);
    const section = frame.locator('section[aria-labelledby="biz-work-requests"]');
    await section.getByRole("button", {name: dep.ventas.name, exact: true}).click();
    const row = (title: string) => section.locator(".biz-req").filter({hasText: title});
    await expect(row("Preparar el resumen semanal de oportunidades abiertas")).toContainText(/pending|pendiente/i, {timeout: 60_000});
    const working = row("Calificar las cuentas inactivas del último año");
    await expect(working).toContainText(/in progress|en curso/i);
    await working.getByRole("button").first().click();
    await expect(working).toContainText("Clasificó 25 de 40 cuentas.", {timeout: 60_000});
    // One that waits for a person says so and links to Biz, where the answer is given.
    const asking = row("Definir el guion de la primera llamada");
    await expect(asking).toContainText(/question|pregunta/i);
    await expect(asking).toContainText(/waiting for your answer|espera tu respuesta/i);
    await asking.getByRole("button").first().click();
    await expect(asking.getByRole("link", {name: /answer in fyso business|responder en fyso business/i})).toBeVisible({timeout: 60_000});
    await expect(asking).toContainText(/el guion es para clientes nuevos o también para renovaciones/i);
    // A closed one keeps its delivery and the evidence it reported.
    const done = row("Calificar la cartera de cuentas inactivas");
    await expect(done).toContainText(/done|hecha/i);
    await done.getByRole("button").first().click();
    await expect(done).toContainText(/de 40 cuentas inactivas, 7 tienen presupuesto vigente/i, {timeout: 60_000});
  });

  test("E3: the member's request list has only the departments they reach", async () => {
    const frame = await tab(memberPage, TAB.work);
    await expect(frame.locator('section[aria-labelledby="biz-work-requests"]').getByRole("button", {name: dep.ventas.name, exact: true})).toBeVisible({timeout: 60_000});
    const names = await frame.locator('section[aria-labelledby="biz-work-requests"] .seg button').allTextContents();
    expect(names.filter((n) => !/^(all|todas)$/i.test(n)).sort()).toEqual([dep.operaciones.name, dep.ventas.name]);
    await frame.locator('section[aria-labelledby="biz-work-requests"]').getByRole("button", {name: dep.ventas.name, exact: true}).click();
    await expect(frame.locator('section[aria-labelledby="biz-work-requests"] .biz-req').first()).toBeVisible({timeout: 60_000});
    await expect(frame.locator('section[aria-labelledby="biz-work-requests"]')).not.toContainText("Ordenar la cola de consultas sin responder");
  });

  // B5 (fyso-dev/fyso-business#665): a person answers the question of a request an agent left blocked, and the agent reads the answer.
  test.fixme("the answer to a blocked request reaches the agent that asked (needs fyso-dev/fyso-business#665)", async () => {
    // The person's answer action (UI and MCP) does not exist yet; `ver_solicitud` then carries the answer and who gave it.
    // Seeded request "Definir el guion de la primera llamada" waits with the agent's question.
  });

  // B4 (fyso-dev/fyso-business#664): the dashboard lists people only when Biz offers `listar_personas_departamento`.
  test.fixme("E1: the dashboard lists the department's people with their role (needs fyso-dev/fyso-business#664)", async () => {
    const frame = await department(adminPage, dep.ventas.name);
    await expect(frame.locator('section[aria-labelledby="biz-dept-people"]')).toContainText("Miembro Ventas");
  });

  test("a person with no department sees nothing: no screen, no data, no write", async ({browser}) => {
    // `sinacceso` is in the organization with no department: Biz reports them frozen with no capabilities.
    const who = await persona("sinacceso", member, {isolated: true, agent: false});
    expect(await who.report()).toMatchObject({frozen: true, capabilities: []});
    const page = await (await browser.newContext({viewport: {width: 1360, height: 1000}})).newPage();
    try {
      await webLogin(page, member);
      const {loginStatus} = await bizSignInAndConsent(page, config().persona("sinacceso"), member);
      expect(loginStatus).toBe(200);
      await page.goto(`${member.panel}/?lang=en#/extensions/biz/overview`);
      await expect(page.getByRole("main").getByRole("status")).toHaveText("You do not have access to this screen.", {timeout: 60_000});
      // Either the gateway refuses the route, or the extension answers with its own refusal and nothing else: never data.
      for (const path of ["/api/ext/biz/context", `/api/ext/biz/department?department=${dep.ventas.id}`, `/api/ext/biz/notes?department=${dep.ventas.id}`, `/api/ext/biz/requests?department=${dep.ventas.id}`, "/api/ext/biz/work"]) {
        const response = await page.request.get(`${member.panel}${path}`, {maxRedirects: 0});
        if ([401, 403].includes(response.status())) continue;
        expect(response.status(), path).toBe(200);
        expect(await response.json(), path).toEqual({error: "department_not_allowed"});
      }
      const write = await page.request.post(`${member.panel}/api/ext/biz/work`, {data: {department: dep.ventas.id, title: "x", instructions: "x"}, headers: {Origin: member.panel}, maxRedirects: 0});
      if (write.status() !== 403) expect(await write.json()).toEqual({error: "department_not_allowed"});
    } finally {
      // Give the member's panel session back to the member for what comes next.
      await page.context().close();
      const again = await (await browser.newContext()).newPage();
      await signIn(again, member, "miembro");
    }
  });
});
