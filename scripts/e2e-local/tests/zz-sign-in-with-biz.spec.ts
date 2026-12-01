import { expect, test, type Page } from "@playwright/test";
import { creds, fakeFyso, hasCreds, SKIP_REASON, state } from "./helpers";

// One Fyso Business step instead of the local password: the web login sends the person to Biz (its `fyso-biz`
// provider, registered by the connection hook), and the panel's own Biz sign-in starts by itself afterwards.
// Runs after the sweep (file order): it signs the member in again, which replaces their earlier panel session.
test.describe.configure({ mode: "serial" });

/** Open the panel in a fresh browser and act only on Biz's pages; returns every page the person saw and what they did. */
async function signInWithBiz(page: Page, who: { email: string; password: string }) {
  const p = state.projects.member;
  const seen: string[] = [], actions: string[] = [];
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) seen.push(new URL(frame.url()).host.split(".")[0] + new URL(frame.url()).pathname); });
  await page.goto(`${p.panel}/`);
  const biz = new URL(state.biz).host;
  for (let step = 0; step < 40; step++) {
    await page.waitForTimeout(700);
    const url = new URL(page.url());
    if (url.host.startsWith("panel.") && !url.pathname.includes("sign-in")) break;
    if (url.host.startsWith("auth.") && /\/(unauthorized|error)/.test(url.pathname)) break;
    if (await page.getByPlaceholder(/username|usuario/i).isVisible().catch(() => false)) { actions.push("password form"); break; }
    if (url.host !== biz) continue;
    const email = page.locator('input[type="email"]');
    if (await email.isVisible().catch(() => false)) {
      if (actions.includes("biz login")) { actions.push("biz refused the sign-in"); break; }
      actions.push("biz login");
      await email.fill(who.email);
      await page.locator('input[type="password"]').fill(who.password);
      await page.locator('button[type="submit"]').click();
      continue;
    }
    const allow = page.getByRole("button", { name: /^(autorizar|authorize|allow|permitir)$/i });
    if (await allow.isVisible().catch(() => false)) {
      actions.push("biz consent");
      for (let i = 0; i < 5 && new URL(page.url()).host === biz; i++) { await allow.click().catch(() => undefined); await page.waitForTimeout(1500); }
    }
  }
  return { seen, actions, page };
}

async function membership(email: string, member: boolean) {
  const response = await fetch(`${fakeFyso.url}/__admin/users/${member ? "restore-membership" : "remove-membership"}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${fakeFyso.token}` }, body: JSON.stringify({ email }),
  });
  expect(response.status, `fake-fyso membership ${member}`).toBe(200);
}

test.describe("sign in with Fyso Business", () => {
  test.skip(!hasCreds, SKIP_REASON);

  test("a member reaches the panel and their departments with Fyso Business only, never the password", async ({ browser }) => {
    const context = await browser.newContext();
    const { seen, actions, page } = await signInWithBiz(await context.newPage(), creds.member);
    expect(actions, `pages: ${seen.join(" > ")}`).not.toContain("password form");
    expect(actions[0]).toBe("biz login");
    expect(new URL(page.url()).host).toMatch(/^panel\./);
    const access = await page.request.get(`${state.projects.member.panel}/api/panel-access`);
    expect(access.status()).toBe(200);
    expect((await access.json()).departments?.length).toBeGreaterThan(0);
    // The panel's own sign-in page was never shown: it started by itself.
    expect(seen.filter((s) => s.startsWith("panel") && s.includes("sign-in"))).toEqual([]);
    test.info().annotations.push({ type: "pages", description: `${actions.join(", ")} | ${seen.join(" > ")}` });
    await context.close();
  });

  test("someone no longer in the organization opens nothing", async ({ browser }) => {
    await membership(creds.member.email, false);
    try {
      const context = await browser.newContext();
      const { page } = await signInWithBiz(await context.newPage(), creds.member);
      const p = state.projects.member;
      for (const path of ["/config/project.json", "/api/ext/biz/status", "/api/panel-access"]) {
        const response = await page.request.get(`${p.panel}${path}`, { maxRedirects: 0 });
        if (path === "/api/panel-access") expect((await response.json().catch(() => ({}))).departments ?? []).toEqual([]);
        else expect([401, 403], path).toContain(response.status());
      }
      await context.close();
    } finally {
      await membership(creds.member.email, true);
    }
  });
});
