// The manual sign-in's button in a real Chromium. The sign-in page's own Content-Security-Policy applies to the whole form navigation
// (login -> Biz's authorization -> the callback -> the agent login on another host of the project), because Chromium enforces `form-action`
// on every redirect of a form submission. Without the agent login's origin in it, the last hop is blocked and the agent grant stays expired.
// docs/biz-67-reauthorize-recovery.md. Skips when Playwright or its Chromium is not installed (FYSO_BIZ_TEST_CHROMIUM names another binary).
const {test} = require('node:test');
const assert = require('node:assert/strict');
const nodeHttp = require('node:http');
const {expired, panel, snapshot, recovered} = require('./helpers/reauthorize.cjs');

test('regression: in Chromium the sign-in button reaches the agent login through Biz and the callback, and the grant is replaced', async t => {
  let chromium;
  try { ({chromium} = require('playwright')); } catch (error) { return t.skip(`Playwright is not available: ${error.code ?? error.message}`); }
  let browser;
  try {
    // `*.demo.test` is the project's domain: every host of it is this machine, over plain HTTP on the one port below.
    browser = await chromium.launch({headless: true, executablePath: process.env.FYSO_BIZ_TEST_CHROMIUM || undefined, args: ['--host-resolver-rules=MAP *.demo.test 127.0.0.1']});
  } catch (error) { return t.skip(`Chromium cannot be launched: ${String(error.message).split('\n')[0]}`); }
  t.after(() => browser.close());

  // The project's public hosts: the panel's routes are the real profile sessions behind `web`; the agent login is a page of its own.
  let web;
  const hops = [];
  const site = nodeHttp.createServer((req, res) => {
    const url = new URL(req.url, 'http://site.test'), host = (req.headers.host ?? '').split(':')[0];
    hops.push(`${req.method} ${url.pathname}`);
    if (host === 'biz.demo.test' && url.pathname === '/login') {
      res.writeHead(200, {'Content-Type': 'text/html'});
      return res.end('<!doctype html><title>agent login</title>');
    }
    // Biz's redirect_uri for the person's sign-in is the panel's public callback, which the panel's gateway serves as its profile callback.
    const path = url.pathname === '/extensions/biz/oauth/callback' ? '/api/ext/biz/profile/callback' : url.pathname;
    if (host !== 'panel.demo.test' || !path.startsWith('/api/ext/biz/profile/')) { res.writeHead(404); return res.end(); }
    web.request(path + url.search, req.method).then(answer => {
      // The session's cookies stay in the test's own jar, which stands for the browser's.
      const headers = Object.fromEntries(Object.entries(answer.headers ?? {}).filter(([name, value]) => typeof value === 'string' && name.toLowerCase() !== 'set-cookie'));
      res.writeHead(answer.status, headers);
      res.end(answer.body ?? '');
    }, error => { res.writeHead(500); res.end(String(error)); });
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { site.close(resolve); site.closeAllConnections(); }));
  const port = site.address().port, login = `http://biz.demo.test:${port}/login`;

  const state = await expired(t, {env: {FYSO_WEB_SCHEME: 'http', FYSO_HTTP_PORT: String(port)}});
  const {biz, project} = state;
  // The person's panel session was opened while Biz already asked to authorize again; their next one is an administrator's.
  biz.scenario('reauthorize');
  web = panel(project, biz);
  assert.equal((await web.signIn('/api/ext/biz/profile/login')).status, 303);
  const installed = snapshot(project.root);
  const sent = await web.policy('/login');
  assert.equal(sent.status, 303, 'the policy sends the person to the manual sign-in');
  assert.match(sent.location, new RegExp(`^http://panel\\.demo\\.test:${port}/api/ext/biz/profile/sign-in\\?error=reauthorize_required&return_to=`));
  biz.scenario('admin');

  const page = await (await browser.newContext()).newPage();
  const blocked = [];
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) blocked.push(message.text()); });
  page.on('requestfailed', request => blocked.push(`${request.url()}: ${request.failure()?.errorText}`));
  await page.goto(sent.location);
  hops.length = 0;
  await page.click('button[type="submit"]');
  try { await page.waitForURL(login, {timeout: 10_000}); } catch { /* the assertions below say what happened */ }

  assert.deepEqual(blocked, [], 'Chromium blocked a hop of the form navigation');
  assert.equal(page.url(), login, `the person ends on the agent login (hops: ${hops.join(', ')})`);
  assert.deepEqual(hops.filter(hop => !hop.includes('favicon')), ['POST /api/ext/biz/profile/login', 'GET /extensions/biz/oauth/callback', 'GET /login']);
  assert.equal(await page.title(), 'agent login');

  // The agent login opens for the administrator; the grant is replaced and the commands work again.
  assert.equal((await web.policy('/login')).status, 204);
  await recovered(t, state, installed);
});
