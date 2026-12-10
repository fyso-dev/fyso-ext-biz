'use strict';
// Biz-managed access with ONE authority per environment (framework D115, FYSO_AUTH_MODE=managed), end to end:
// the configuration THIS repo generates, behind a real Caddy running the framework's own gateway template.
//
// Run: `npm run test:gateway` (tier 3, outside `npm test`: it starts uvx and Caddy, which the tier-1 isolation forbids).
// It skips cleanly without `uvx` (the pinned Copier, as tests/test_packaging.py), without a `caddy` binary
// (FYSO_TEST_CADDY, or `caddy` on PATH) or without the framework template (FYSO_FRAMEWORK_TEMPLATE, or the
// sibling single-auth-mode worktree of the framework).
//
// Verified with the REAL thing
//  - Copier renders this repo's slots for a managed install, a panel-publication install and an install without
//    an organization: FYSO_AUTH_MODE, and which session slot files exist.
//  - Caddy 2 with the framework's template/Caddyfile and template/framework/caddy, and THIS repo's rendered
//    session.caddy, session-end.caddy, authorize.caddy and panel-access.caddy (including the cookie strip regex).
//  - The Biz extension's own HTTP handler (gateway.cjs panelHandler: /session/check, /project-access/check and the
//    profile routes) with the real profile sessions, project policy, access client and OAuth client.
//  - The browser's side: a cookie jar that honours Domain, Max-Age and host-only, and the redirects the gateway sends.
// Mocked
//  - Fyso Biz itself (tests/helpers fakeBiz: OAuth endpoints, userinfo, access reports) and the clock.
//  - Tinyauth: a recording stand-in that must never be asked; and OpenMausBot: an upstream that echoes its request.
//  - The extension is reached on plain loopback TCP (the `ext-tcp.caddy` trick of the framework's own fixture)
//    instead of its Unix socket, and the person's sign-in at Biz is the test calling the callback with a code.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), net = require('node:net');
const {spawn, spawnSync} = require('node:child_process');
const {fakeBiz, harness} = require('../helpers/index.cjs');
const {profileSessions} = require('../../extensions/biz/profile-session.cjs');
const {projectPolicy} = require('../../extensions/biz/project-policy.cjs');
const {mcpPolicy} = require('../../extensions/biz/mcp-policy.cjs');
const {panelHandler} = require('../../extensions/biz/gateway.cjs');

const repo = path.resolve(__dirname, '../..');
const caddy = process.env.FYSO_TEST_CADDY || 'caddy';
const hasCaddy = spawnSync(caddy, ['version'], {encoding: 'utf8'}).status === 0;
const hasUvx = spawnSync('uvx', ['--version'], {encoding: 'utf8'}).status === 0;
const sibling = path.resolve(repo, '../../agentic-framework.worktrees/single-auth-mode/template');
const template = process.env.FYSO_FRAMEWORK_TEMPLATE || (fs.existsSync(sibling) ? sibling : null);
const hasTemplate = Boolean(template) && fs.existsSync(path.join(template, 'Caddyfile')) && fs.existsSync(path.join(template, 'framework/caddy'));
const skip = !hasUvx ? 'uvx (the pinned Copier) is not available'
  : !hasCaddy ? 'no caddy binary (FYSO_TEST_CADDY or PATH)'
  : !hasTemplate ? 'no framework template (FYSO_FRAMEWORK_TEMPLATE)' : false;

// ---- Rendering this repo's slots (the real Copier consumer) ---------------------------------------------------------

const scenarios = {
  managed: {biz_access_organization: 'acme'},
  publication: {biz_access_organization: 'acme', panel_publication: true, publication_service: 'https://publish.example.com',
    biz_sso_client_id: 'client', biz_sso_email: 'person@example.com'},
  local: {},
};
/** Renders each scenario into its own folder of a temporary directory (a host with panel API 6 and access API 4), once. */
let rendered = null;
function render() {
  if (rendered) return rendered;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-managed-render-'));
  for (const name of Object.keys(scenarios)) {
    const host = path.join(base, name);
    fs.mkdirSync(path.join(host, 'framework/panel'), {recursive: true});
    fs.writeFileSync(path.join(host, 'framework/panel/extension-api.json'), '{"version":6}\n');
    fs.writeFileSync(path.join(host, 'framework/panel/access-api.json'), '{"version":4}\n');
    fs.writeFileSync(path.join(host, '.copier-answers.yml'), 'port_base: 6100\n');
  }
  for (const [name, data] of Object.entries(scenarios)) {
    const answers = Object.entries(data).flatMap(([key, value]) => ['--data', `${key}=${value}`]);
    const run = spawnSync('uvx', ['--from', 'copier==9.19.1', 'copier', 'copy', '--trust', '--defaults', '--vcs-ref', 'HEAD', ...answers, repo, path.join(base, name)],
      {encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe']});
    assert.equal(run.status, 0, run.stderr);
  }
  process.once('exit', () => fs.rmSync(base, {recursive: true, force: true}));
  return rendered = base;
}

// ---- The browser, the gateway and the fakes -------------------------------------------------------------------------

const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); }); });
const listen = handler => new Promise(resolve => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s)); });
const DOMAIN = 't.localhost';

/** A browser's cookie jar and requests (redirects are not followed: each test step says what the gateway answered). */
function browser(port) {
  const jar = [];
  const hostOf = host => host.split(':')[0];
  const matches = (cookie, host) => cookie.domain ? host === cookie.domain || host.endsWith(`.${cookie.domain}`) : host === cookie.host;
  const store = (host, line) => {
    const [pair, ...attributes] = line.split(';').map(part => part.trim());
    const [name, ...value] = pair.split('=');
    const attr = key => attributes.find(a => a.toLowerCase().startsWith(`${key}=`))?.split('=').slice(1).join('=');
    const cookie = {name, value: value.join('='), host, domain: attr('domain')?.replace(/^\./, '').toLowerCase() ?? null};
    const at = jar.findIndex(c => c.name === name && c.host === host && c.domain === cookie.domain);
    if (at >= 0) jar.splice(at, 1);
    if (attr('max-age') !== '0' && cookie.value) jar.push(cookie);
  };
  const request = (host, {method = 'GET', path: target = '/', headers = {}, body, cookies = true} = {}) => new Promise((resolve, reject) => {
    const hostport = `${host}:${port}`, name = hostOf(host);
    const cookie = [...(cookies ? jar.filter(c => matches(c, name)).map(c => `${c.name}=${c.value}`) : []), headers.Cookie].filter(Boolean).join('; ');
    const req = http.request({host: '127.0.0.1', port, method, path: target,
      headers: {...headers, Host: hostport, ...(method !== 'GET' ? {Origin: `http://${hostport}`} : {}), ...(cookie ? {Cookie: cookie} : {})}}, res => {
      let text = '';
      res.on('data', chunk => text += chunk);
      res.on('end', () => {
        for (const line of [].concat(res.headers['set-cookie'] ?? [])) store(name, line);
        resolve({status: res.statusCode, headers: res.headers, body: text, json: () => JSON.parse(text)});
      });
    });
    req.on('error', reject);
    req.end(body);
  });
  return {jar, request, cookie: name => jar.find(c => c.name === name)?.value};
}

/**
 * A running environment in `managed` mode: Caddy, the real extension handler and the fakes. `fn` gets
 * `{browser, port, enroll, seen, apps, panel, omb, auth}`; `enroll(subject, {name, email})` is the next person Biz signs in.
 */
async function managedEnvironment(t, rendered, fn) {
  const port = await freePort(), admin = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-managed-gateway-'));
  const put = (file, text) => { const target = path.join(root, file); fs.mkdirSync(path.dirname(target), {recursive: true}); fs.writeFileSync(target, text); };

  const h = harness(t, {grant: false, project: {env: {FYSO_WEB_SCHEME: 'http', FYSO_WEB_DOMAIN: DOMAIN, FYSO_HTTP_PORT: String(port)}}});
  const profiles = profileSessions({env: h.env, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}, log() {}});
  const policy = projectPolicy({env: h.env, profiles, access: h.access, root: h.root, now: h.clock.now});
  const mcp = mcpPolicy({env: h.env, profiles, access: h.access});
  const api = (req, res) => res.writeHead(404).end();
  const extension = await listen(panelHandler({api, profiles, policy, mcp}));

  // Biz's token endpoint: each authorization code is redeemed by the next enrolled person.
  const waiting = [];
  let issued = 0;
  h.biz.always('oauth.token', call => {
    if (call.body?.grant_type !== 'authorization_code') return fakeBiz.ok({});
    const next = waiting.shift();
    if (!next) return fakeBiz.http(400, {error: 'invalid_grant'});
    const token = `tok-${++issued}`;
    h.biz.person(token, {scenario: 'member', sub: next.subject, capabilities: next.capabilities ?? ['app:panel', 'app:omb', 'action:bots:list']});
    h.biz.queue('identity', fakeBiz.ok({sub: next.subject, scope: 'framework_access', organization: 'acme', ...(next.name && {nombre: next.name}), ...(next.email && {email: next.email})}));
    return fakeBiz.ok({access_token: token, token_type: 'bearer', expires_in: 3600, scope: 'framework_access', refresh_token: `refresh-${issued}`});
  });
  const enroll = (subject, person = {}) => { waiting.push({subject, ...person}); };

  // Tinyauth (the web login): recorded, and never asked in managed mode.
  const seen = {login: []};
  const login = await listen((req, res) => {
    seen.login.push(`${req.method} ${req.url}`);
    if (req.url === '/api/auth/caddy') { res.writeHead(200, {'Remote-User': 'admin', 'Remote-Name': 'Admin', 'Remote-Email': '', 'Remote-Groups': ''}); return res.end(); }
    res.writeHead(200).end('local login');
  });
  // OpenMausBot (and Dagu): echoes what it received.
  const app = await listen((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({url: req.url, headers: req.headers})); });

  fs.cpSync(path.join(template, 'framework/caddy'), path.join(root, 'framework/caddy'), {recursive: true});
  fs.copyFileSync(path.join(template, 'Caddyfile'), path.join(root, 'Caddyfile'));
  put('panel/index.html', '<!doctype html>panel');
  const extPort = extension.address().port;
  put('framework/caddy/ext-tcp.caddy', `(fyso_ext_upstream) {\n reverse_proxy 127.0.0.1:${extPort}\n}\n(fyso_ext_forward_auth) {\n forward_auth 127.0.0.1:${extPort} {\n  uri {args[1]}\n  {block}\n }\n}\n`);
  // This repo's rendered gateway files, exactly as a managed install generates them.
  for (const file of ['session.caddy', 'session-end.caddy', 'authorize.caddy', 'panel-access.caddy']) {
    put(`extensions/biz/${file}`, fs.readFileSync(path.join(rendered, 'managed/extensions/biz', file), 'utf8'));
  }
  const env = {...process.env, FYSO_ROOT: root, FYSO_DATA: path.join(root, '.data'), FYSO_PANEL_ROOT: path.join(root, 'panel'),
    FYSO_CADDY_ADMIN_PORT: String(admin), FYSO_HTTP_PORT: String(port), FYSO_WEB_DOMAIN: DOMAIN, FYSO_EXT_NETWORK: 'tcp',
    FYSO_AUTH_UPSTREAM: `127.0.0.1:${login.address().port}`, FYSO_MCP_SOCKET: 'mcp.sock', FYSO_CONNECTOR_SETUP_SOCKET: 'c.sock',
    FYSO_DAGU_PORT: String(app.address().port), FYSO_OMB_PORT: String(app.address().port), FYSO_OMB_TOKEN: 'omb-token', FYSO_DAGU_AUTH: 'Basic dGVjaA==',
    FYSO_BIND: '127.0.0.1', FYSO_WEB_PORT_SUFFIX: `:${port}`, FYSO_AUTH_MODE: 'managed'};
  const child = spawn(caddy, ['run', '--config', path.join(root, 'Caddyfile'), '--adapter', 'caddyfile'],
    {env, stdio: ['ignore', 'ignore', process.env.FYSO_TEST_DEBUG ? 'inherit' : 'ignore']});
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
      if (!up) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(up, 'the gateway did not start');
    await fn({port, enroll, seen, panel: `panel.${DOMAIN}`, omb: `omb.${DOMAIN}`, auth: `auth.${DOMAIN}`, browser: browser(port), h});
  } finally {
    child.kill();
    for (const server of [extension, login, app]) server.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
}

const ADMIN_COOKIE = 'tinyauth-session-x=admin-session';

/** The person's sign-in as a browser does it: the sign-in page, Biz's authorization page, and the callback with its code. */
async function signIn(b, {panel, port}) {
  const start = await b.request(panel, {path: '/extensions/biz/sign-in'});
  assert.equal(start.status, 303, 'the sign-in page goes straight to Biz');
  const biz = new URL(start.headers.location);
  assert.equal(biz.origin + biz.pathname, 'https://biz.test/oauth/authorize');
  const callback = new URL(biz.searchParams.get('redirect_uri'));
  assert.equal(callback.pathname, '/extensions/biz/oauth/callback');
  assert.equal(callback.port, String(port));
  // Biz signs the person in and sends the browser back with a code.
  const back = await b.request(panel, {path: `${callback.pathname}?state=${encodeURIComponent(biz.searchParams.get('state'))}&code=code`});
  return {start, back};
}

test('the managed install renders the mode and the session slots; publication and no organization do not', {skip}, () => {
  const rendered = render();
  const slots = ['session.caddy', 'session-end.caddy'];
  const mode = name => fs.readFileSync(path.join(rendered, name, '.config/mise/conf.d/ext-biz.toml'), 'utf8').match(/^FYSO_AUTH_MODE = "(.*)"$/m)?.[1] ?? null;
  assert.equal(mode('managed'), 'managed');
  for (const slot of slots) assert.ok(fs.existsSync(path.join(rendered, 'managed/extensions/biz', slot)), slot);
  const session = fs.readFileSync(path.join(rendered, 'managed/extensions/biz/session.caddy'), 'utf8');
  assert.match(session, /import fyso_ext_forward_auth biz \/session\/check \{\s*copy_headers Remote-User Remote-Name Remote-Email Remote-Groups X-Fyso-Session-Public\s*\}/);
  assert.match(fs.readFileSync(path.join(rendered, 'managed/extensions/biz/session-end.caddy'), 'utf8'), /rewrite \* \/profile\/logout\s+import fyso_ext_upstream biz/);
  assert.match(fs.readFileSync(path.join(rendered, 'managed/extensions/biz/authorize.caddy'), 'utf8'), /\(__Host-\|__Secure-\)\?fyso_biz_profile\(_state\)\?=/);
  // Panel publication keeps Tinyauth and its own provider; without an organization there is no managed access at all.
  for (const name of ['publication', 'local']) {
    assert.equal(mode(name), null, name);
    for (const slot of slots) assert.ok(!fs.existsSync(path.join(rendered, name, 'extensions/biz', slot)), `${name} ${slot}`);
  }
  assert.ok(fs.existsSync(path.join(rendered, 'publication/extensions/biz/tinyauth.providers.yaml')));
  assert.ok(!fs.existsSync(path.join(rendered, 'managed/extensions/biz/tinyauth.providers.yaml')), 'no Tinyauth provider for Fyso Business');
});

test('a managed gateway runs on the extension\'s own session: Tinyauth opens nothing, Biz sign-in opens the whole environment', {skip}, async t => {
  await managedEnvironment(t, render(), async ({browser: b, port, enroll, seen, panel, omb, auth}) => {
    // The environment says which authority it uses, publicly.
    const mode = await b.request(panel, {path: '/.well-known/fyso-auth', cookies: false});
    assert.equal(mode.status, 200);
    assert.deepEqual(mode.json(), {version: 1, mode: 'managed'});

    // A Tinyauth (Admin) session, with forged Biz headers on top, is refused everywhere and never asked.
    const forged = {Cookie: ADMIN_COOKIE, 'Remote-User': 'sub-ana', 'Remote-Groups': 'acme'};
    const page = await b.request(panel, {path: '/', headers: forged});
    assert.deepEqual([page.status, page.headers.location], [303, '/extensions/biz/sign-in']);
    const session = await b.request(panel, {path: '/api/session', headers: forged});
    assert.equal(session.status, 401);
    assert.deepEqual(session.json(), {state: 'sign_in_required'});
    const chat = await b.request(omb, {path: '/', headers: forged});
    assert.equal(chat.status, 303);
    assert.equal(chat.headers.location, `http://panel.${DOMAIN}:${port}/extensions/biz/sign-in?return_to=${encodeURIComponent(`http://omb.${DOMAIN}:${port}/`)}`);
    assert.equal((await b.request(omb, {path: '/api/bots', headers: forged})).status, 401);
    assert.equal((await b.request(panel, {path: '/api/ext/biz/profile/setup/status', headers: forged})).status, 401);
    assert.equal((await b.request(panel, {method: 'POST', path: '/api/ext/biz/profile/mcp-token', headers: forged})).status, 401);
    assert.equal((await b.request(panel, {path: '/config/project.json', headers: forged})).status, 401);
    // The web login's own address sends people to the panel; its API is not reachable through the gateway.
    assert.equal((await b.request(auth, {path: '/'})).status, 303);
    assert.equal((await b.request(auth, {path: '/api/auth/caddy'})).status, 404);
    // Who is signed in is a public question with a public answer: nobody.
    assert.deepEqual((await b.request(panel, {path: '/api/ext/biz/profile/status', headers: forged})).json(), {connected: false});

    // Ana signs in with Fyso Business, through the gateway, with no web identity at all.
    enroll('sub-ana', {name: 'Ana Díaz', email: 'ana@example.com'});
    const {start, back} = await signIn(b, {panel, port});
    assert.match(start.headers['set-cookie'].join('\n'), /^fyso_biz_profile_state=[^;]+; Path=\/; HttpOnly/, 'the binding stays host-only');
    assert.doesNotMatch(start.headers['set-cookie'].join('\n'), /Domain=/);
    assert.equal(back.status, 303, /role="alert">([^<]*)/.exec(back.body)?.[1]);
    const cookie = [].concat(back.headers['set-cookie']).find(line => line.startsWith('fyso_biz_profile='));
    assert.match(cookie, new RegExp(`^fyso_biz_profile=[^;]+; Path=/; Domain=${DOMAIN}; HttpOnly; SameSite=Lax`), 'the session covers every host');
    const ana = b.cookie('fyso_biz_profile');
    assert.ok(ana);

    // The panel knows the Biz subject (and what Biz said about them), in the managed shape.
    const known = await b.request(panel, {path: '/api/session', headers: {Cookie: ADMIN_COOKIE}});
    assert.equal(known.status, 200);
    assert.deepEqual(known.json(), {mode: 'managed', auth: {authenticated: true, providerId: 'managed', username: 'sub-ana', name: 'Ana Díaz', email: 'ana@example.com'}});
    assert.equal((await b.request(panel, {path: '/'})).body, '<!doctype html>panel');
    assert.deepEqual((await b.request(panel, {path: '/api/ext/biz/profile/status'})).json(), {connected: true, subject: 'sub-ana', email: 'ana@example.com', name: 'Ana Díaz'});
    // OpenMausBot gets the same person from the same cookie, and no cookie of the extension (or of Tinyauth) reaches it.
    const bots = await b.request(omb, {path: '/api/bots', headers: {Cookie: ADMIN_COOKIE}});
    assert.equal(bots.status, 200);
    const got = bots.json().headers;
    assert.equal(got['remote-user'], 'sub-ana');
    assert.equal(got['remote-groups'], 'acme');
    assert.doesNotMatch(got.cookie ?? '', /fyso_biz_profile|tinyauth/);
    assert.equal(got.authorization, 'Bearer omb-token');
    // The cookie-strip exceptions are the panel host's alone: an app host never receives the domain-wide session cookie.
    for (const path of ['/api/panel-access', '/api/ext/biz/profile/status', '/api/ext/biz/profile/login', '/api/ext/biz/profile/setup/status']) {
      const seenByApp = await b.request(omb, {path});
      assert.equal(seenByApp.status, 200, path);
      assert.doesNotMatch(seenByApp.json().headers.cookie ?? '', /fyso_biz_profile/, path);
    }

    // Another Fyso Business account cannot take over the live session: the grant is refused, Ana stays.
    enroll('sub-bruno');
    const other = await signIn(b, {panel, port});
    assert.equal(other.back.status, 403);
    assert.equal(b.cookie('fyso_biz_profile'), ana);
    assert.equal((await b.request(panel, {path: '/api/session'})).json().auth.username, 'sub-ana');

    // Signing out ends the session itself, not only the browser's copy of the cookie.
    const out = await b.request(panel, {method: 'POST', path: '/api/session/logout'});
    assert.equal(out.status, 204);
    assert.equal(b.cookie('fyso_biz_profile'), undefined);
    assert.equal((await b.request(panel, {path: '/api/session'})).status, 401);
    assert.equal((await b.request(omb, {path: '/api/bots'})).status, 401);
    const replay = await b.request(panel, {path: '/api/session', cookies: false, headers: {Cookie: `fyso_biz_profile=${ana}`}});
    assert.equal(replay.status, 401, 'the ended session opens nothing for whoever kept the cookie');

    // Then the second person signs in and is themselves, on the panel and on OpenMausBot.
    enroll('sub-bruno', {name: 'Bruno'});
    assert.equal((await signIn(b, {panel, port})).back.status, 303);
    assert.equal((await b.request(panel, {path: '/api/session'})).json().auth.username, 'sub-bruno');
    assert.equal((await b.request(panel, {path: '/api/session'})).json().auth.email, '');
    assert.equal((await b.request(omb, {path: '/api/bots'})).json().headers['remote-user'], 'sub-bruno');
    assert.equal((await b.request(panel, {path: '/api/session', cookies: false, headers: {Cookie: `fyso_biz_profile=${ana}`}})).status, 401);

    // Tinyauth was never asked, for anything, in all of the above.
    assert.deepEqual(seen.login, []);
  });
});

/** The sign-in page's alert (what it tells the person) and its one button, from a page the gateway served. */
const pageState = body => ({alert: /role="alert">([^<]*)/.exec(body)?.[1] ?? null, button: /<button type="submit">([^<]*)<\/button>/.exec(body)?.[1] ?? null});
const ENGLISH = {'Accept-Language': 'en'};

test('a managed gateway shows Biz recovery states with an action, never an empty status', {skip}, async t => {
  await managedEnvironment(t, render(), async ({browser: b, port, enroll, panel, h}) => {
    const retry = async page => {
      // The page's button starts the sign-in again: straight to Biz once it answers.
      const form = /<form method="post" action="([^"]+)"/.exec(page.body)?.[1];
      assert.ok(form, 'the page has its form');
      return b.request(panel, {method: 'POST', path: form});
    };

    // (a) Biz does not answer when the sign-in starts: the page with its retry, on both ways in, never an empty 502.
    h.biz.queue('oauth.metadata', fakeBiz.http(503), fakeBiz.http(503));
    for (const path of ['/extensions/biz/sign-in', '/api/ext/biz/profile/login']) {
      const down = await b.request(panel, {path, headers: ENGLISH});
      assert.equal(down.status, 502, path);
      assert.match(down.headers['content-type'], /^text\/html/);
      assert.deepEqual(pageState(down.body), {alert: 'Fyso Biz could not be reached to finish the sign-in. Try again in a moment.', button: 'Try again'});
      assert.equal(down.headers.location, undefined, 'it does not redirect by itself');
    }
    // Biz is back: the same page's button reaches it.
    h.biz.queue('oauth.metadata', fakeBiz.http(503));
    const failed = await b.request(panel, {path: '/extensions/biz/sign-in', headers: ENGLISH});
    assert.equal(failed.status, 502);
    const again = await retry(failed);
    assert.equal(again.status, 303);
    assert.match(again.headers.location, /^https:\/\/biz\.test\/oauth\/authorize\?/);

    // (b) A session whose report denies the panel: `/` shows the state, whose action is to sign in again.
    enroll('sub-ana', {name: 'Ana', capabilities: ['action:bots:list']});
    assert.equal((await signIn(b, {panel, port})).back.status, 303);
    const denied = await b.request(panel, {path: '/', headers: ENGLISH});
    assert.equal(denied.status, 303);
    assert.match(denied.headers.location, /\/sign-in\?error=panel_access_denied$/);
    const deniedPage = await b.request(panel, {path: denied.headers.location, headers: ENGLISH});
    assert.equal(deniedPage.status, 200);
    assert.deepEqual(pageState(deniedPage.body), {alert: 'Your Fyso Biz account does not have access to this project\'s panel. Sign in with an account that has it.', button: 'Sign in again'});
    assert.equal((await b.request(panel, {path: '/api/omb/bots'})).status, 403, 'an API caller keeps the bare status');
    assert.equal((await retry(deniedPage)).status, 303, 'signing in again goes to Biz');
    // Another host of the project sends the same person to the panel's page.
    const app = await b.request(`omb.${DOMAIN}`, {path: '/', headers: ENGLISH});
    assert.equal(app.status, 303);
    assert.equal(app.headers.location, `http://${panel}:${port}${denied.headers.location}`);

    // The page's other action, "use another account": the gateway lets the request through with the session cookie (it is on the
    // cookie-strip exceptions), which ends the denied session, and Biz's callback then arrives with no session at all.
    const another = /<form method="post" action="([^"]*switch-account[^"]*)"/.exec(deniedPage.body)?.[1];
    assert.ok(another, 'the denied page offers another account');
    const denies = b.cookie('fyso_biz_profile');
    assert.ok(denies);
    const switched = await b.request(panel, {method: 'POST', path: another});
    assert.equal(switched.status, 303);
    assert.match(switched.headers.location, /^https:\/\/biz\.test\/oauth\/authorize\?/);
    assert.equal(b.cookie('fyso_biz_profile'), undefined, 'the session cookie is cleared with the 303');
    assert.equal((await b.request(panel, {path: '/api/session', cookies: false, headers: {Cookie: `fyso_biz_profile=${denies}`}})).status, 401, 'the denied session is gone');
    enroll('sub-bruno', {name: 'Bruno'});
    const biz = new URL(switched.headers.location), callback = new URL(biz.searchParams.get('redirect_uri'));
    const done = await b.request(panel, {path: `${callback.pathname}?state=${encodeURIComponent(biz.searchParams.get('state'))}&code=code`});
    assert.equal(done.status, 303, /role="alert">([^<]*)/.exec(done.body)?.[1]);
    assert.equal((await b.request(panel, {path: '/api/session'})).json().auth.username, 'sub-bruno');
  });

  await managedEnvironment(t, render(), async ({browser: b, port, enroll, panel, omb, h}) => {
    // (c) The session is fine but Biz cannot be asked what it may do: retry, not a denial and not an empty 503.
    enroll('sub-ana', {name: 'Ana'});
    assert.equal((await signIn(b, {panel, port})).back.status, 303);
    assert.equal((await b.request(panel, {path: '/'})).body, '<!doctype html>panel');
    h.biz.always('report', fakeBiz.http(503));
    h.access.invalidate?.('tok-1');
    for (const host of [panel, omb]) {
      const down = await b.request(host, {path: '/', headers: ENGLISH});
      assert.equal(down.status, 303, host);
      assert.match(down.headers.location, /\/sign-in\?error=biz_unavailable$/);
      const target = new URL(down.headers.location, `http://${panel}:${port}`);
      const page = await b.request(panel, {path: target.pathname + target.search, headers: ENGLISH});
      assert.equal(page.status, 200);
      assert.deepEqual(pageState(page.body), {alert: 'Fyso Biz could not be reached to finish the sign-in. Try again in a moment.', button: 'Try again'});
    }
    assert.equal((await b.request(panel, {path: '/api/omb/bots'})).status, 503, 'an API caller keeps the bare status');
  });
});
