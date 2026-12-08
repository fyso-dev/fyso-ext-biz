import {expect, test, type Page} from "@playwright/test";
import {join} from "node:path";
import {existsSync, readFileSync} from "node:fs";
import {hasCreds, SKIP_REASON, state} from "./helpers";
import {botEnv, botProxy, dep, department, projectAgent, routingRoot, seed, signIn} from "./concepts";

// F1: `ext-biz-checkin` asks each department's bot to prepare the check-ins that are due. The bot proposes through
// `guardar_plan_objetivo` and tells the person where to complete the check-in in Biz; it never completes one.
// The extension's own check-in code runs here with a deterministic bot stand-in that makes the calls a bot would make
// through the MCP proxy, so no engine runs. The bot's own words to the person (its reply) are not under test: what the
// extension asks for in its message, and what Biz holds afterwards, are.
const {admin} = state.projects;
type Agent = Awaited<ReturnType<typeof projectAgent>>;
let adminPage: Page, owner: Agent, bot: Awaited<ReturnType<typeof botProxy>>;
const objective = seed.objective.id;
const sentToBots: {bot: string; id: string; message: string}[] = [];
let env: ReturnType<typeof botEnv>;
const checkinOf = (p: typeof admin) => require(join(p.dir, "extensions/biz/checkin.cjs"));

/** What a bot of Ventas does with the message: read the plan, propose to reinforce a lever. Other departments' bots only acknowledge. */
async function botTurn(target: {target: string}, _port: string, id: string, options: {message: string}) {
  sentToBots.push({bot: target.target, id, message: options.message});
  const asked = /objective (\S+) in department (\S+)/.exec(options.message);
  if (target.target === "sales-helper" && asked?.[1] === objective) {
    const plan = await bot.call("vision_objetivo", {objetivo_id: objective});
    const proposal = await bot.call("guardar_plan_objetivo", {
      objetivo_id: objective, version_base: plan.versionBase,
      diagnostico: "El seguimiento semanal funciona: reforzarlo con revisión de cuentas sin movimiento.",
      reforzar: [{palanca_id: seed.recurring.id, porque: "Redujo el tiempo muerto entre etapas.", hipotesis: "Sumar la revisión de cuentas sin movimiento acorta el ciclo una semana más."}],
    });
    expect(JSON.stringify(proposal), "the proposal is saved").not.toMatch(/plan_desactualizado|error/i);
  }
  return {threadId: `thread-${id}`, sendId: `send-${id}`};
}

test.describe.serial("check-in preparation", () => {
  test.beforeEach(() => test.skip(!hasCreds, SKIP_REASON));
  test.beforeAll(async ({browser}) => {
    if (!hasCreds) return;
    adminPage = await (await browser.newContext({viewport: {width: 1360, height: 1000}})).newPage();
    owner = await projectAgent("propietario", admin);
    bot = await botProxy(admin);
    env = botEnv(admin, routingRoot({departments: {[dep.ventas.id]: "sales-helper", [dep.soporte.id]: "support-helper"}}));
    await signIn(adminPage, admin, "propietario");
  });
  test.afterAll(() => bot?.close());

  test("the workflow is part of the generated project and runs on a schedule", () => {
    const file = join(admin.dir, "project/workflows/ext-biz-checkin.yaml");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toMatch(/^schedule: "[^"]+"/m);
  });

  test("a due check-in is handed to the bot of its department with the objective and the link to complete it", async () => {
    const result = await checkinOf(admin).checkin({env, mcp: owner.mcp, deliver: botTurn});
    // Ventas has two check-ins to prepare: the pending one that is due and the overdue one. Soporte has none.
    expect(result).toMatchObject({enabled: true, due: 2, sent: 2, uncertain: 0});
    expect(sentToBots.every((s) => s.bot === "sales-helper")).toBe(true);
    const first = sentToBots.find((s) => s.message.includes(`objective ${objective} `))!;
    expect(first.message).toContain(`${state.biz}/objetivos/${objective}`);
    expect(first.message).toMatch(/Do not complete the check-in/);
    expect(first.message).toContain("guardar_plan_objetivo");
    // Operaciones has no bot: it is skipped, not guessed.
    expect(result.skipped).toContainEqual({department: dep.operaciones.id, reason: "no_bot"});
  });

  test("the bot proposed a change to a lever and no check-in was completed", async () => {
    const checkins = await owner.mcp.call("listar_checkins", {objetivo_id: objective});
    const states = Object.fromEntries(checkins.map((c: any) => [c.id, c.estado]));
    expect(states["00000000-0000-4000-8000-000000007001"]).toBe("pendiente");
    expect(states["00000000-0000-4000-8000-000000007003"]).toBe("registrado");  // the one a person already recorded
    expect((await owner.mcp.call("listar_checkins", {objetivo_id: "00000000-0000-4000-8000-000000005002"})).map((c: any) => c.estado)).toEqual(["vencido"]);
    // A bot cannot complete one either: the tool is not in the proxy.
    expect(await bot.tools()).not.toContain("completar_checkin");
    expect(await bot.call("completar_checkin", {checkin_id: "00000000-0000-4000-8000-000000007001", resumen: "x", decisiones: "x"})).toMatchObject({error: expect.stringMatching(/not available to project bots/)});
    // The proposal waits for a person: the lever shows the pending change in the department view.
    const frame = await department(adminPage, dep.ventas.name);
    await expect(frame.locator('section[aria-labelledby="biz-levers"] li').filter({hasText: seed.recurring.name})).toContainText(/pending change: reinforce|cambio pendiente: reforzar/i, {timeout: 60_000});
  });

  test("each check-in is asked for once", async () => {
    const before = sentToBots.length;
    const again = await checkinOf(admin).checkin({env, mcp: owner.mcp, deliver: botTurn});
    expect(again).toMatchObject({enabled: true, due: 2, sent: 0});
    expect(sentToBots.length).toBe(before);
  });
});
