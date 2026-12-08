import {expect, test, type Page} from "@playwright/test";
import {hasCreds, SKIP_REASON, state} from "./helpers";
import {apiGet, dep, department, projectAgent, seed, signIn} from "./concepts";

// A1: a key result's progress is (current - initial) / (target - initial), clamped to 0..100%, exactly as Biz computes it.
// The seed: "Cobertura de cuentas calificadas" starts at 80, target 100, current 90 (50%); "Reducir el cierre de ventas"
// goes down from 6 to 2 and sits at 4 (50%); "Alcanzar satisfacción 8" has not moved from 0 (0%).
const {admin, member} = state.projects;
let adminPage: Page, memberPage: Page;

test.describe.serial("OKR progress", () => {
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
    test(`${who}: the panel shows 50% for the seeded key result and the objective`, async () => {
      const frame = await department(page(), dep.ventas.name);
      const kr = frame.locator(".biz-kr").filter({hasText: seed.krCoverage.name});
      await expect(kr).toContainText(/80 → 100/);
      await expect(kr).toContainText(/(current|actual) 90/);
      await expect(kr.getByRole("progressbar", {name: seed.krCoverage.name})).toHaveAttribute("aria-valuenow", "50");
      await expect(kr.locator("b")).toHaveText("50%");
      const objective = frame.locator(".biz-objective").filter({hasText: seed.objective.name});
      await expect(objective.getByRole("progressbar", {name: seed.objective.name})).toHaveAttribute("aria-valuenow", "50");
    });

    test(`${who}: a key result that goes down counts its way to the target, and one that has not moved is 0%`, async () => {
      const frame = await department(page(), dep.ventas.name);
      const cycle = frame.locator(".biz-kr").filter({hasText: seed.krCycle.name});
      await expect(cycle).toContainText(/6 → 2/);
      await expect(cycle.getByRole("progressbar", {name: seed.krCycle.name})).toHaveAttribute("aria-valuenow", "50");
      const satisfaction = frame.locator(".biz-kr").filter({hasText: seed.krSatisfaction.name});
      await expect(satisfaction.getByRole("progressbar", {name: seed.krSatisfaction.name})).toHaveAttribute("aria-valuenow", "0");
    });
  }

  test("the extension API serves the same fractions the panel renders", async () => {
    const {status, body} = await apiGet(adminPage, admin, `context?department=${dep.ventas.id}`);
    expect(status).toBe(200);
    const objective = body.objectives.find((o: any) => o.id === seed.objective.id);
    expect(objective.progress).toBeCloseTo(0.5, 5);
    const byName = Object.fromEntries(objective.keyResults.map((k: any) => [k.name, k]));
    expect(byName[seed.krCoverage.name]).toMatchObject({initial: 80, value: 90, target: 100});
    expect(byName[seed.krCoverage.name].progress).toBeCloseTo(0.5, 5);
    expect(byName[seed.krCycle.name].progress).toBeCloseTo(0.5, 5);
  });
});
