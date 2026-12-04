import { expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Project = { name: string; dir: string; port: number; age: string; user: string; password: string; panel: string };
export const state: { biz: string; org: string; logs: string; projects: { admin: Project; member: Project; member2?: Project } } =
  JSON.parse(readFileSync(process.env.E2E_STATE!, "utf8"));

// Personas come from the local stack's credentials.env, exported by run.sh (propietario = admin, miembro = member). Never logged.
const env = (n: string) => process.env[n] ?? "";
export const fakeFyso = { url: env("E2E_FAKE_FYSO_URL"), token: env("E2E_FAKE_FYSO_ADMIN_TOKEN") };
export const creds = {
  admin: { email: env("E2E_BIZ_ADMIN_EMAIL"), password: env("E2E_BIZ_ADMIN_PASSWORD") },
  member: { email: env("E2E_BIZ_MEMBER_EMAIL"), password: env("E2E_BIZ_MEMBER_PASSWORD") },
};
export const hasCreds = Boolean(creds.admin.email && creds.admin.password && creds.member.email && creds.member.password && fakeFyso.url && fakeFyso.token);
export const SKIP_REASON = "needs the local stack's credentials.env (run through run.sh; see README)";

/** Run a command in a disposable project with a clean environment (nothing of the caller's projects leaks in). */
export function sh(p: Project, cmd: string, opts: { allowFail?: boolean } = {}): string {
  return projectCommand(p, "bash", ["-c", cmd], opts);
}

export function projectCommand(p: Project, command: string, args: string[], opts: {allowFail?: boolean; input?: string} = {}): string {
  try {
    return execFileSync(command, args, {
      cwd: p.dir, encoding: "utf8", timeout: 300_000, input: opts.input, stdio: ["pipe", "pipe", "pipe"],
      env: { HOME: process.env.HOME!, PATH: process.env.PATH!, TERM: "dumb", LANG: "en_US.UTF-8", USER: process.env.USER ?? "e2e",
        MISE_SOPS_AGE_KEY_FILE: p.age, SOPS_AGE_KEY_FILE: p.age, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid",
        GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid" },
    });
  } catch (e: any) {
    if (opts.allowFail) return `${e.stdout ?? ""}${e.stderr ?? ""}`;
    // The tail of stderr names the failing step; the stack's disposable output only (no seed credentials).
    throw new Error(`${command} failed in ${p.name} (exit ${e.status ?? e.code}): ${String(e.stderr ?? "").trim().slice(-600)}`);
  }
}
/** Wait until the project's Dagu runs nothing (queued bot runs, scheduled snapshots) and git is free: their commits race the next step. */
export function settle(p: Project, timeoutMs = 180_000): void {
  const dagu = join(p.dir, ".data", "dagu", "data");
  const files = (dir: string): number => existsSync(dir) ? readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).length : 0;
  const idle = () => files(join(dagu, "proc")) + files(join(dagu, "queue")) === 0 && !existsSync(join(p.dir, ".git", "index.lock"));
  const until = Date.now() + timeoutMs;
  let quiet = 0;
  while (quiet < 2) {
    if (Date.now() > until) throw new Error(`${p.name} did not settle: Dagu runs still active`);
    quiet = idle() ? quiet + 1 : 0;
    execFileSync("sleep", ["1"]);
  }
}
/**
 * Put the extension under test back into a project. Applying the organization's setup installs the
 * extension copy that setup carries, which is whatever the admin had at its first publish on this
 * Biz stack; publishing again would carry that old copy forward. Copier renders only the *jinja
 * files, so the plain ones are copied from run.sh's source as they are.
 */
export function refreshExtension(p: Project): void {
  const src = process.env.EXT_SRC;
  if (!src) throw new Error("EXT_SRC is not set (run through run.sh)");
  projectCommand(p, "rsync", ["-a", "--exclude=*jinja*", `${join(src, "extensions", "biz")}/`, "extensions/biz/"]);
  sh(p, 'git add -A extensions/biz && { git diff --cached --quiet || git commit -q -m "ext: biz under test"; }');
}
export const secretNames = (p: Project) => sh(p, "mise exec -- sops decrypt --output-type json secrets.enc.yaml").match(/"([A-Z][A-Z0-9_]*)":/g)?.map((s) => s.replace(/["':]/g, "")) ?? [];
export const grantFile = (p: Project) => join(p.dir, ".data/ext/biz/profile-oauth.json");
export const hasGrant = (p: Project) => existsSync(grantFile(p));
export const readFile = (p: Project, rel: string) => readFileSync(join(p.dir, rel), "utf8");

export function restoreFrozenSetup(p: Project) {
  const {readState} = require(join(p.dir, "extensions/biz/managed-setup.cjs"));
  const env = {FYSO_DATA: join(p.dir, ".data")};
  const before = readState(env);
  if (!before.frozen && !before.restoreSecrets) return;
  settle(p);
  const result = JSON.parse(sh(p, "mise run biz:setup:sync").trim().split("\n").at(-1)!);
  // A failed sync names only its step: the tail of the same update says why.
  const why = result.status === "applied" ? "" : sh(p, "mise run dist:update 2>&1 | grep -v ' INF ' | tail -12", {allowFail: true});
  expect(result.status, `reactivation must finish applying the setup: ${JSON.stringify(result).slice(0, 300)} ${why}`).toBe("applied");
  expect(Boolean(result.teams?.error), "managed team delivery must complete during reactivation").toBe(false);
  const after = readState(env);
  expect([after.frozen, after.restoreSecrets]).toEqual([false, false]);
}

/**
 * The project's own web login (tinyauth at auth.<domain>) with the local password. The login page opens Fyso Business
 * by itself when reached with a return address, so the password form is opened directly, as the emergency key would be.
 * Without a Biz profile session the policy then redirects the panel to the extension's sign-in page.
 */
export async function webLogin(page: Page, p: Project, path = "/?lang=en") {
  await page.goto(p.panel.replace("//panel.", "//auth.") + "/login");
  const user = page.getByPlaceholder(/username|usuario/i);
  // Either the login form (no session yet) or, with a session, the login's signed-in page.
  await user.waitFor({ timeout: 30_000 }).catch(() => undefined);
  if (await user.isVisible()) {
    await user.fill(p.user);
    await page.getByPlaceholder(/password|contraseña/i).fill(p.password);
    await page.getByRole("button", { name: /^(log ?in|iniciar sesión)$/i }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30_000 });
  }
  await page.goto(`${p.panel}${path}`);

}

export const signInButton = (page: Page) => page.getByRole("button", { name: /continue with fyso biz|continuar con fyso biz/i });
// React can hydrate the login form between the two fills. Retry a client-side empty-field
// error once, but never resubmit a login that Biz has already answered.
async function submitBizLogin(page: Page, who: { email: string; password: string }) {
  const form = page.locator("form").filter({has: page.locator('input[type="email"]')});
  for (let attempt = 0; attempt < 2; attempt++) {
    const email = form.locator('input[type="email"]');
    const password = form.locator('input[type="password"]');
    await email.clear();
    await password.clear();
    await email.fill(who.email).catch(() => { throw Error("Could not fill the Biz email field"); });
    await password.fill(who.password).catch(() => { throw Error("Could not fill the Biz password field"); });
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === new URL("/api/auth/login", state.biz).href && r.request().method() === "POST",
        {timeout: 15_000}).catch(() => null),
      form.locator('button[type="submit"]').click(),
    ]);
    if (response) return response.status();
    if (!(await form.locator('input[aria-invalid="true"]').count())) break;
  }
  throw Error("The Biz form did not submit a login request");
}

/** Follow both OAuth redirects. Only an interactive consent screen needs a click. */
export async function bizSignInAndConsent(page: Page, who: { email: string; password: string }, project: Project) {
  const panel = new URL(project.panel).origin;
  const biz = new URL(state.biz).origin;
  const allow = page.getByRole("button", { name: /^(autorizar|authorize|allow|permitir)$/i });
  let loginStatus: number | undefined;
  let consent = false;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const url = new URL(page.url());
    if (url.origin === panel && url.pathname === "/" && await page.locator("#main").isVisible()) return {loginStatus, consent};
    if (url.origin === biz) {
      if (loginStatus === undefined && await page.locator('input[type="email"]').isVisible()) {
        loginStatus = await submitBizLogin(page, who);
        if (loginStatus !== 200) return {loginStatus, consent};
      } else if (await allow.isVisible()) {
        consent = true;
        await allow.click({timeout: 1500}).catch(() => undefined); // The automatic redirect can win the race.
      }
    } else if (url.hostname.startsWith("auth.") && await page.getByPlaceholder(/username|usuario/i).isVisible()) {
      throw Error("The gateway showed its password form during Biz sign-in");
    }
    await page.waitForTimeout(200);
  }
  throw Error("Biz sign-in did not reach the project panel");
}

export function bizFrame(page: Page) { return page.frameLocator('iframe[title="Fyso Biz"], iframe[src*="extensions/biz"]'); }
/** The local stack's fake Fyso: take a person's access away (and give it back). `deactivate` freezes them in Biz's report. */
export async function setPersonActive(email: string, active: boolean) {
  const response = await bizFetch(`${fakeFyso.url}/__admin/users/${active ? "reactivate" : "deactivate"}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${fakeFyso.token}` }, body: JSON.stringify({ email }),
  });
  expect(response.status, `fake-fyso ${active ? "reactivate" : "deactivate"}`).toBe(200);
}

/** Evidence: with E2E_SHOTS_DIR set, save a PNG of the page (panel and the Biz frame in it). Never of a sign-in form. */
export async function shot(page: Page, name: string) {
  const dir = process.env.E2E_SHOTS_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

/**
 * fetch for the test's own calls to the local Biz (wrangler). It closes idle keep-alive connections,
 * and Node's fetch can reuse one just as it closes ("other side closed") after a long shell step:
 * the request never reached Biz, so it is sent once more on a fresh connection.
 */
export const bizFetch: typeof fetch = async (input, init) => {
  try { return await fetch(input, init); } catch (error) {
    const cause = String((error as { cause?: unknown }).cause ?? "");
    if (!/other side closed|ECONNRESET/i.test(cause)) throw error;
    return await fetch(input, init);
  }
};
