// The clients' entry points, over HTTP, through the extension's real handler (gateway.cjs `panelHandler`).
//
// Fyso Desktop is not here to run, so each client's real request sequence is replayed against a loopback server that
// serves exactly what the framework's gateway reaches: /session/check, /project-access/check and the profile routes. A small
// stand-in for Caddy does what the gateway template does with them (session check first, then the policy with the identity the
// session check copied, then the upstream with that identity), with a browser cookie jar that honours Domain, so the headers
// each step carries are the ones Caddy/Tinyauth forward, not ones the test makes up.
//   managed: the extension's own session names the person (`/session/check` supplies Remote-User, Remote-Groups).
//   local:   Tinyauth names the person (its Remote-User on every request, panel publication keeps it); the session is bound to it.
//   no Biz:  the last test, an environment with no Biz organization or publication: Tinyauth's login opens everything, as before.
// /api/session is the framework's endpoint, not this repository's: the stand-in answers it with the Remote-User the gateway
// would hand it, and docs/testing.md lists the manual checks with the real clients.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {bizManaged} = require('../extensions/biz/web-identity.cjs');
const {profileSessions} = require('../extensions/biz/profile-session.cjs');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {mcpPolicy} = require('../extensions/biz/mcp-policy.cjs');
const {panelHandler} = require('../extensions/biz/gateway.cjs');
const {profileStore} = require('../extensions/biz/profile-store.cjs');
const {fakeBiz, harness} = require('./helpers/index.cjs');

const DOMAIN = 'demo.test', PANEL = `panel.${DOMAIN}`, OMB = `omb.${DOMAIN}`;
const PERSON = ['app:panel', 'app:omb', 'action:bots:list'];
// Tinyauth's Remote-User for the person in local mode (the Biz provider names people by email); in managed mode it is the Biz subject.
const WEB_LOGIN = {'remote-user': 'ana@example.com', 'remote-email': 'ana@example.com', 'remote-name': 'Ana'};
const REDIRECT = 'http://127.0.0.1:53111/callback';
// The framework's routes to this extension (what its Caddy rewrites into the extension's own routes).
const EXTENSION_ROUTES = [[/^\/extensions\/biz\/oauth\/callback$/, () => '/profile/callback'], [/^\/extensions\/biz\/sign-in$/, () => '/profile/sign-in'],
  [/^\/api\/ext\/biz(\/profile\/.+)$/, match => match[1]], [/^\/api\/panel-access$/, () => '/profile/access']];

const send = (port, {method = 'GET', path = '/', headers = {}}) => new Promise((resolve, reject) => {
  const req = http.request({host: '127.0.0.1', port, method, path, headers}, res => {
    let body = '';
    res.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => resolve({status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body)}));
  });
  req.on('error', reject).end();
});

/** One browser (or Desktop window): its cookies, kept the way a browser does (`Domain` reaches every host of the domain, otherwise host-only). */
function client() {
  const jar = [];
  return {
    cookies: host => jar.filter(c => (c.domain ? host === c.domain || host.endsWith(`.${c.domain}`) : host === c.host)).map(c => `${c.name}=${c.value}`).join('; '),
    cookie: name => jar.find(c => c.name === name)?.value,
    store(host, lines) {
      for (const line of [].concat(lines ?? [])) {
        const [pair, ...attributes] = line.split(';').map(part => part.trim());
        const name = pair.slice(0, pair.indexOf('=')), value = pair.slice(pair.indexOf('=') + 1);
        const domain = attributes.find(a => /^domain=/i.test(a))?.split('=')[1].toLowerCase() ?? null;
        const at = jar.findIndex(c => c.name === name && c.domain === domain && (domain || c.host === host));
        if (at >= 0) jar.splice(at, 1);
        if (value && !attributes.some(a => /^max-age=0$/i.test(a))) jar.push({name, value, host, domain});
      }
    },
  };
}

async function environment(t, mode, scheme = 'https') {
  const managed = mode === 'managed';
  // Local mode is the one that keeps Tinyauth: panel publication (the organization is set and so is the publication service).
  const h = harness(t, {grant: false, project: {env: {FYSO_WEB_SCHEME: scheme, ...(!managed && {FYSO_PUBLICATION_SERVICE: 'https://publish.test'})}}});
  // access API 2: a person with no session is sent to the navigation path (`/extensions/biz/sign-in?auto=1`), as a browser opening `omb.` is.
  h.project.writeFile('framework/panel/access-api.json', {version: 2});
  const tokens = []; // the profile token of every access report the policy asked for: which session decided
  const access = {...h.access, report: async token => { tokens.push(token); return h.access.report(token); }};
  const profiles = profileSessions({env: h.env, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}, log() {}});
  const policy = projectPolicy({env: h.env, profiles, access, root: h.root, now: h.clock.now});
  const server = http.createServer(panelHandler({api: (req, res) => res.writeHead(404).end(), profiles, policy, mcp: mcpPolicy({env: h.env, profiles, access: h.access})}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const {port} = server.address();

  // Biz's token endpoint: each authorization code is redeemed by the next enrolled person.
  const waiting = [];
  let issued = 0;
  h.biz.always('oauth.token', call => {
    if (call.body?.grant_type !== 'authorization_code') return fakeBiz.ok({});
    const next = waiting.shift();
    if (!next) return fakeBiz.http(400, {error: 'invalid_grant'});
    const token = `tok-${++issued}`;
    h.biz.person(token, {scenario: 'member', sub: next, capabilities: PERSON});
    return fakeBiz.ok({access_token: token, token_type: 'bearer', expires_in: 3600, scope: 'framework_access', refresh_token: `refresh-${issued}`});
  });

  /** A request as the gateway serves it: session check (managed), the policy, then the upstream. */
  async function through(who, host, {method = 'GET', path = '/', headers = {}, login = WEB_LOGIN} = {}) {
    const cookie = who.cookies(host);
    const forwarded = {'x-forwarded-method': method, 'x-forwarded-host': host, 'x-forwarded-uri': path, ...(cookie && {cookie}), ...headers};
    const finish = response => { who.store(host, response.headers['set-cookie']); return response; };
    let identity = login;
    if (managed) {
      const session = await send(port, {path: '/session/check', headers: forwarded});
      if (session.status !== 204) return finish(session);
      identity = Object.fromEntries(['remote-user', 'remote-name', 'remote-email', 'remote-groups', 'x-fyso-session-public'].filter(name => session.headers[name] !== undefined).map(name => [name, session.headers[name]]));
    }
    const pathname = path.split(/[?#]/)[0];
    const verdict = await send(port, {path: '/project-access/check', headers: {...forwarded, ...identity, 'x-fyso-policy-host': host, 'x-fyso-policy-path': pathname}});
    if (verdict.status < 200 || verdict.status > 299) return finish(verdict);
    const {'x-fyso-session-public': _public, ...upstreamIdentity} = identity;
    const route = host === PANEL && EXTENSION_ROUTES.map(([pattern, to]) => pattern.exec(pathname) && to(pattern.exec(pathname))).find(Boolean);
    if (route) return finish(await send(port, {method, path: route + path.slice(pathname.length), headers: {...headers, ...(cookie && {cookie}), ...upstreamIdentity}}));
    // The framework (`/api/session`, the panel's API) and OpenMausBot: they see the identity the gateway copied, and never the profile cookie.
    return {status: 200, headers: {}, body: '', json: () => ({host, user: upstreamIdentity['remote-user'] ?? null})};
  }

  /** What each part of the environment says about this client right now: the framework, the profile, the panel's gate and omb.'s. */
  async function identify(who, options) {
    const out = {};
    const seen = async (host, path) => { tokens.length = 0; const response = await through(who, host, {path, ...options}); return {response, token: tokens.at(-1)}; };
    const session = await seen(PANEL, '/api/session');
    const status = await through(who, PANEL, {path: '/api/ext/biz/profile/status', ...options});
    const panel = await seen(PANEL, '/api/omb/bots');
    const omb = await seen(OMB, '/api/bots');
    Object.assign(out, {
      session: session.response.status === 200 ? session.response.json().user : session.response.status,
      subject: status.json().connected ? status.json().subject : null,
      panel: panel.response.status, omb: omb.response.status, ombUser: omb.response.status === 200 ? omb.response.json().user : null,
      panelToken: panel.token, ombToken: omb.token,
    });
    return out;
  }

  /** The Biz page the person was sent to (a 303's Location, or the handoff's JSON url): its state, and where Biz sends the code back. */
  const authorization = location => {
    const page = new URL(location);
    assert.equal(page.origin + page.pathname, 'https://biz.test/oauth/authorize');
    return {state: page.searchParams.get('state'), callback: new URL(page.searchParams.get('redirect_uri'))};
  };
  const follow = (who, location, options) => { const url = new URL(location, `${scheme}://${PANEL}`); return through(who, url.hostname, {path: url.pathname + url.search, ...options}); };
  return {h, managed, through, identify, authorization, follow, tokens, profiles,
    /** The next sign-in's grant at Biz belongs to this Biz subject. */
    enroll: subject => { waiting.push(subject); }};
}

for (const mode of ['managed', 'local']) {
  // The subject every part must agree on. Managed: the Biz subject names the person everywhere. Local: Tinyauth's Remote-User does
  // (what omb. and the framework see), the session behind it is the Biz account the person signed in with.
  const name = mode === 'managed' ? 'sub-ana' : WEB_LOGIN['remote-user'];
  const agree = (seen, who) => {
    assert.deepEqual([seen.session, seen.ombUser, seen.panel, seen.omb, seen.subject], [name, name, 200, 200, 'sub-ana'], who);
    assert.ok(seen.panelToken && seen.panelToken === seen.ombToken, `${who}: the panel and omb. decided with the same session (${seen.panelToken} / ${seen.ombToken})`);
  };

  test(`${mode} mode, Fyso Desktop: handoff, then the window's callback, open one session that the panel, omb. and the framework see as one person`, async t => {
    const {through, identify, authorization, enroll, h} = await environment(t, mode);
    const desktop = client();
    assert.equal((await identify(desktop)).omb, mode === 'managed' ? 401 : 403, 'nobody is signed in yet');

    // POST /profile/handoff: the app asks for Biz's page for its loopback redirect, and keeps the binding cookie in its window.
    enroll('sub-ana');
    const started = await through(desktop, PANEL, {method: 'POST', path: `/api/ext/biz/profile/handoff?redirect_uri=${encodeURIComponent(REDIRECT)}`});
    assert.equal(started.status, 200);
    const {url, state} = started.json();
    assert.equal(authorization(url).state, state);
    assert.ok(desktop.cookie('fyso_biz_profile_state') || desktop.cookie('__Host-fyso_biz_profile_state'), 'the binding cookie stays in the window');
    // The person authorizes in their own browser; the app takes the code from its loopback and calls the callback from its window.
    const callback = await through(desktop, PANEL, {path: `/extensions/biz/oauth/callback?state=${state}&code=app-code`});
    assert.equal(callback.status, 303, callback.body.match(/role="alert">([^<]*)</)?.[1]);
    agree(await identify(desktop), 'handoff');

    // The same window can only complete what it started: a callback of another window holds no binding cookie.
    enroll('sub-ana');
    const other = await through(client(), PANEL, {method: 'POST', path: `/api/ext/biz/profile/handoff?redirect_uri=${encodeURIComponent(REDIRECT)}`});
    const elsewhere = await through(client(), PANEL, {path: `/extensions/biz/oauth/callback?state=${other.json().state}&code=app-code`});
    assert.equal(elsewhere.status, 400);

    // POST /profile/handoff/claim: the grant the app left when it created the environment opens a window's session, once.
    const claimant = client(), CLAIM = 'k'.repeat(43);
    h.biz.person('grant-ana', {scenario: 'member', sub: 'sub-ana', capabilities: PERSON});
    h.project.writeFile('.data/ext/biz/panel-grant.json', {origin: 'https://biz.test', clientId: 'app-client', accessToken: 'grant-ana', refreshToken: 'app-refresh',
      expiresAt: h.clock.now() + 3_600_000, connectedAt: new Date(h.clock.now()).toISOString(), claimSecret: CLAIM});
    assert.equal((await through(claimant, PANEL, {method: 'POST', path: '/api/ext/biz/profile/handoff/claim'})).status, 404, 'without the window\'s secret');
    const claimed = await through(claimant, PANEL, {method: 'POST', path: '/api/ext/biz/profile/handoff/claim', headers: {'x-fyso-grant-claim': CLAIM}});
    assert.equal(claimed.status, 204);
    agree(await identify(claimant), 'claim');
    assert.equal((await through(client(), PANEL, {method: 'POST', path: '/api/ext/biz/profile/handoff/claim', headers: {'x-fyso-grant-claim': CLAIM}})).status, 404, 'one use');

    // Each window is its own session: signing one out does not sign the other out.
    assert.equal((await through(claimant, PANEL, {method: 'POST', path: '/api/ext/biz/profile/logout'})).status, 204);
    // (Local mode finds omb.'s session by the web login, so only the panel, which reads the cookie, tells the two windows apart.)
    assert.equal((await identify(claimant)).panel, mode === 'managed' ? 401 : 403);
    assert.equal((await identify(desktop)).panel, 200);
  });

  test(`${mode} mode, browser on omb.: the navigation to omb. goes to Biz and back, and omb. opens for the same person as the panel`, async t => {
    const {through, identify, authorization, follow, enroll} = await environment(t, mode);
    const browser = client(), back = encodeURIComponent(`https://${OMB}/`);
    // The browser opens omb.: with no session the gateway sends the browser to the panel's sign-in, asking to come back to omb.
    const landing = await through(browser, OMB, {path: '/'});
    assert.equal(landing.status, 303);
    const signIn = new URL(landing.headers.location);
    assert.equal(signIn.hostname, PANEL);
    assert.equal(signIn.pathname, '/extensions/biz/sign-in');
    assert.equal(signIn.searchParams.get('return_to'), `https://${OMB}/`);
    if (mode === 'local') assert.equal(signIn.searchParams.get('auto'), '1', 'the navigation path continues to Biz by itself');
    assert.equal((await through(browser, OMB, {path: '/api/bots'})).status, mode === 'managed' ? 401 : 403, 'an API call keeps the bare status');

    // GET /profile/sign-in?auto=1&return_to=...: straight to Biz (a managed environment needs no auto); Biz sends the code to the callback.
    enroll('sub-ana');
    const toBiz = await follow(browser, `https://${PANEL}/extensions/biz/sign-in?auto=1&return_to=${back}`);
    assert.equal(toBiz.status, 303);
    const {state, callback} = authorization(toBiz.headers.location);
    const done = await follow(browser, `${callback.pathname}?state=${state}&code=c`);
    assert.equal(done.status, 303, done.body.match(/role="alert">([^<]*)</)?.[1]);
    assert.equal(done.headers.location, `https://${OMB}/`);

    // The navigation lands on omb., which opens for the person the panel knows.
    const arrived = await follow(browser, done.headers.location);
    assert.equal(arrived.status, 200);
    assert.equal(arrived.json().user, mode === 'managed' ? 'sub-ana' : WEB_LOGIN['remote-user']);
    const seen = await identify(browser);
    agree(seen, 'Browser on omb.');
    // Another web login (local mode) or an unsigned browser does not borrow it.
    if (mode === 'local') assert.equal((await through(client(), OMB, {path: '/', login: {'remote-user': 'bruno@example.com'}})).status, 303);
    assert.equal((await through(client(), OMB, {path: '/'})).status, mode === 'managed' ? 303 : 200, mode === 'managed' ? 'no cookie, no person' : 'local: the web login\'s session');
  });
}

test('managed mode: two windows of one person hold their own sessions, and omb. answers each with the session its cookie opens', async t => {
  const {identify, authorization, follow, enroll} = await environment(t, 'managed');
  const signIn = async () => {
    const window = client();
    enroll('sub-ana');
    const {state, callback} = authorization((await follow(window, `https://${PANEL}/extensions/biz/sign-in?auto=1`)).headers.location);
    assert.equal((await follow(window, `${callback.pathname}?state=${state}&code=c`)).status, 303);
    return window;
  };
  // The second was loaded last: the first must still be answered as itself, by the panel and by omb. alike.
  const first = await signIn(), second = await signIn();
  const [a, b] = [await identify(first), await identify(second)];
  assert.deepEqual([a.session, b.session, a.subject, b.subject], ['sub-ana', 'sub-ana', 'sub-ana', 'sub-ana']);
  assert.ok(a.panelToken && a.panelToken === a.ombToken, 'window one decides with its own grant on both hosts');
  assert.ok(b.panelToken && b.panelToken === b.ombToken, 'window two decides with its own grant on both hosts');
  assert.notEqual(a.panelToken, b.panelToken);
});

// An environment that was not Biz-managed when the person signed in: their session's cookie is host-only on the panel and its
// record has no name or email. Over http that cookie has the shared one's name; over https it is `__Host-`.
for (const scheme of ['http', 'https']) {
  const before = async t => {
    const env = await environment(t, 'managed', scheme);
    const {h} = env, secret = crypto.randomBytes(32).toString('base64url');
    h.biz.person('old-access', {scenario: 'member', sub: 'sub-ana', capabilities: PERSON});
    h.biz.always('identity', () => fakeBiz.ok({sub: 'sub-ana', scope: 'framework_access', organization: h.env.FYSO_BIZ_ACCESS_ORGANIZATION, nombre: 'Ana', email: 'ana@example.com'}));
    const store = profileStore({dir: h.project.path('.data/ext/biz/profile'), now: h.clock.now});
    store.write(store.create(secret, {user: 'sub-ana', subject: 'sub-ana', clientId: 'client', accessToken: 'old-access', refreshToken: 'old-refresh',
      accessExpiresAt: h.clock.now() + 3_600_000, accessLifetime: 3_600_000, endsAt: h.clock.now() + 86_400_000, lastSeenAt: h.clock.now()}));
    const browser = client();
    browser.store(PANEL, `${scheme === 'https' ? '__Host-' : ''}fyso_biz_profile=${secret}; Path=/; HttpOnly`);
    const signIn = async () => {
      env.enroll('sub-ana');
      const {state, callback} = env.authorization((await env.follow(browser, '/extensions/biz/sign-in')).headers.location);
      assert.equal((await env.follow(browser, `${callback.pathname}?state=${state}&code=c`)).status, 303);
    };
    return {...env, browser, secret, signIn};
  };
  const same = seen => {
    assert.deepEqual([seen.session, seen.panel, seen.omb, seen.ombUser], ['sub-ana', 200, 200, 'sub-ana']);
    assert.equal(seen.panelToken, seen.ombToken);
  };

  test(`${scheme}: a session opened before the environment was managed reaches omb. once the panel loads, with the person's name and no new sign-in`, async t => {
    const {browser, identify, through, h} = await before(t);
    assert.equal((await identify(browser)).omb, 401, 'the host-only cookie stays on the panel');
    assert.equal((await through(browser, PANEL, {path: '/api/panel-access'})).status, 200);
    same(await identify(browser));
    assert.equal(browser.cookies(PANEL).split('; ').length, 1, 'only the shared cookie is left');
    const status = (await through(browser, PANEL, {path: '/api/ext/biz/profile/status'})).json();
    assert.deepEqual([status.name, status.email], ['Ana', 'ana@example.com']);
    assert.deepEqual(h.biz.callsTo('oauth.revoke'), []);
  });

  test(`${scheme}: signing out of a session opened before the environment was managed, then in, opens every host`, async t => {
    const {browser, identify, through, signIn} = await before(t);
    assert.equal((await through(browser, PANEL, {method: 'POST', path: '/api/ext/biz/profile/logout'})).status, 204);
    assert.equal(browser.cookies(PANEL), '');
    await signIn();
    same(await identify(browser));
  });

  test(`${scheme}: a stale host-only cookie does not hide the session of a later sign-in`, async t => {
    const {browser, identify, through, signIn, secret} = await before(t);
    await through(browser, PANEL, {method: 'POST', path: '/api/ext/biz/profile/logout'});
    await signIn();
    // As a release before this one left it: the ended session's cookie, which the browser sends first.
    const late = client();
    late.store(PANEL, `${scheme === 'https' ? '__Host-' : ''}fyso_biz_profile=${secret}; Path=/; HttpOnly`);
    late.store(PANEL, `${scheme === 'https' ? '__Secure-' : ''}fyso_biz_profile=${browser.cookie(`${scheme === 'https' ? '__Secure-' : ''}fyso_biz_profile`)}; Path=/; Domain=${DOMAIN}`);
    same(await identify(late));
  });
}

test('an environment without Biz keeps opening with its local Tinyauth account, through both client entry points', async t => {
  const env = {FYSO_WEB_DOMAIN: DOMAIN, FYSO_WEB_SCHEME: 'https', FYSO_BIZ_URL: 'https://biz.test', FYSO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'local-'))};
  t.after(() => fs.rmSync(env.FYSO_DATA, {recursive: true, force: true}));
  assert.equal(bizManaged(env), false);
  const profiles = profileSessions({env, auth: {}, access: {}});
  const policy = projectPolicy({env, profiles, access: {}, root: env.FYSO_DATA});
  const server = http.createServer(panelHandler({api: (req, res) => res.writeHead(404).end(), profiles, policy, mcp: mcpPolicy({env, profiles, access: {}})}));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const {port} = server.address();
  const admin = {'remote-user': 'admin', 'remote-email': 'admin@demo.test', 'remote-name': 'Admin'};

  // Caddy's part: Tinyauth's Remote-User on every request, the policy, then the extension's route or the upstream.
  const through = async (who, host, {method = 'GET', path: urlPath = '/'} = {}) => {
    const cookie = who.cookies(host);
    const pathname = urlPath.split(/[?#]/)[0];
    const forwarded = {'x-forwarded-method': method, 'x-forwarded-host': host, 'x-forwarded-uri': urlPath, ...(cookie && {cookie}), ...admin};
    const finish = response => { who.store(host, response.headers['set-cookie']); return response; };
    const verdict = await send(port, {path: '/project-access/check', headers: {...forwarded, 'x-fyso-policy-host': host, 'x-fyso-policy-path': pathname}});
    if (verdict.status < 200 || verdict.status > 299) return finish(verdict);
    const route = host === PANEL && EXTENSION_ROUTES.map(([pattern, to]) => pattern.exec(pathname) && to(pattern.exec(pathname))).find(Boolean);
    if (route) return finish(await send(port, {method, path: route + urlPath.slice(pathname.length), headers: {...(cookie && {cookie}), ...admin}}));
    return {status: 200, headers: {}, body: '', json: () => ({host, user: admin['remote-user']})};
  };

  // Fyso Desktop: the panel window opens, the app's Biz entry points are not there.
  const desktop = client();
  assert.equal((await through(desktop, PANEL, {path: '/'})).status, 200);
  assert.equal((await through(desktop, PANEL, {path: '/api/session'})).json().user, 'admin');
  assert.equal((await through(desktop, PANEL, {path: '/api/omb/bots'})).status, 200);
  assert.equal((await through(desktop, PANEL, {method: 'POST', path: `/api/ext/biz/profile/handoff?redirect_uri=${encodeURIComponent(REDIRECT)}`})).status, 404);
  assert.equal((await through(desktop, PANEL, {path: '/api/ext/biz/profile/status'})).status, 404);
  assert.equal((await through(desktop, PANEL, {path: '/api/panel-access'})).status, 204);
  assert.equal(desktop.cookies(PANEL), '', 'no Biz cookie is set');

  // A browser on omb.: it opens for the local account, with no detour through sign-in or Biz.
  const browser = client();
  const landing = await through(browser, OMB, {path: '/'});
  assert.equal(landing.status, 200);
  assert.equal(landing.json().user, 'admin');
  assert.equal((await through(browser, OMB, {path: '/api/bots'})).status, 200);
  assert.equal(browser.cookies(OMB), '', 'no Biz cookie is set');
});
