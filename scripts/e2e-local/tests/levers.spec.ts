import {expect, test, type Page} from "@playwright/test";
import {hasCreds, SKIP_REASON, state} from "./helpers";
import {apiGet, apiPost, dep, department, projectAgent, seed, signIn, tab, TAB, unique} from "./concepts";

// A2: Work anchors a request only on an approved recurring lever; a single-trigger lever's request is created by Biz when a
// person approves it, so Biz refuses a second one with a specific code. E2: the lever detail shows state and learnings.
const {admin, member} = state.projects;
let adminPage: Page, memberPage: Page;

test.describe.serial("levers", () => {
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

  for (const [who, page] of [["admin", () => adminPage], ["member", () => memberPage]] as const) {
    test(`${who}: Work offers the recurring lever and no single-trigger or unapproved one`, async () => {
      const frame = await tab(page(), TAB.work);
      const form = frame.locator('section[aria-labelledby="biz-work-new"]');
      await form.locator("select").first().selectOption({label: dep.ventas.name});
      await form.locator("select").nth(1).selectOption({label: seed.objective.name});
      // The plan loads after the objective is chosen: the levers come with it.
      await expect(form.locator("#biz-anchor option", {hasText: seed.recurring.name})).toBeAttached({timeout: 60_000});
      const offered = await form.locator("#biz-anchor option").allTextContents();
      const names = offered.join(" | ");
      expect(names, "the recurring approved lever is offered").toContain(seed.recurring.name);
      expect(names, "the recurring lever with a pending change is still approved").toContain(seed.renewals.name);
      for (const hidden of [seed.singleApproved, seed.singleReinforced, seed.proposed]) {
        expect(names, `${hidden.name} must not be an anchor`).not.toContain(hidden.name);
      }
      expect(names, "the key results are offered").toContain(seed.krCoverage.name);
    });
  }

  test("a forced single-trigger anchor shows Biz's own error, and so does an unapproved lever", async () => {
    const title = unique("E2E forced anchor");
    const single = await apiPost(adminPage, admin, "work", {department: dep.ventas.id, destination: "mine", title, instructions: "Forced anchor", objective: seed.objective.id, lever: seed.singleApproved.id});
    expect(single.body).toMatchObject({error: "refused", code: "palanca_disparo_unico"});
    const proposed = await apiPost(adminPage, admin, "work", {department: dep.ventas.id, destination: "mine", title, instructions: "Forced anchor", objective: seed.objective.id, lever: seed.proposed.id});
    expect(proposed.body).toMatchObject({error: "refused", code: "palanca_no_aprobada"});
  });

  test("admin: the lever detail shows state, pending change, learnings and the link to decide in Biz", async () => {
    const frame = await department(adminPage, dep.ventas.name);
    const list = frame.locator('section[aria-labelledby="biz-levers"]');
    await expect(list.locator("li")).toHaveCount(5);
    await expect(list.locator("li").filter({hasText: seed.proposed.name})).toContainText(/proposed|propuesta/i);
    await expect(list.locator("li").filter({hasText: seed.renewals.name})).toContainText(/pending change: reinforce|cambio pendiente: reforzar/i);
    await list.getByRole("button", {name: new RegExp(seed.renewals.name)}).click();
    await expect(frame.getByRole("heading", {name: seed.renewals.name})).toBeVisible();
    await expect(frame.getByText(/the agent proposes reinforcing this lever|el agente propone reforzar esta palanca/i)).toBeVisible();
    await expect(frame.getByText(/Avisar 45 días antes da más margen para negociar/)).toBeVisible();
    await expect(frame.getByRole("link", {name: /decide in fyso business|decidir en fyso business/i})).toBeVisible();
    await frame.getByRole("button", {name: /levers|palancas/i}).first().click();

    await list.getByRole("button", {name: new RegExp(seed.singleApproved.name)}).click();
    await expect(frame.getByRole("heading", {name: seed.singleApproved.name})).toBeVisible();
    await expect(frame.getByText(/^(once|una sola vez)$/i)).toBeVisible();
    await expect(frame.getByText("Clasificar las 40 cuentas inactivas por probabilidad de cierre.")).toBeVisible();
    await expect(frame.getByText(/Vale la pena repetir la calificación cada trimestre/)).toBeVisible();
    await expect(frame.getByText(seed.singleApproved.name, {exact: false}).last()).toBeVisible();
    // A single-trigger lever cannot bring a next round forward.
    await expect(frame.getByRole("button", {name: /bring the next round forward|adelantar la próxima ronda/i})).toHaveCount(0);
  });

  test("member: the recurring lever offers the next round and opens Work with it chosen", async () => {
    const frame = await department(memberPage, dep.ventas.name);
    await frame.locator('section[aria-labelledby="biz-levers"]').getByRole("button", {name: new RegExp(seed.recurring.name)}).click();
    await expect(frame.getByRole("heading", {name: seed.recurring.name})).toBeVisible();
    await frame.getByRole("button", {name: /bring the next round forward|adelantar la próxima ronda/i}).click();
    const form = frame.locator('section[aria-labelledby="biz-work-new"]');
    await expect(form.locator("#biz-anchor")).toHaveValue(`lever:${seed.recurring.id}`, {timeout: 30_000});
  });

  test("the lever's department data stays inside the viewer's departments", async () => {
    const own = await apiGet(memberPage, member, `department?department=${dep.ventas.id}`);
    expect(own.body.levers.map((l: any) => l.name)).toContain(seed.recurring.name);
    const other = await apiGet(memberPage, member, `department?department=${dep.soporte.id}`);
    expect(other.body).toMatchObject({error: "department_not_allowed"});
  });
});
