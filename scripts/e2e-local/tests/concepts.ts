import {expect, type FrameLocator, type Page} from "@playwright/test";
import {spawn} from "node:child_process";
import {existsSync, mkdtempSync, mkdirSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {bizFetch, bizFrame, bizSignInAndConsent, state, webLogin, type Project} from "./helpers";
import {config, persona} from "./personas";

/** What the local Biz seed (fyso-business infra/local/seed/organizacion.json) holds. Names are the seed's own, in Spanish. */
export const dep = {
  ventas: {id: "00000000-0000-4000-8000-0000000000d1", name: "Ventas"},
  operaciones: {id: "00000000-0000-4000-8000-0000000000d2", name: "Operaciones"},
  soporte: {id: "00000000-0000-4000-8000-0000000000d4", name: "Soporte"},
};
export const seed = {
  objective: {id: "00000000-0000-4000-8000-000000005001", name: "Cerrar más ventas, más rápido"},
  krCoverage: {id: "00000000-0000-4000-8000-000000006001", name: "Cobertura de cuentas calificadas (%)"},
  krCycle: {id: "00000000-0000-4000-8000-000000006002", name: "Reducir el cierre de ventas (semanas)"},
  krSatisfaction: {id: "00000000-0000-4000-8000-000000006003", name: "Alcanzar satisfacción 8 en clientes nuevos"},
  // Levers of the objective "Cerrar más ventas, más rápido".
  recurring: {id: "00000000-0000-4000-8000-000000008101", name: "Seguimiento semanal de oportunidades abiertas"},
  singleApproved: {id: "00000000-0000-4000-8000-000000008102", name: "Calificar la cartera de cuentas inactivas"},
  singleReinforced: {id: "00000000-0000-4000-8000-000000008103", name: "Guion de primera llamada con presupuesto y plazo"},
  proposed: {id: "00000000-0000-4000-8000-000000008104", name: "Plantilla de propuesta comercial"},
  renewals: {id: "00000000-0000-4000-8000-000000008105", name: "Recordatorios de renovación"},
  noteDiscounts: "Descuentos solo con aprobación de la dirección",
  noteOrganization: "Somos una distribuidora B2B de insumos de oficina",
  noteSupport: "Soporte responde en horario hábil",
  // The learning a closed request of Ventas left behind (note 9002, from request a005).
  noteLearning: "Calificar cuentas inactivas rinde",
  doneRequestId: "00000000-0000-4000-8000-00000000a005",
};

/** Tab names in both languages. */
export const TAB = {
  teams: /^(teams|equipos)$/i,
  department: /^(department|departamento)$/i,
  work: /^(work|trabajo)$/i,
  context: /^(context|contexto)$/i,
};

export const agentGrant = (p: Project) => join(p.dir, ".data/ext/biz/oauth.json");
const ext = (p: Project, file: string) => require(join(p.dir, "extensions/biz", `${file}.cjs`));

/**
 * The project's own agent connection (what its bots use), provisioning it with a real OAuth grant the first time. A second
 * grant would give Biz two agents with the same name, so an existing one is reused.
 */
export async function projectAgent(key: string, p: Project) {
  if (!existsSync(agentGrant(p))) await persona(key, p, {profile: false});
  const env = {FYSO_PROJECT: p.name, FYSO_BIZ_URL: state.biz, FYSO_DATA: join(p.dir, ".data"), FYSO_BIZ_ACCESS_ORGANIZATION: state.org};
  const auth = ext(p, "auth").store({env});
  const mcp = ext(p, "biz").client(state.biz, await auth.accessToken(), bizFetch, {oauth: true});
  await mcp.initialize();
  return {mcp, identity: `Fyso project ${p.name}`};
}

/** Another person's agent: an isolated grant, so it never replaces the project's own. */
export async function otherAgent(key: string, p: Project) {
  const who = await persona(key, p, {isolated: true, profile: false});
  await who.mcp.initialize();
  return who.mcp;
}

/** Sign a person in through the real flow (project login, Biz login, consent) and open the Biz extension. */
export async function signIn(page: Page, p: Project, key: string) {
  await webLogin(page, p);
  const {loginStatus} = await bizSignInAndConsent(page, config().persona(key), p);
  expect(loginStatus, `Biz sign-in of ${key}`).toBe(200);
  await open(page, p);
}
export async function open(page: Page, p: Project) {
  await page.goto(`${p.panel}/?lang=en#/extensions/biz/overview`);
  await expect(bizFrame(page).getByRole("tab", {name: /^(teams|equipos)$/i})).toBeVisible({timeout: 60_000});
}
export async function tab(page: Page, name: RegExp): Promise<FrameLocator> {
  const frame = bizFrame(page);
  await frame.getByRole("tab", {name}).click();
  return frame;
}
/** The Department tab with one department chosen (a person with a single department gets it opened by the page). */
export async function department(page: Page, name: string): Promise<FrameLocator> {
  const frame = bizFrame(page);
  const picker = frame.locator(".biz-picker select");
  await frame.getByRole("tab", {name: TAB.department}).click();
  await frame.locator(".biz-picker select, .biz-picker .pill").first().waitFor({timeout: 60_000});
  if (await picker.count()) {
    await expect(picker.locator("option").nth(1)).toBeAttached({timeout: 60_000});
    await picker.selectOption({label: name});
    // The read for the chosen department is under way once the picker holds it; wait for it to settle.
    await expect(picker.locator("option:checked")).toHaveText(name);
    await expect(frame.locator(".biz-picker button", {hasText: /^(refresh|actualizar)$/i})).toBeEnabled({timeout: 60_000});
  }
  await expect(frame.getByRole("heading", {name: /indicators|indicadores/i})).toBeVisible({timeout: 60_000});
  return frame;
}

const origin = (p: Project) => p.panel;
/** A read of the extension's same-origin API with the person's panel session. */
export async function apiGet(page: Page, p: Project, path: string) {
  const response = await page.request.get(`${origin(p)}/api/ext/biz/${path}`, {maxRedirects: 0});
  return {status: response.status(), body: await response.json().catch(() => ({}))};
}
export async function apiPost(page: Page, p: Project, path: string, data: object) {
  const response = await page.request.post(`${origin(p)}/api/ext/biz/${path}`, {data, headers: {Origin: origin(p)}, maxRedirects: 0});
  return {status: response.status(), body: await response.json().catch(() => ({}))};
}

/** The bot's own way into Biz: the stdio MCP proxy a bot loads as `fyso-biz`. One JSON-RPC call at a time. */
export async function botProxy(p: Project) {
  const child = spawn("framework/scripts/run-ext.sh", ["biz", "--", "node", "extensions/biz/mcp-proxy.cjs"], {
    cwd: p.dir, stdio: ["pipe", "pipe", "ignore"],
    env: {HOME: process.env.HOME!, PATH: process.env.PATH!, TERM: "dumb", LANG: "en_US.UTF-8", USER: process.env.USER ?? "e2e",
      MISE_SOPS_AGE_KEY_FILE: p.age, SOPS_AGE_KEY_FILE: p.age},
  });
  let buffer = "", next = 1;
  const waiting = new Map<number, (message: any) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let line: number;
    while ((line = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, line).trim(); buffer = buffer.slice(line + 1);
      if (!text) continue;
      try { const message = JSON.parse(text); waiting.get(message.id)?.(message); waiting.delete(message.id); } catch { /* not a JSON-RPC line */ }
    }
  });
  const request = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => reject(new Error(`bot proxy: no answer to ${method}`)), 60_000);
    waiting.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({jsonrpc: "2.0", id, method, params})}\n`);
  });
  await request("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "e2e-bot-stub", version: "1"}});
  return {
    tools: async () => ((await request("tools/list")).result.tools as {name: string}[]).map((t) => t.name),
    /** The tool's JSON answer; a refusal comes back as `{error}`. */
    call: async (name: string, args: object = {}) => {
      const message = await request("tools/call", {name, arguments: args});
      if (message.error) return {error: message.error.message as string};
      const text = message.result?.content?.find((c: any) => c.type === "text")?.text;
      try { return JSON.parse(text); } catch { return {text}; }
    },
    close: () => { child.kill(); },
  };
}

/** A temporary project root holding only `project/biz-dispatch.json`, so a test routes work without touching the project's own configuration. */
export function routingRoot(routes: {default?: string; departments?: Record<string, string>}) {
  const root = mkdtempSync(join(process.env.E2E_WORK || tmpdir(), "routing-"));
  mkdirSync(join(root, "project"), {recursive: true});
  writeFileSync(join(root, "project/biz-dispatch.json"), JSON.stringify({enabled: true, ...routes}));
  return root;
}
/** The runtime variables the extension's own dispatch and check-in code reads, over a data directory of the test's own. */
export function botEnv(p: Project, root: string) {
  return {
    FYSO_ROOT: root, FYSO_DATA: mkdtempSync(join(process.env.E2E_WORK || tmpdir(), "bot-data-")), FYSO_OMB_PORT: String(p.port + 4),
    FYSO_BIZ_URL: state.biz, FYSO_BIZ_ACCESS_ORGANIZATION: state.org, FYSO_PROJECT: p.name,
  };
}
export const unique = (label: string) => `${label} ${new Date().toISOString().slice(11, 19)}-${Math.random().toString(36).slice(2, 6)}`;
