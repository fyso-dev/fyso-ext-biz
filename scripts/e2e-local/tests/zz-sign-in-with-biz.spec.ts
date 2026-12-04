import { expect, test, type Page } from "@playwright/test";
import { bizFetch, bizSignInAndConsent, creds, fakeFyso, hasCreds, SKIP_REASON, state } from "./helpers";

// One Fyso Business step instead of the local password: the web login sends the person to Biz (its `fyso-biz`
// provider, registered by the connection hook), and the panel's own Biz sign-in starts by itself afterwards.
// Runs after the sweep (file order): it signs the member in again, which replaces their earlier panel session.
test.describe.configure({ mode: "serial" });

/** Open the panel in a fresh browser and act only on Biz's pages; returns every page the person saw and what they did. */
async function signInWithBiz(page: Page, who: { email: string; password: string }) {
  const p = state.projects.member;
  const seen: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    const url = new URL(frame.url());
    seen.push(url.hostname.split(".")[0] + url.pathname);
  });
  await page.goto(p.panel + "/");
  const {loginStatus, consent} = await bizSignInAndConsent(page, who, p);
  return {seen, loginStatus, consent};
}

async function membership(email: string, member: boolean) {
  const response = await bizFetch(`${fakeFyso.url}/__admin/users/${member ? "restore-membership" : "remove-membership"}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${fakeFyso.token}` }, body: JSON.stringify({ email }),
  });
  expect(response.status, `fake-fyso membership ${member}`).toBe(200);
}

test.describe("sign in with Fyso Business", () => {
  test.skip(!hasCreds, SKIP_REASON);

  test("a member reaches the panel and their departments with Fyso Business only, never the password", async ({ page }) => {
    const { seen, loginStatus, consent } = await signInWithBiz(page, creds.member);
    expect(loginStatus).toBe(200);
    expect(new URL(page.url()).origin).toBe(new URL(state.projects.member.panel).origin);
    const access = await page.request.get(`${state.projects.member.panel}/api/panel-access`);
    expect(access.status()).toBe(200);
    expect((await access.json()).departments?.length).toBeGreaterThan(0);
    // The panel's own sign-in page was never shown: it started by itself.
    expect(seen.filter((s) => s.startsWith("panel") && s.includes("sign-in"))).toEqual([]);
    test.info().annotations.push({ type: "pages", description: `Biz login (consent screen: ${consent}) | ${seen.join(" > ")}` });
  });

  test("someone no longer in the organization opens nothing", async ({ page }) => {
    await membership(creds.member.email, false);
    try {
      const {loginStatus} = await signInWithBiz(page, creds.member);
      expect(loginStatus).toBe(401);
      const p = state.projects.member;
      for (const path of ["/config/project.json", "/api/ext/biz/status", "/api/panel-access"]) {
        const response = await page.request.get(`${p.panel}${path}`, { maxRedirects: 0 });
        if (path === "/api/panel-access") expect((await response.json().catch(() => ({}))).departments ?? []).toEqual([]);
        else expect([401, 403], path).toContain(response.status());
      }
    } finally {
      await membership(creds.member.email, true);
    }
  });
});
