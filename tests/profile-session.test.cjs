const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {profileSessions} = require('../extensions/biz/profile-session.cjs');
const {fakeBiz, harness, WINDOWS} = require('./helpers/index.cjs');

const env = {
  FYSO_BIZ_URL: 'https://biz.test',
  FYSO_WEB_SCHEME: 'https',
  FYSO_WEB_DOMAIN: 'demo.test',
  FYSO_BIZ_ACCESS_ORGANIZATION: 'org',
  FYSO_BIZ_ACCESS_PROJECT: 'project',
};

// A Biz web login by default: the subject as `Remote-User` and the organization as `Remote-Groups` (this file's
// `org` and the harness project's `acme`). Pass `headers` to be something else.
const BIZ_GROUPS = 'org, acme';
function request(path, user, {method = 'GET', cookie, headers = {}} = {}) {
  return {url: path, method, headers: {'remote-user': user, 'remote-groups': BIZ_GROUPS, cookie, ...headers}};
}

async function invoke(profiles, req) {
  const output = {};
  const res = {
    writeHead(status, headers) {
      Object.assign(output, {status, headers});
      return this;
    },
    end(body) { output.body = body; },
  };
  output.handled = await profiles.handle(req, res);
  return output;
}

test('binds the one-time OAuth callback and session to the authenticated browser user', async () => {
  let now = 1000;
  let capabilities = ['app:panel', 'app:mcp'];
  const invalidated = [];
  const profiles = profileSessions({
    env, now: () => now,
    auth: {
      async beginProfile(callback) {
        assert.equal(callback, 'https://panel.demo.test/extensions/biz/oauth/callback');
        return {state: 'test-state', url: 'https://biz.test/oauth/authorize?state=test-state&code_challenge=challenge'};
      },
      async finishProfile(_, code) {
        assert.equal(code, 'oauth-code');
        return {accessToken: 'private-token', expiresAt: 7000};
      },
    },
    access: {invalidate: token => invalidated.push(token), async capabilities(token) {
      assert.equal(token, 'private-token');
      return capabilities;
    }, async can(token, capability) {
      return token === 'private-token' && capability === 'app:mcp';
    }, async identity(token) {
      assert.equal(token, 'private-token');
      return {subject: 'person-1'};
    }},
  });
  const login = await invoke(profiles, request('/profile/login', 'person-1', {method: 'POST'}));
  assert.equal(login.status, 303);
  assert.equal(login.headers.Location, 'https://biz.test/oauth/authorize?state=test-state&code_challenge=challenge');
  const binding = login.headers['Set-Cookie'];
  assert.match(binding, /^__Host-.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  const callback = '/profile/callback?state=test-state&code=oauth-code';
  assert.equal((await invoke(profiles, request(callback, 'person-1'))).status, 400);
  const cookie = binding.split(';')[0];
  assert.equal((await invoke(profiles, request(callback, 'luis', {cookie}))).status, 400);
  const connected = await invoke(profiles, request(callback, 'person-1', {cookie}));
  assert.equal(connected.status, 303);
  assert.equal(connected.headers.Location, '/#/extensions/biz/overview');
  assert.equal((await invoke(profiles, request(callback, 'person-1', {cookie}))).status, 400);

  const sessionCookie = connected.headers['Set-Cookie'][1];
  // A Biz-managed environment's session covers every host (OpenMausBot, Dagu, the apps), so it is `__Secure-` with a Domain.
  assert.match(sessionCookie, /^__Secure-fyso_biz_profile=[^;]+; Path=\/; Domain=demo\.test; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  assert.doesNotMatch(sessionCookie, /private-token/);
  const session = sessionCookie.split(';')[0];
  assert.equal((await profiles.current(request('/', 'person-1', {cookie: session}))).subject, 'person-1');
  assert.equal((await profiles.current(request('/', 'luis', {cookie: session}))), null);
  // `report` is the access report of the live Biz subject, and profile/access checks the same cookie session.
  assert.deepEqual((await profiles.report('person-1')).departments, []);
  assert.equal(await profiles.report('luis'), null);
  const report = await invoke(profiles, request('/profile/access', 'person-1', {cookie: session}));
  assert.deepEqual(JSON.parse(report.body), {
    capabilities: ['app:panel', 'app:mcp'], remoteCredentialPath: '/api/ext/biz/profile/mcp-token',
    admin: false, departments: [], policy: null,
  });
  const panelGrants = async () => JSON.parse((await invoke(profiles, request('/profile/access', 'person-1', {cookie: session}))).body).capabilities;
  capabilities = ['app:panel', 'workflow:*:run'];
  assert.deepEqual(await panelGrants(), ['app:panel', 'workflow:ext-biz-team:run', 'workflow:fyso-bots-plan:run', 'workflow:fyso-bots-apply:run']);
  capabilities = ['app:panel', '*'];
  assert.deepEqual(await panelGrants(), ['app:panel']);
  const issue = () => invoke(profiles, request('/profile/mcp-token', 'person-1', {method: 'POST', cookie: session}));
  const minted = await issue();
  const secret = JSON.parse(minted.body).token.split('.')[1];
  const digest = createHash('sha256').update(secret).digest('hex');
  assert.equal((await profiles.remote(digest)).subject, 'person-1');
  const replacement = JSON.parse((await issue()).body).token.split('.')[1];
  assert.equal((await profiles.remote(digest)), null);
  const replacementDigest = createHash('sha256').update(replacement).digest('hex');
  assert.equal((await profiles.remote(replacementDigest)).subject, 'person-1');
  profiles.revoke(request('/', 'luis', {cookie: session}));
  assert.equal((await profiles.remote(replacementDigest)).subject, 'person-1');
  assert.deepEqual(invalidated, ['private-token']); // login
  profiles.revoke(request('/', 'person-1', {cookie: session}));
  assert.deepEqual(invalidated, ['private-token', 'private-token']); // logout/revoke
  assert.equal((await profiles.current(request('/', 'person-1', {cookie: session}))), null);
  assert.equal((await profiles.remote(replacementDigest)), null);
  now = 7000;
  assert.equal((await profiles.current(request('/', 'person-1', {cookie: session}))), null);
});

for (const url of ['https://other.test/oauth/authorize', 'https://biz.test/other']) {
  test(`rejects the authorization URL ${url}`, async () => {
    const profiles = profileSessions({
      env, access: {},
      auth: {async beginProfile() {
        return {state: 'test-state', url};
      }},
    });
    const login = await invoke(profiles, request('/profile/login', 'person-1', {method: 'POST'}));
    assert.equal(login.status, 502);
    assert.equal(login.headers.Location, undefined);
    assert.equal(login.headers['Set-Cookie'], undefined);
  });
}

test('the desktop app signs in through the person\'s browser and brings the code back from its own window', async () => {
  const begun = [];
  const profiles = profileSessions({
    env, now: () => 1000,
    auth: {
      async beginProfile() { throw Error('not the web callback'); },
      async beginLoopbackProfile(redirect) {
        begun.push(redirect);
        return {state: 'app-state', url: 'https://biz.test/oauth/authorize?state=app-state&redirect_uri=x'};
      },
      async finishProfile(request, code) {
        assert.equal(request.state, 'app-state');
        assert.equal(code, 'app-code');
        return {accessToken: 'app-token', expiresAt: 7000};
      },
    },
    access: {invalidate() {}, async identity() { return {subject: 'person-1'}; }},
  });
  const handoff = (query, user = 'person-1') => invoke(profiles, request(`/profile/handoff${query}`, user, {method: 'POST'}));
  for (const bad of ['', '?redirect_uri=https://evil.test/callback', '?redirect_uri=http://127.0.0.1/callback']) {
    assert.equal((await handoff(bad)).status, 400, bad);
  }
  assert.equal((await invoke(profiles, request('/profile/handoff?redirect_uri=http://127.0.0.1:53111/callback', 'person-1'))).status, 405);
  const started = await handoff('?redirect_uri=http://127.0.0.1:53111/callback');
  assert.deepEqual(begun, ['http://127.0.0.1:53111/callback']);
  assert.equal(started.status, 200);
  assert.deepEqual(JSON.parse(started.body), {url: 'https://biz.test/oauth/authorize?state=app-state&redirect_uri=x', state: 'app-state'});
  const binding = started.headers['Set-Cookie'].split(';')[0];
  assert.match(binding, /^__Host-fyso_biz_profile_state=/);
  // The browser that received the code holds neither the binding nor the app's gateway user.
  assert.equal((await invoke(profiles, request('/profile/callback?state=app-state&code=app-code', 'person-2'))).status, 400);
  assert.equal((await invoke(profiles, request('/profile/callback?state=app-state&code=app-code', 'person-1', {cookie: binding}))).status, 303);
});

test('the panel grant the desktop app left opens its window\'s session once, with the callback\'s checks', async () => {
  let left = [];
  const SECRET = 'c'.repeat(40);
  const grant = (subject = 'person-1') => {
    const token = {accessToken: `token-${subject}`, expiresAt: 7000};
    Object.defineProperties(token, {refreshToken: {value: 'refresh'}, clientId: {value: 'app-client'}, lifetime: {value: 6000}});
    return token;
  };
  const profiles = profileSessions({
    env, now: () => 1000,
    auth: {async claimPanelGrant(presented) { return presented === SECRET ? left.shift() ?? null : null; }},
    access: {invalidate() {}, async identity(token) { return {subject: token.slice('token-'.length)}; }},
    sessionStore: {create: (secret, fields) => ({index: secret.slice(0, 8), ...fields}), write() {}, remove() {}, cookieIndex: () => null},
  });
  const claim = (user, headers = {'x-fyso-grant-claim': SECRET}) => invoke(profiles, request('/profile/handoff/claim', user, {method: 'POST', headers}));
  assert.equal((await claim('person-1')).status, 404, 'nothing left');
  left = [grant()];
  // The window's secret travels in X-Fyso-Grant-Claim; without it or with another the grant stays.
  assert.equal((await claim('person-1', {})).status, 404, 'no secret');
  assert.equal((await claim('person-1', {'x-fyso-grant-claim': 'wrong'})).status, 404, 'wrong secret');
  assert.equal(left.length, 1, 'not consumed');
  const claimed = await claim('person-1');
  assert.equal(claimed.status, 204);
  assert.match(claimed.headers['Set-Cookie'][0], /^__Secure-fyso_biz_profile=[^;]+; Path=\/; Domain=demo\.test; HttpOnly; SameSite=Lax/);
  assert.equal((await claim('person-1')).status, 404, 'one use');
  // A web login made with Fyso Business must be the same person as the grant.
  left = [grant('person-2')];
  assert.equal((await claim('person-1')).status, 403);
  assert.equal((await invoke(profiles, request('/profile/handoff/claim', 'person-1'))).status, 405);
});

test('a panel grant file that cannot be read is a retryable 503, not "no grant", and stays for the retry', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {store} = require('../extensions/biz/auth.cjs');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-'));
  t.after(() => fs.rmSync(data, {recursive: true, force: true}));
  const dir = path.join(data, 'ext', 'biz'), file = path.join(dir, 'panel-grant.json');
  fs.mkdirSync(dir, {recursive: true});
  const now = Date.parse('2026-12-01T12:00:00Z');
  const claimSecret = 'c'.repeat(43);
  fs.writeFileSync(file, JSON.stringify({origin: 'https://biz.test', clientId: 'app-client', accessToken: 'token-person-1', refreshToken: 'refresh', claimSecret,
    expiresAt: now + 3600000, connectedAt: new Date(now).toISOString()}));
  const scoped = {...env, FYSO_DATA: data};
  const profiles = profileSessions({
    env: scoped, now: () => now, auth: store({env: scoped, now: () => now}), managedSetup: {reauthorized: () => false},
    access: {invalidate() {}, async identity(token) { return {subject: token.slice('token-'.length)}; }},
    sessionStore: {create: (secret, fields) => ({index: secret.slice(0, 8), ...fields}), write() {}, remove() {}, cookieIndex: () => null},
  });
  const original = fs.readFileSync;
  let failing = true;
  t.mock.method(fs, 'readFileSync', function (target, ...rest) {
    if (failing && path.basename(String(target)) === 'panel-grant.json') throw Object.assign(Error('EIO: i/o error'), {code: 'EIO'});
    return original.call(this, target, ...rest);
  });
  const claim = () => invoke(profiles, {url: '/profile/handoff/claim', method: 'POST', headers: {'remote-user': 'person-1', 'remote-groups': 'org, acme', 'x-fyso-grant-claim': claimSecret}});
  assert.equal((await claim()).status, 503);
  assert.equal(fs.existsSync(file), true, 'the grant is kept');
  failing = false;
  assert.equal((await claim()).status, 204);
  assert.equal(fs.existsSync(file), false, 'one use');
});

test('requires a gateway identity on profile routes', async () => {
  const profiles = profileSessions({env, auth: {}, access: {}});
  // Everything but the sign-in routes needs the person the gateway names.
  for (const [route, method] of [['/profile/logout', 'POST'], ['/profile/mcp-token', 'POST'], ['/profile/access', 'GET'], ['/profile/feedback', 'GET'], ['/profile/setup/status', 'GET']]) {
    assert.equal((await invoke(profiles, request(route, undefined, {method}))).status, 401, route);
  }
  // Without Biz-managed access (panel publication keeps its web login) the sign-in routes need it too.
  const publication = profileSessions({env: {...env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}, auth: {}, access: {}});
  assert.equal((await invoke(publication, request('/profile/login', undefined, {method: 'POST'}))).status, 401);
});

test('renders a same-origin sign-in form in the browser language', async () => {
  const profiles = profileSessions({env, auth: {}, access: {}});
  const req = request('/profile/sign-in?error=access_denied', 'person-1');
  req.headers['accept-language'] = 'en-US,en;q=0.9';
  const response = await invoke(profiles, req);
  assert.equal(response.status, 200);
  assert.match(response.body, /Sign in with Fyso Biz/);
  assert.match(response.body, /method="post" action="\/api\/ext\/biz\/profile\/login"/);
  assert.match(response.headers['Content-Security-Policy'], /form-action 'self' https:\/\/biz\.test;/);
  assert.doesNotMatch(response.headers['Content-Security-Policy'], /\*/);
});

test('the sign-in page is styled without loosening its policy: one stylesheet by hash, the mark inlined', async () => {
  const profiles = profileSessions({env, auth: {}, access: {}});
  const response = await invoke(profiles, request('/profile/sign-in?error=access_denied', 'person-1'));
  const csp = response.headers['Content-Security-Policy'];
  const css = response.body.match(/<style>([\s\S]*?)<\/style>/)[1];
  const hash = require('node:crypto').createHash('sha256').update(css).digest('base64');
  assert.ok(csp.includes(`style-src 'sha256-${hash}'`), 'the policy admits exactly the stylesheet the page carries');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /img-src data:;/);
  assert.doesNotMatch(csp, /unsafe-inline|script-src|\*/);
  assert.doesNotMatch(response.body, /<script|style="|https?:\/\/(?!biz\.test)/);
  assert.match(response.body, /<img src="data:image\/png;base64,/);
  assert.match(css, /prefers-color-scheme:dark/);
});

test('the sign-in CSP form-action covers the origin the login redirects to', async () => {
  const url = 'https://biz.test/oauth/authorize?state=s&code_challenge=c';
  const profiles = profileSessions({env, access: {}, auth: {async beginProfile() { return {state: 's', url}; }}});
  const page = await invoke(profiles, request('/profile/sign-in?error=access_denied', 'person-1'));
  const login = await invoke(profiles, request('/profile/login', 'person-1', {method: 'POST'}));
  assert.equal(login.status, 303);
  const sources = page.headers['Content-Security-Policy'].match(/form-action ([^;]+)/)[1].split(' ');
  assert.ok(sources.includes(new URL(login.headers.Location).origin));
});

test('the access report flags an old grant that must reconnect, so the panel does not show it as having no departments', async () => {
  const profiles = profileSessions({
    env, now: () => 1000,
    auth: {
      async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s&code_challenge=c'}; },
      async finishProfile() { return {accessToken: 'old-grant', expiresAt: 7000}; },
    },
    access: {
      async identity() { return {subject: 'person-1'}; },
      async can() { return false; },
      async report() { return {capabilities: [], admin: false, departments: [], policy: null, reauthorizeRequired: true}; },
    },
  });
  const login = await invoke(profiles, request('/profile/login', 'person-1', {method: 'POST'}));
  const cookie = login.headers['Set-Cookie'].split(';')[0];
  const connected = await invoke(profiles, request('/profile/callback?state=s&code=x', 'person-1', {cookie}));
  const session = connected.headers['Set-Cookie'][1].split(';')[0];
  const report = await invoke(profiles, request('/profile/access', 'person-1', {cookie: session}));
  assert.deepEqual(JSON.parse(report.body), {capabilities: [], admin: false, departments: [], policy: null, reauthorizeRequired: true});
});

test('the panel can tell managed access is configured and that no profile session exists yet', async () => {
  const profiles = profileSessions({env, auth: {}, access: {}});
  const status = await invoke(profiles, request('/profile/status', 'person-1'));
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.body), {connected: false});
  // Setup needs a session: without one the panel shows the Connect action instead.
  assert.equal((await invoke(profiles, request('/profile/setup/status', 'person-1'))).status, 403);
  // Not configured: the status route is 404, so the panel shows no Setup tab.
  const plain = profileSessions({env: {...env, FYSO_BIZ_ACCESS_ORGANIZATION: ''}, auth: {}, access: {}});
  assert.equal((await invoke(plain, request('/profile/status', 'person-1'))).status, 404);
});

test('the panel shows Setup with a Connect action when managed access has no profile session', () => {
  const fs = require('node:fs');
  const read = file => fs.readFileSync(`${__dirname}/../panel-src/screens/${file}`, 'utf8');
  assert.match(read('Biz.tsx'), /showSetup = managed\?\.managed === true/);
  assert.match(read('Access.tsx'), /action="\/api\/ext\/biz\/profile\/login"/);
  assert.match(read('Setup.tsx'), /response\?\.status === 403/);
});

// The panel's first Connect saves the profile grant before the preview. A failed preview drops it only when
// the grant is the problem.
async function failedPreview(t, error) {
  let logouts = 0;
  const {setup} = require('../extensions/biz/managed-setup.cjs');
  const {tempProject} = require('./helpers/index.cjs');
  const project = tempProject(t);
  const authLogin = {saveProfile() {}, profileStatus: () => ({connected: false}), profileLogout: () => { logouts++; },
    profileAccessToken: async () => 't',
    async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
    async finishProfile() { return {accessToken: 't', expiresAt: Date.now() + 3600000}; }};
  const managedSetup = setup({env: project.env, store: authLogin, access: {async report() { throw error; }}});
  const p = profileSessions({env, auth: authLogin, managedSetup, access: {async identity() { return {subject: 'person-1'}; }}});
  const login = await invoke(p, request('/profile/login', 'person-1', {method: 'POST'}));
  const binding = login.headers['Set-Cookie'].split(';')[0];
  const cb = await invoke(p, request('/profile/callback?state=s&code=c', 'person-1', {cookie: binding}));
  const session = cb.headers['Set-Cookie'][1].split(';')[0];
  const out = await invoke(p, request('/profile/setup/preview', 'person-1', {method: 'POST', cookie: session}));
  return {logouts, status: out.status};
}

test('the Setup panel previews before publishing and both languages have the preview strings', () => {
  const fs = require('node:fs');
  const read = file => fs.readFileSync(`${__dirname}/../${file}`, 'utf8');
  const setupScreen = read('panel-src/screens/Setup.tsx');
  assert.match(setupScreen, /run\("publish-preview"/);
  assert.match(setupScreen, /run\("publish", \{version:pub\.version, digest:pub\.digest\}/);
  assert.doesNotMatch(setupScreen, /run\("publish", undefined/);
  assert.match(read('extensions/biz/panel/main.js'), /publish-preview/);
  const [en, es] = ['en', 'es'].map(l => JSON.parse(read(`panel-src/locales/${l}.json`)).setup);
  assert.deepEqual(Object.keys(en.pub).sort(), Object.keys(es.pub).sort());
  for (const key of ['framework_update_required', 'preview_stale', 'publish_failed']) assert.ok(en.errors[key] && es.errors[key], key);
  for (const key of ['connectedPublisher', 'publishedVersion']) assert.ok(en[key] && es[key], key);
});

// A signed-in browser user and the setup routes with a fake managed setup.
async function withSession(managedSetup, access = {async identity() { return {subject: 'person-1'}; }}) {
  const authLogin = {saveProfile() {}, async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
    async finishProfile() { return {accessToken: 't', expiresAt: Date.now() + 3600000}; }};
  const p = profileSessions({env, auth: authLogin, managedSetup, access});
  const login = await invoke(p, request('/profile/login', 'person-1', {method: 'POST'}));
  const cb = await invoke(p, request('/profile/callback?state=s&code=c', 'person-1', {cookie: login.headers['Set-Cookie'].split(';')[0]}));
  const cookie = cb.headers['Set-Cookie'][1].split(';')[0];
  const post = (op, body) => {
    const req = request(`/profile/setup/${op}`, 'person-1', {method: 'POST', cookie});
    const raw = JSON.stringify(body ?? {});
    req[Symbol.asyncIterator] = async function* () { yield raw; };
    return invoke(p, req).then(out => ({...out, json: JSON.parse(out.body)}));
  };
  return {p, post, status: async () => JSON.parse((await invoke(p, request('/profile/setup/status', 'person-1', {cookie}))).body)};
}

test('regression: the shown version is fresh after a publish through the gateway', async t => {
  const h = harness(t, {scenario: 'admin'});
  h.biz.publish('v2');
  const {post, status} = await withSession({
    status: () => ({connected: true}),
    async publish() { h.biz.publish('v3'); return {version: 'v3'}; },
  }, h.access);
  assert.equal((await status()).bizVersion, 'v2');
  const reports = h.biz.count('report');
  assert.equal((await post('publish', {version: 'v3', digest: 'd'})).status, 200);
  assert.equal((await status()).bizVersion, 'v3');
  assert.equal(h.biz.count('report'), reports + 1);
});

test('publish-preview and publish: only through a profile session; publish passes the preview version and digest back', async () => {
  const seen = [];
  const {p, post} = await withSession({status: () => ({connected: true}),
    async publishPreview() { seen.push('preview'); return {version: 'v4', digest: 'd'}; },
    async publish(body) { seen.push(body); return {version: 'v4'}; }});
  // Without a session: refused, and nothing runs.
  assert.equal((await invoke(p, request('/profile/setup/publish-preview', 'person-1', {method: 'POST'}))).status, 403);
  assert.equal((await invoke(p, request('/profile/setup/publish', 'person-1', {method: 'POST'}))).status, 403);
  assert.equal((await invoke(p, request('/profile/setup/publish-preview', 'person-1'))).handled, false, 'POST only');
  assert.deepEqual(seen, []);
  const preview = await post('publish-preview');
  assert.deepEqual([preview.status, preview.json], [200, {version: 'v4', digest: 'd'}]);
  const published = await post('publish', {version: 'v4', digest: 'd', extra: 1});
  assert.equal(published.status, 200);
  assert.deepEqual(seen, ['preview', {version: 'v4', digest: 'd'}]);
});

test('publish-preview and publish answer with the codes the panel acts on', async () => {
  const failing = code => async () => { throw Object.assign(Error(code), {detail: 'tail'}); };
  for (const [code, status] of [['framework_update_required', 409], ['stale_base', 409], ['preview_stale', 409], ['preview_required', 400], ['publish_failed', 502]]) {
    const {post} = await withSession({status: () => ({connected: true}), publishPreview: failing(code), publish: failing(code)});
    for (const op of ['publish-preview', 'publish']) {
      const out = await post(op, {version: 'v4', digest: 'd'});
      assert.deepEqual([out.status, out.json.error], [status, code], `${op} ${code}`);
    }
  }
  const {post} = await withSession({status: () => ({connected: true}), publish: failing('publish_failed')});
  assert.equal((await post('publish', {})).json.detail, 'tail');
});

test('a failed preview keeps the grant when Biz is unavailable or errors, and drops it when the grant is rejected', async t => {
  assert.equal((await failedPreview(t, Object.assign(Error('biz_access_unavailable'), {status: 503}))).logouts, 0);
  assert.equal((await failedPreview(t, Error('dist_failed'))).logouts, 0);
  assert.equal((await failedPreview(t, Object.assign(Error('biz_access_unavailable'), {status: 401}))).logouts, 1);
  assert.equal((await failedPreview(t, Error('reauthorize_required'))).logouts, 1);
});

test('forUser finds the latest live session of a web user, for hosts that never receive the cookie', async () => {
  let now = 1000;
  const profiles = profileSessions({
    env, now: () => now,
    auth: {
      async beginProfile() { return {state: `s${now}`, url: 'https://biz.test/oauth/authorize?state=x'}; },
      async finishProfile() { return {accessToken: `token-${now}`, expiresAt: now + 60_000}; },
    },
    access: {identity: async () => ({subject: 'person-1'}), invalidate() {}},
  });
  const login = async user => {
    const begun = await invoke(profiles, request('/profile/login', user, {method: 'POST'}));
    const binding = /fyso_biz_profile_state=([^;]+)/.exec(begun.headers['Set-Cookie'])[1];
    const done = await invoke(profiles, request(`/profile/callback?state=s${now}&code=c`, user, {cookie: `__Host-fyso_biz_profile_state=${binding}`}));
    assert.equal(done.status, 303);
  };
  assert.equal((await profiles.forUser('person-1')), null);
  await login('person-1');
  assert.equal((await profiles.forUser('person-1')).accessToken, 'token-1000');
  now = 2000;
  await login('person-1');
  assert.equal((await profiles.forUser('person-1')).accessToken, 'token-2000');
  assert.equal((await profiles.forUser('bob')), null);
  assert.equal((await profiles.forUser('')), null);
  now = 2000 + 61_000;
  assert.equal((await profiles.forUser('person-1')), null);
});

test('signing in again offers the grant to the setup after the response; only an adopted grant starts a sync', async () => {
  for (const adopted of [true, false, 'throws']) {
    const calls = [], invalidated = [];
    const managedSetup = {status: () => ({connected: true}),
      reauthorized: async grant => {
        calls.push(['reauthorized', grant.accessToken, typeof grant.ref]);
        if (adopted === 'throws') throw Error('boom');
        return adopted;
      },
      sync: async () => { calls.push(['sync']); return {status: 'noop'}; }};
    const auth = {async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
      async finishProfile() { return {accessToken: 'renewed', expiresAt: Date.now() + 3600000}; }};
    const p = profileSessions({env, auth, managedSetup, access: {async identity() { return {subject: 'person-1'}; }, invalidate: token => invalidated.push(token)}});
    const login = await invoke(p, request('/profile/login', 'person-1', {method: 'POST'}));
    const cb = await invoke(p, request('/profile/callback?state=s&code=c', 'person-1', {cookie: login.headers['Set-Cookie'].split(';')[0]}));
    assert.equal(cb.status, 303);
    assert.deepEqual(calls, [], 'nothing runs before the response: the grant is checked against Biz afterwards');
    for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, adopted === true ? [['reauthorized', 'renewed', 'string'], ['sync']] : [['reauthorized', 'renewed', 'string']]);
    assert.ok(invalidated.includes('renewed'));
  }
});

test('signing in again resumes a team sync waiting for authorization: once the grant is kept, and after the paused sync', async t => {
  const pending = require('../extensions/biz/managed-teams-pending.cjs');
  for (const resumed of [true, false]) {
    const calls = [];
    t.mock.method(pending, 'resume', options => { calls.push(['resume', options.env === env]); return {status: 'started'}; });
    const managedSetup = {status: () => ({connected: true}), reauthorized: () => { calls.push(['reauthorized']); return resumed; },
      sync: async () => { calls.push(['sync']); return {status: 'noop'}; }};
    const auth = {async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
      async finishProfile() { return {accessToken: 'renewed', expiresAt: Date.now() + 3600000}; }};
    const p = profileSessions({env, auth, managedSetup, access: {async identity() { return {subject: 'x'}; }}});
    const login = await invoke(p, request('/profile/login', 'x', {method: 'POST'}));
    const cb = await invoke(p, request('/profile/callback?state=s&code=c', 'x', {cookie: login.headers['Set-Cookie'].split(';')[0]}));
    assert.equal(cb.status, 303);
    for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, resumed ? [['reauthorized'], ['sync'], ['resume', true]] : [['reauthorized'], ['resume', true]], 'the delivery comes after the grant is kept and the paused sync');
    pending.resume.mock.restore();
  }
  // A resume that fails never fails the sign-in.
  t.mock.method(pending, 'resume', () => { throw Error('spawn failed'); });
  const auth = {async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
    async finishProfile() { return {accessToken: 'renewed', expiresAt: Date.now() + 3600000}; }};
  const p = profileSessions({env, auth, managedSetup: {status: () => ({connected: true}), reauthorized: () => false}, access: {async identity() { return {subject: 'x'}; }}});
  const login = await invoke(p, request('/profile/login', 'x', {method: 'POST'}));
  assert.equal((await invoke(p, request('/profile/callback?state=s&code=c', 'x', {cookie: login.headers['Set-Cookie'].split(';')[0]}))).status, 303);
});

test('the setup status carries the version Biz shows, and records a self-published one', async () => {
  const seen = [];
  const managedSetup = {status: () => ({connected: true, version: 'v2', selfPublished: null, paused: null, notices: []}), noteReport: report => seen.push(report.setup.version)};
  const authLogin = {saveProfile() {}, async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
    async finishProfile() { return {accessToken: 't', expiresAt: Date.now() + 3600000}; }};
  const access = {async identity() { return {subject: 'person-1', name: 'Ana Pérez', organization: 'org'}; }, async report() { return {capabilities: [], admin: true, departments: [], policy: null, reauthorizeRequired: false, setup: {version: 'v3'}}; }};
  const p = profileSessions({env, auth: authLogin, managedSetup, access});
  const login = await invoke(p, request('/profile/login', 'person-1', {method: 'POST'}));
  const cb = await invoke(p, request('/profile/callback?state=s&code=c', 'person-1', {cookie: login.headers['Set-Cookie'].split(';')[0]}));
  const out = await invoke(p, request('/profile/setup/status', 'person-1', {cookie: cb.headers['Set-Cookie'][1].split(';')[0]}));
  assert.equal(JSON.parse(out.body).bizVersion, 'v3');
  assert.deepEqual(JSON.parse(out.body).account, {name: 'Ana Pérez', organization: 'org'});
  assert.deepEqual(seen, ['v3']);
});

test('the Setup panel offers a sign-in when paused for reauthorization, keeps one Disconnect, and has the strings in both languages', () => {
  const fs = require('node:fs');
  const read = file => fs.readFileSync(`${__dirname}/../${file}`, 'utf8');
  const screen = read('panel-src/screens/Setup.tsx');
  assert.match(screen, /action="\/api\/ext\/biz\/profile\/login"/);
  assert.match(screen, /reason === "reauthorize_required"/);
  assert.doesNotMatch(screen, /run\("disconnect"/, 'Disconnect lives in the page header only');
  assert.match(screen, /NOTICES_SHOWN/);
  const [en, es] = ['en', 'es'].map(l => JSON.parse(read(`panel-src/locales/${l}.json`)).setup);
  for (const key of ['reauthorize', 'reauthorizeButton', 'showAll', 'showMore', 'noticePaused']) assert.ok(en[key] && es[key], key);
  assert.deepEqual(Object.keys(en.codes).sort(), Object.keys(es.codes).sort());
  assert.equal(es.reauthorize, 'Tu conexión con Fyso Biz venció. Volvé a autorizar para seguir sincronizando.');
  for (const text of [en.errors.reauthorize_required, es.errors.reauthorize_required, ...Object.values(en.codes), ...Object.values(es.codes)]) assert.doesNotMatch(text, /reauthorize_required/);
});

function browserLogin(h, user = 'person-1', managedSetup = h.managed, log) {
  const profiles = profileSessions({env: h.env, auth: h.store, access: h.access, now: h.clock.now, managedSetup, log});
  const begin = async () => {
    const login = await invoke(profiles, request('/profile/login', user, {method: 'POST'}));
    assert.equal(login.status, 303);
    const state = new URL(login.headers.Location).searchParams.get('state');
    const cookie = login.headers['Set-Cookie'].split(';')[0];
    return ({includeState = true, ...params} = {code: 'oauth-code'}) => {
      const query = new URLSearchParams(params);
      if (includeState) query.set('state', state);
      return invoke(profiles, request(`/profile/callback?${query}`, user, {cookie}));
    };
  };
  return {profiles, begin};
}

test('a busy gateway preview leaves the running setup credential in place', async t => {
  const fs = require('node:fs');
  const h = harness(t);
  const {begin, profiles} = browserLogin(h, 'person-1', null);
  const callback = await begin();
  const signedIn = await callback();
  const cookie = signedIn.headers['Set-Cookie'][1].split(';')[0];
  const lock = h.project.path('.data/ext/biz/setup.lock');
  fs.mkdirSync(lock);
  const previous = h.project.readProfileGrant();
  const out = await invoke(profiles, request('/profile/setup/preview', 'person-1', {method: 'POST', cookie}));
  assert.deepEqual([out.status, JSON.parse(out.body).error], [409, 'busy']);
  assert.deepEqual(h.project.readProfileGrant(), previous);
});

test('OAuth callback rejects missing and expired state before exchanging the code', async t => {
  const h = harness(t, {grant: false});
  const {begin, profiles} = browserLogin(h);
  const callback = await begin();
  const missing = await callback({includeState: false, code: 'oauth-code'});
  assert.equal(missing.status, 400);
  assert.equal(missing.headers['Set-Cookie'], undefined);
  h.clock.advance(WINDOWS.LOGIN_TTL_MS);
  assert.equal((await callback()).status, 400);
  assert.equal(h.biz.count('oauth.token'), 0);
  assert.equal(h.biz.count('identity'), 0);
  assert.equal((await profiles.forUser('person-1')), null);
});

test('profile cookies are host-only on HTTPS and local HTTP', async t => {
  for (const scheme of ['https', 'http']) {
    await t.test(scheme, async st => {
      const h = harness(st, {project: {env: {FYSO_WEB_SCHEME: scheme, FYSO_HTTP_PORT: '8080'}}});
      const {begin, profiles} = browserLogin(h);
      const callback = await begin();
      const result = await callback();
      assert.equal(result.status, 303);
      const [clear, session] = result.headers['Set-Cookie'];
      // The session renews with its refresh token, so its cookie lasts the session's upper bound (30 days).
      // Biz-managed: the session covers the environment's domain, so `__Secure-` over HTTPS (`__Host-` forbids a Domain).
      const flags = ['Path=/', `Domain=${h.env.FYSO_WEB_DOMAIN}`, 'HttpOnly', 'SameSite=Lax', 'Max-Age=2592000'];
      if (scheme === 'https') flags.push('Secure');
      const [pair, ...attributes] = session.split('; ');
      const prefix = scheme === 'https' ? '__Secure-' : '';
      assert.equal(pair.split('=')[0], `${prefix}fyso_biz_profile`);
      assert.deepEqual(attributes, flags);
      // The binding of the sign-in stays host-only.
      assert.doesNotMatch(clear, /;\s*Domain=/i);
      assert.match(clear, /Max-Age=0(?:;|$)/);
      const profile = await invoke(profiles, request('/profile/status', 'person-1', {cookie: pair}));
      assert.deepEqual(JSON.parse(profile.body), {connected: true, subject: 'person-1'});
      const mcp = await invoke(profiles, request('/profile/mcp-token', 'person-1', {method: 'POST', cookie: pair}));
      if (scheme === 'http') assert.equal(mcp.status, 403);
    });
  }
});

test('forUser skips a newer short-lived session and returns the older live session, which renews', async t => {
  const h = harness(t);
  const {begin, profiles} = browserLogin(h);
  const older = await begin();
  assert.equal((await older()).status, 303);
  const newer = await begin();
  h.biz.queue('oauth.token', fakeBiz.ok({access_token: 'short-lived', token_type: 'Bearer', expires_in: 2}));
  assert.equal((await newer()).status, 303);
  assert.equal((await profiles.forUser('person-1')).accessToken, 'short-lived');
  h.clock.advance(2_000);
  assert.equal((await profiles.forUser('person-1')).accessToken, 'access-1');
  h.clock.advance(WINDOWS.SESSION_TTL_MS - 2_000);
  // The older session renews with its refresh token instead of ending with its first access token.
  const renewed = await profiles.forUser('person-1');
  assert.ok(renewed && renewed.accessToken !== 'access-1');
});

test('sign-in by someone who may connect the agent saves the replacement credential and resumes the paused setup sync', async t => {
  const h = harness(t);
  h.connect({version: 'v2', etag: h.biz.etag});
  h.biz.revoke('profile-token');
  assert.deepEqual(await h.managed.sync(), {status: 'paused', reason: 'reauthorize_required'});
  h.biz.publish('v3');
  // The signing-in person is an administrator; the sync that follows reads their grant as an ordinary member (no publishing).
  h.biz.person('access-1', {scenario: 'admin'});

  // Observe completion of the real reauthorization and sync triggered after the callback.
  let sync;
  const managedSetup = {...h.managed,
    async reauthorized(grant) { const adopted = await h.managed.reauthorized(grant); h.biz.person('access-1', {scenario: 'member'}); return adopted; },
    sync() { return sync = h.managed.sync(); }};
  const {begin} = browserLogin(h, 'person-1', managedSetup);
  const callback = await begin();
  assert.equal((await callback()).status, 303);
  assert.equal(sync, undefined);
  for (let i = 0; i < 200 && !sync; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(sync, 'the callback scheduled a sync');
  assert.equal((await sync).status, 'applied');
  assert.equal(h.managed.status().paused, null);
  assert.equal(h.project.readProfileGrant().accessToken, 'access-1');
  assert.equal(h.biz.last('report').token, 'access-1');
  assert.equal(h.project.readState().version, 'v3');
});

test('sign-in by someone who may not connect the agent leaves the stored credential and the pause alone', async t => {
  const h = harness(t);
  h.connect({version: 'v2', etag: h.biz.etag});
  h.biz.revoke('profile-token');
  assert.deepEqual(await h.managed.sync(), {status: 'paused', reason: 'reauthorize_required'});
  h.biz.person('access-1', {scenario: 'member'});
  let adopted = null, sync = false;
  const managedSetup = {...h.managed,
    async reauthorized(grant) { return adopted = await h.managed.reauthorized(grant); },
    sync() { sync = true; return h.managed.sync(); }};
  const {begin} = browserLogin(h, 'person-1', managedSetup);
  assert.equal((await (await begin())()).status, 303);
  for (let i = 0; i < 200 && adopted === null; i++) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(adopted, false);
  assert.equal(sync, false);
  assert.equal(h.managed.status().paused.reason, 'reauthorize_required');
  assert.notEqual(h.project.readProfileGrant().accessToken, 'access-1');
});

test('OAuth denial and credentials with less than a second of life cannot start a session', async t => {
  const h = harness(t, {grant: false});
  const {begin, profiles} = browserLogin(h);
  const denied = await begin();
  assert.equal((await denied({error: 'access_denied'})).status, 403);
  assert.equal(h.biz.count('oauth.token'), 0);

  const short = await begin();
  h.biz.queue('oauth.token', fakeBiz.ok({access_token: 'short-lived', token_type: 'Bearer', expires_in: 0.5}));
  assert.equal((await short()).status, 403);
  assert.equal((await profiles.forUser('person-1')), null);
});

// The lasting panel session: stored encrypted under .data/ext/biz/profile/, renewed with the rotating refresh token.
const restart = h => profileSessions({env: h.env, auth: h.store, access: h.access, now: h.clock.now, managedSetup: h.managed});
const refreshes = h => h.biz.callsTo('oauth.token').filter(call => call.body?.grant_type === 'refresh_token').map(call => call.body.refresh_token);
const revocations = h => h.biz.callsTo('oauth.token').filter(call => call.body?.token_type_hint === 'refresh_token').map(call => call.body.token);
async function signedIn(h) {
  const {begin, profiles} = browserLogin(h);
  const result = await (await begin())();
  assert.equal(result.status, 303);
  return {profiles, cookie: result.headers['Set-Cookie'][1].split(';')[0]};
}
const sessionFiles = h => {
  const fs = require('node:fs');
  try { return fs.readdirSync(h.project.path('.data/ext/biz/profile')).map(name => fs.readFileSync(h.project.path(`.data/ext/biz/profile/${name}`), 'utf8')); } catch { return []; }
};

test('a panel session survives a restart, renews ahead of expiry and keeps only ciphertext on disk', async t => {
  const h = harness(t, {grant: false});
  const {cookie} = await signedIn(h);
  assert.equal(sessionFiles(h).length, 1);
  assert.doesNotMatch(sessionFiles(h)[0], /access-1|refresh-1|ana/);

  let profiles = restart(h);
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-1');
  assert.equal(await profiles.current(request('/', 'luis', {cookie})), null);
  assert.deepEqual(refreshes(h), []);

  h.clock.advance(3_600_000 - 4 * 60_000);
  const [one, two] = await Promise.all([profiles.current(request('/', 'person-1', {cookie})), profiles.current(request('/', 'person-1', {cookie}))]);
  assert.deepEqual([one.accessToken, two.accessToken], ['access-2', 'access-2']);
  assert.deepEqual(refreshes(h), ['refresh-1'], 'one renewal for concurrent requests');

  // The rotated token was stored before use: a restart neither renews again nor spends the old one.
  profiles = restart(h);
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-2');
  assert.deepEqual(refreshes(h), ['refresh-1']);
  const access = await invoke(profiles, request('/profile/access', 'person-1', {cookie}));
  assert.equal(JSON.parse(access.body).capabilities.includes('app:panel'), true);
  assert.equal(h.biz.last('report').token, 'access-2');
});

test('an outage keeps the panel session; Biz refusing the renewal ends it and its stored record', async t => {
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  h.clock.advance(3_600_000 - 60_000);
  h.biz.queue('oauth.token', fakeBiz.http(503));
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-1');
  h.biz.queue('oauth.token', fakeBiz.http(429));
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-1');
  for (const status of [408, 404]) {
    h.biz.queue('oauth.token', fakeBiz.http(status));
    assert.equal((await profiles.current(request('/', 'person-1', {cookie})))?.accessToken, 'access-1');
    assert.equal(sessionFiles(h).length, 1, 'the disk session survives an unexpected 4xx');
  }
  assert.equal((await restart(h).current(request('/', 'person-1', {cookie}))).accessToken, 'access-2');
  h.clock.advance(3_600_000 - 60_000);
  h.biz.refreshRefused = true;
  assert.equal(await restart(h).current(request('/', 'person-1', {cookie})), null);
  assert.deepEqual(sessionFiles(h), []);
  assert.equal(await restart(h).current(request('/', 'person-1', {cookie})), null);
});

test('a v0.8.11 panel session survives a refresh timeout and recovers after restart', async t => {
  const fs = require('node:fs');
  // Captured from signedIn(harness(t, {grant: false})) on v0.8.11 using only fake Biz data.
  const {cookie, filename, record} = require('./fixtures/profile-session-v0.8.11.json');
  const h = harness(t, {grant: false});
  const dir = h.project.path('.data/ext/biz/profile');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(h.project.path(`.data/ext/biz/profile/${filename}`), JSON.stringify(record));
  const req = request('/', 'person-1', {cookie});

  h.clock.advance(3_600_000 - 60_000);
  h.biz.queue('oauth.token', fakeBiz.http(408));
  assert.equal((await restart(h).current(req))?.accessToken, 'access-1');

  h.clock.advance(2 * 60_000);
  h.biz.queue('oauth.token', fakeBiz.http(200, {
    token_type: 'bearer', access_token: 'renewed-access', refresh_token: 'rotated-refresh', expires_in: 3600,
  }));
  assert.equal((await restart(h).current(req))?.accessToken, 'renewed-access');
  assert.deepEqual(refreshes(h), ['refresh-1', 'refresh-1']);
  assert.equal((await restart(h).current(req))?.accessToken, 'renewed-access');
  assert.equal(refreshes(h).length, 2);
});

test('a temporary profile store read error keeps the persisted session available for retry', async t => {
  const fs = require('node:fs');
  const h = harness(t, {grant: false});
  const {cookie} = await signedIn(h);
  const dir = h.project.path('.data/ext/biz/profile');
  const [name] = fs.readdirSync(dir);
  const file = h.project.path(`.data/ext/biz/profile/${name}`);
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(Error('temporary read failure'), {code: 'EIO'});
    return read(target, ...args);
  });
  const profiles = restart(h);
  try {
    await assert.rejects(profiles.current(request('/', 'person-1', {cookie})), {code: 'EIO'});
    assert.equal(fs.existsSync(file), true, 'a transient read error must not delete the record');
  } finally {
    mock.mock.restore();
  }
  assert.equal((await profiles.current(request('/', 'person-1', {cookie})))?.accessToken, 'access-1');
});

test('Biz asking to authorize again with a 401 reads like its 200 flag: the session stays and the panel offers the sign-in', async t => {
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  h.biz.queue('report', fakeBiz.http(401, {error: 'reauthorize_required'}));
  const access = await invoke(profiles, request('/profile/access', 'person-1', {cookie}));
  assert.equal(access.status, 200);
  assert.deepEqual([JSON.parse(access.body).reauthorizeRequired, JSON.parse(access.body).capabilities], [true, []]);
  assert.ok(await profiles.current(request('/', 'person-1', {cookie})));
});

test('a grant handed to the managed setup has one owner: the session renews through it and never revokes it', async t => {
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  assert.equal((await invoke(profiles, request('/profile/setup/preview', 'person-1', {method: 'POST', cookie}))).status, 200);
  assert.equal(h.project.readProfileGrant().refreshToken, 'refresh-1');

  // Four minutes before expiry the session would renew on its own; the saved grant is the owner now, and it renews
  // within its own minute. Its refresh token is spent once, by the owner.
  h.clock.advance(3_600_000 - 4 * 60_000);
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-1');
  h.clock.advance(3 * 60_000 + 30_000);
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-2');
  assert.deepEqual(refreshes(h), ['refresh-1']);
  assert.equal(h.project.readProfileGrant().refreshToken, 'refresh-2');

  // A second preview does not hand over the session's stale copy, and a restart still renews through the owner.
  assert.equal((await invoke(profiles, request('/profile/setup/preview', 'person-1', {method: 'POST', cookie}))).status, 200);
  assert.equal(h.project.readProfileGrant().refreshToken, 'refresh-2');
  assert.equal((await restart(h).current(request('/', 'person-1', {cookie}))).accessToken, 'access-2');

  assert.equal((await invoke(profiles, request('/profile/logout', 'person-1', {method: 'POST', cookie}))).status, 204);
  assert.deepEqual(revocations(h), []);
  assert.equal(h.store.profileStatus().connected, true);
});

test('signing out revokes a grant only the session holds', async t => {
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  assert.equal((await invoke(profiles, request('/profile/logout', 'person-1', {method: 'POST', cookie}))).status, 204);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(revocations(h), ['refresh-1']);
  assert.equal(await restart(h).current(request('/', 'person-1', {cookie})), null);
});

test('a tampered session record signs that person out; the remote MCP token survives a restart', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  const issued = await invoke(profiles, request('/profile/mcp-token', 'person-1', {method: 'POST', cookie}));
  assert.equal(issued.status, 200);
  const digest = createHash('sha256').update(JSON.parse(issued.body).token.slice('fyso-ext-biz.'.length)).digest('hex');
  assert.equal((await restart(h).remote(digest)).accessToken, 'access-1');

  const dir = h.project.path('.data/ext/biz/profile');
  const [name] = fs.readdirSync(dir);
  const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({...record, data: record.data.slice(0, -4) + 'AAAA'}));
  assert.equal(await restart(h).current(request('/', 'person-1', {cookie})), null);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a session Biz asks to authorize again is not renewed: it ends with its token and the panel signs in again', async t => {
  const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  h.biz.scenario('reauthorize');
  h.clock.advance(3_600_000 - 4 * 60_000);
  // Still signed in for the rest of the token's life (the Setup tab offers Authorize again), never renewed.
  assert.equal((await profiles.current(request('/', 'person-1', {cookie}))).accessToken, 'access-1');
  assert.deepEqual(refreshes(h), []);
  h.clock.advance(4 * 60_000);
  assert.equal(await profiles.current(request('/', 'person-1', {cookie})), null);
  assert.equal(await restart(h).current(request('/', 'person-1', {cookie})), null);
  const policy = projectPolicy({env: h.env, profiles, access: h.access, root: h.root, now: h.clock.now});
  const out = {};
  await policy({headers: {'remote-user': 'person-1', 'remote-groups': 'acme', cookie, 'x-fyso-policy-host': 'panel.demo.test', 'x-forwarded-method': 'GET', 'x-fyso-policy-path': '/'}},
    {writeHead(status, headers) { Object.assign(out, {status, headers}); return this; }, end() {}});
  assert.deepEqual([out.status, out.headers?.Location], [303, '/api/ext/biz/profile/login']);
});

// Sign-in with Fyso Business: the gateway names the person by their Biz subject in Remote-User and gives them their
// organization as Remote-Groups (the extension's session check; before that, Tinyauth's provider); a local user has no groups.
function fromBizLogin({identity = 'subject-1'} = {}) {
  return profileSessions({
    env, now: () => 1000,
    auth: {
      async beginProfile() { return {state: 'auto-state', url: 'https://biz.test/oauth/authorize?state=auto-state'}; },
      async finishProfile() { return {accessToken: 'token', refreshToken: 'refresh', expiresAt: 9_000_000}; },
    },
    access: {invalidate() {}, async identity() { return {subject: identity}; }},
    sessionStore: {cookieIndex: () => null, create: (_, fields) => ({...fields, index: 'i'}), write() {}, remove() {}},
  });
}
const bizRequest = (path, subject, cookie) => ({url: path, method: 'GET', headers: {'remote-user': subject, 'remote-groups': 'org', cookie}});

test('someone the web login signed in with Fyso Business goes straight on to Biz, without the button page', async () => {
  const profiles = fromBizLogin();
  const started = await invoke(profiles, bizRequest('/profile/sign-in', 'subject-1'));
  assert.equal(started.status, 303);
  assert.equal(started.headers.Location, 'https://biz.test/oauth/authorize?state=auto-state');
  assert.match(started.headers['Set-Cookie'], /^__Host-fyso_biz_profile_state=/);
  // A local user (Admin) is told so, with the way out: no form that signs in, no redirect, no local login.
  const local = await invoke(profiles, {url: '/profile/sign-in', method: 'GET', headers: {'remote-user': 'admin', 'remote-email': 'admin@demo.test'}});
  assert.equal(local.status, 403);
  assert.equal(local.headers.Location, undefined);
  assert.doesNotMatch(local.body, /<form/);
  assert.match(local.body, /href="https:\/\/auth\.demo\.test\/logout"/);
});

test('a panel sign-in after a Fyso Business web login must be the same Biz person', async () => {
  for (const [identity, status] of [['subject-1', 303], ['someone-else', 403]]) {
    const profiles = fromBizLogin({identity});
    const started = await invoke(profiles, bizRequest('/profile/sign-in', 'subject-1'));
    const cookie = started.headers['Set-Cookie'].split(';')[0];
    const back = await invoke(profiles, bizRequest('/profile/callback?state=auto-state&code=c', 'subject-1', cookie));
    assert.equal(back.status, status, identity);
  }
});

test('panel publication declares its own provider: its users keep the sign-in page', async () => {
  const profiles = profileSessions({env: {...env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}, auth: {}, access: {}});
  const page = await invoke(profiles, bizRequest('/profile/sign-in', 'ana@example.com'));
  assert.equal(page.status, 200);
});

// Per-person login: GET /profile/login goes straight to Biz, with a safe return_to and no loop on a refusal.
function loginSessions({user, identity = {subject: 'person-1'}, token = {accessToken: 'token', refreshToken: 'refresh', clientId: 'c', expiresAt: 9_000_000}, environment = env, revoked = []} = {}) {
  let n = 0;
  return profileSessions({
    env: environment, now: () => 1000,
    auth: {
      async beginProfile() { n += 1; return {state: `state-${n}`, url: `https://biz.test/oauth/authorize?state=state-${n}`}; },
      async finishProfile() { return {...token}; },
      async revokeProfile(grant) { revoked.push(grant); },
    },
    access: {invalidate() {}, async identity() { return identity; }},
    sessionStore: {cookieIndex: () => null, create: (_, fields) => ({...fields, index: 'i'}), write() {}, remove() {}},
  });
}
const bizOf = response => new URL(response.headers.Location);
const bindingOf = response => response.headers['Set-Cookie'].split(';')[0];

test('GET /profile/login starts the Biz sign-in at once, bound to the browser and the gateway user', async () => {
  const profiles = loginSessions();
  const login = await invoke(profiles, request('/profile/login', 'person-1'));
  assert.equal(login.status, 303);
  assert.equal(bizOf(login).origin, 'https://biz.test');
  assert.equal(bizOf(login).pathname, '/oauth/authorize');
  assert.match(login.headers['Set-Cookie'], /^__Host-fyso_biz_profile_state=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  // Without the binding cookie, or for another gateway user, the callback opens nothing.
  const state = bizOf(login).searchParams.get('state');
  assert.equal((await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'person-1'))).status, 400);
  assert.equal((await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'bob', {cookie: bindingOf(login)}))).status, 400);
  const back = await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'person-1', {cookie: bindingOf(login)}));
  assert.equal(back.status, 303);
  assert.equal(back.headers.Location, '/#/extensions/biz/overview');
  // The POST of the sign-in page is unchanged.
  assert.equal((await invoke(profiles, request('/profile/login', 'person-1', {method: 'POST'}))).status, 303);
  // A managed environment starts the sign-in for a person without a session (no Remote-User), bound to the browser only.
  assert.equal((await invoke(profiles, request('/profile/login', undefined))).status, 303);
});

test('return_to is followed only inside the project: same origin, or a host of the project domain', async () => {
  const profiles = loginSessions();
  const target = async value => {
    const login = await invoke(profiles, request(`/profile/login?return_to=${encodeURIComponent(value)}`, 'person-1'));
    const state = bizOf(login).searchParams.get('state');
    const back = await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'person-1', {cookie: bindingOf(login)}));
    assert.equal(back.status, 303);
    return back.headers.Location;
  };
  assert.equal(await target('/#/extensions/biz/work'), '/#/extensions/biz/work');
  assert.equal(await target('/config/team.yaml?a=1'), '/config/team.yaml?a=1');
  assert.equal(await target('https://omb.demo.test/'), 'https://omb.demo.test/');
  assert.equal(await target('https://panel.demo.test/x'), '/x');
  for (const bad of ['//evil.test/', 'https://evil.test/', 'https://demo.test.evil.test/', 'https://omb.demo.test:8443/', 'http://omb.demo.test/',
    'https://user@omb.demo.test/', 'javascript:alert(1)', '/\\evil.test', '/a\nb', 'https://evildemo.test/',
    '/api/ext/biz/profile/login', '/extensions/biz/sign-in?auto=1', '', 'x'.repeat(3000)]) {
    assert.equal(await target(bad), '/#/extensions/biz/overview', bad);
  }
});

test('a person who already has a session goes on to return_to instead of signing in again', async t => {
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  const again = await invoke(profiles, request('/profile/login?return_to=https%3A%2F%2Fomb.demo.test%2F', 'person-1', {cookie}));
  assert.deepEqual([again.status, again.headers.Location], [303, 'https://omb.demo.test/']);
  assert.equal(again.headers['Set-Cookie'], undefined);
  // Another gateway user's browser does not borrow it.
  const other = await invoke(profiles, request('/profile/login', 'bob', {cookie}));
  assert.equal(bizOf(other).origin, 'https://biz.test');
});

test('a sign-in that ends without a session shows the page with the reason and never redirects again', async () => {
  const profiles = loginSessions();
  for (const [query, status, error] of [['error=access_denied', 403, /did not authorize|no autoriz/], ['code=c', 400, /expired|venci/]]) {
    const login = await invoke(profiles, request('/profile/login', 'person-1'));
    const state = bizOf(login).searchParams.get('state');
    const cookie = query.startsWith('code') ? undefined : bindingOf(login);
    const back = await invoke(profiles, request(`/profile/callback?state=${state}&${query}`, 'person-1', {cookie}));
    assert.equal(back.status, status);
    assert.equal(back.headers.Location, undefined);
    assert.match(back.headers['Content-Type'], /text\/html/);
    assert.match(back.body, error);
    assert.match(back.body, /<form method="post" action="\/api\/ext\/biz\/profile\/login">/);
    assert.equal(back.headers['Set-Cookie'], undefined);
  }
  // The page itself never goes on by itself when it carries an error, even for a Fyso Business web login.
  const page = await invoke(profiles, {url: '/profile/sign-in?error=identity_mismatch', method: 'GET', headers: {'remote-user': 'sub', 'remote-groups': 'org', 'accept-language': 'en'}});
  assert.equal(page.status, 200);
  assert.match(page.body, /role="alert">This Fyso Biz account is not the person/);
  // An unknown code shows no text, and the page is the same page.
  const unknown = await invoke(profiles, request('/profile/sign-in?error=%3Cscript%3E', 'person-1'));
  assert.equal(unknown.status, 200);
  assert.doesNotMatch(unknown.body, /role="alert"|<script/);
});

test('the denied-panel page explains it in both languages and offers to sign in again', async () => {
  const profiles = loginSessions();
  for (const [language, message, button] of [['en', /does not have access to this project's panel/, 'Sign in again'], ['es', /no tiene acceso al panel de este proyecto/, 'Ingresar de nuevo']]) {
    const req = request('/profile/sign-in?error=panel_access_denied', 'person-1');
    req.headers['accept-language'] = language;
    const page = await invoke(profiles, req);
    assert.equal(page.status, 200);
    assert.equal(page.headers.Location, undefined);
    assert.match(page.body, message);
    assert.match(page.body, new RegExp(`<form method="post" action="/api/ext/biz/profile/login"><button type="submit">${button}</button>`));
  }
});

test('the reauthorization page shows a localized reason without starting a redirect', async () => {
  const profiles = loginSessions();
  for (const [language, message] of [['en', /Your Fyso Biz authorization expired/], ['es', /Tu autorización de Fyso Biz venció/]]) {
    const req = request('/profile/sign-in?error=reauthorize_required', 'person-1');
    req.headers['accept-language'] = language;
    const page = await invoke(profiles, req);
    assert.equal(page.status, 200);
    assert.equal(page.headers.Location, undefined);
    assert.match(page.body, message);
  }
});

test('Biz not answering when the sign-in starts shows the page with a retry (never an empty 502), and API callers keep the bare status', async () => {
  const events = [];
  let failure = Error('connection_failed');
  const profiles = profileSessions({env, now: () => 1000, log: event => events.push(event), access: {},
    auth: {async beginProfile() { throw failure; }, async beginLoopbackProfile() { throw failure; }}});
  // Every route a browser starts the sign-in from, automatic or by the page's button.
  for (const [url, method] of [['/profile/sign-in?auto=1', 'GET'], ['/profile/login', 'GET'], ['/profile/login?consent=1', 'POST']]) {
    const page = await invoke(profiles, {...request(url, 'person-1', {method}), headers: {'remote-user': 'person-1', 'remote-groups': BIZ_GROUPS, 'accept-language': 'en'}});
    assert.equal(page.status, 502, `${method} ${url}`);
    assert.match(page.headers['Content-Type'], /^text\/html/);
    assert.equal(page.headers.Location, undefined);
    assert.match(page.body, /role="alert">Fyso Biz could not be reached to finish the sign-in\. Try again in a moment\./);
    assert.match(page.body, /<button type="submit">Try again<\/button>/);
    assert.match(page.body, /<form method="post" action="\/api\/ext\/biz\/profile\/login">/);
  }
  assert.deepEqual(events, Array(3).fill('Fyso Biz: panel sign-in failed (start: connection_failed)'));
  // Anything else that goes wrong is a failed sign-in, still with the retry.
  failure = Error('boom');
  const other = await invoke(profiles, request('/profile/login', 'person-1'));
  assert.equal(other.status, 502);
  assert.match(other.body, /Probá de nuevo\./);
  assert.match(other.body, /Reintentar/);
  assert.equal(events.at(-1), 'Fyso Biz: panel sign-in failed (start: unexpected_error)');
  // The desktop app and the other API routes answer JSON or nothing, not a page.
  const handoff = await invoke(profiles, request('/profile/handoff?redirect_uri=http%3A%2F%2F127.0.0.1%3A4000%2Fcallback', 'person-1', {method: 'POST'}));
  assert.equal(handoff.status, 502);
  assert.equal(handoff.body, undefined);
});

test('the sign-in page and its button carry a valid return_to to the callback, and drop an invalid one', async () => {
  const profiles = loginSessions();
  const back = 'https://biz.demo.test/login';
  const page = await invoke(profiles, request(`/profile/sign-in?error=reauthorize_required&return_to=${encodeURIComponent(back)}`, 'person-1'));
  assert.equal(page.status, 200);
  assert.match(page.body, new RegExp(`<form method="post" action="/api/ext/biz/profile/login\\?consent=1&return_to=${encodeURIComponent(back)}">`));
  // The button's POST (with or without the reconnect consent) comes back to it.
  for (const query of [`return_to=${encodeURIComponent(back)}`, `consent=1&return_to=${encodeURIComponent(back)}`]) {
    const login = await invoke(profiles, request(`/profile/login?${query}`, 'person-1', {method: 'POST'}));
    assert.equal(bizOf(login).searchParams.has('prompt'), query.startsWith('consent'));
    const state = bizOf(login).searchParams.get('state');
    const done = await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'person-1', {cookie: bindingOf(login)}));
    assert.equal(done.headers.Location, back);
  }
  // A target outside the project is not carried: the page and the POST keep the plain behavior.
  for (const bad of ['https://evil.test/login', '//evil.test/', '/api/ext/biz/profile/login']) {
    const unsafe = await invoke(profiles, request(`/profile/sign-in?error=reauthorize_required&return_to=${encodeURIComponent(bad)}`, 'person-1'));
    assert.match(unsafe.body, /<form method="post" action="\/api\/ext\/biz\/profile\/login\?consent=1">/);
    const login = await invoke(profiles, request(`/profile/login?return_to=${encodeURIComponent(bad)}`, 'person-1', {method: 'POST'}));
    const state = bizOf(login).searchParams.get('state');
    const done = await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'person-1', {cookie: bindingOf(login)}));
    assert.equal(done.headers.Location, '/#/extensions/biz/overview', bad);
  }
});

test('the sign-in CSP form-action adds only the validated origin the callback returns to, never a wildcard', async () => {
  const profiles = loginSessions();
  // With an `error` the page shows (a Biz web login with none continues to Biz by itself, with no page).
  const formAction = async returnTo => (await invoke(profiles, request(`/profile/sign-in?error=reauthorize_required${returnTo === undefined ? '' : `&return_to=${encodeURIComponent(returnTo)}`}`, 'person-1')))
    .headers['Content-Security-Policy'].match(/form-action ([^;]+);/)[1];
  // Another host of the project: its exact origin (scheme and port included), once.
  assert.equal(await formAction('https://biz.demo.test/login'), "'self' https://biz.test https://biz.demo.test");
  assert.equal(await formAction('https://biz.demo.test/a/b?c=d#e'), "'self' https://biz.test https://biz.demo.test");
  // The panel's own origin (a path or its absolute address), no return_to, or one that is refused: nothing is added.
  for (const same of ['/#/extensions/biz/overview', 'https://panel.demo.test/x', undefined, 'https://evil.test/login', '//evil.test/', 'https://biz.demo.test.evil.test/', 'http://biz.demo.test/login', 'https://user@biz.demo.test/', '/api/ext/biz/profile/login']) {
    assert.equal(await formAction(same), "'self' https://biz.test", String(same));
  }
  // When Biz itself is the return target its origin is not repeated.
  assert.equal(await formAction('https://biz.test/x'), "'self' https://biz.test");
});

test('callback diagnostics distinguish exchange and profile failures, and a new login succeeds', async t => {
  const h = harness(t, {grant: false});
  const events = [];
  const {begin, profiles} = browserLogin(h, 'person-1', h.managed, event => events.push(event));

  h.biz.queue('oauth.token', fakeBiz.http(502));
  assert.equal((await (await begin())()).status, 502);
  h.biz.queue('identity', fakeBiz.http(503, {error: 'untrusted-userinfo-error'}));
  assert.equal((await (await begin())()).status, 502);
  assert.equal(await profiles.forUser('person-1'), null);
  assert.deepEqual(events, [
    'Fyso Biz: panel sign-in failed (token_exchange: remote_unavailable)',
    'Fyso Biz: panel sign-in failed (profile_validation: biz_access_unavailable, HTTP 503)',
  ]);

  const success = await (await begin())();
  assert.equal(success.status, 303);
  assert.ok(await profiles.current(request('/', 'person-1', {cookie: success.headers['Set-Cookie'][1].split(';')[0]})));
});

test('a Biz web login continues to Biz by itself, and the page shows only to explain a refusal', async () => {
  const profiles = loginSessions();
  const page = await invoke(profiles, request('/profile/sign-in?error=access_denied', 'person-1'));
  assert.equal(page.status, 200);
  const plain = await invoke(profiles, request('/profile/sign-in', 'person-1'));
  assert.equal(plain.status, 303);
  const auto = await invoke(profiles, request('/profile/sign-in?auto=1&return_to=https%3A%2F%2Fomb.demo.test%2F', 'person-1'));
  assert.equal(auto.status, 303);
  assert.equal(bizOf(auto).pathname, '/oauth/authorize');
  const state = bizOf(auto).searchParams.get('state');
  const back = await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, 'person-1', {cookie: bindingOf(auto)}));
  assert.equal(back.headers.Location, 'https://omb.demo.test/');
});

test('a token exchange that fails shows the page with the reason (no redirect, no session)', async () => {
  const profiles = profileSessions({env, now: () => 1000, auth: {
    async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
    async finishProfile() { throw Error('connection_failed'); },
  }, access: {}});
  const login = await invoke(profiles, request('/profile/login', 'person-1'));
  const back = await invoke(profiles, request('/profile/callback?state=s&code=c', 'person-1', {cookie: bindingOf(login)}));
  assert.equal(back.status, 502);
  assert.equal(back.headers.Location, undefined);
  assert.equal(await profiles.forUser('person-1'), null);
});

test('panel publication: when the web login names the person by email it must be the Biz account that signed in', async () => {
  const signIn = async (user, identity, revoked = []) => {
    // Panel publication keeps its own provider (a user is an email address), outside the Biz-managed mode.
    const profiles = loginSessions({user, identity, revoked, environment: {...env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}});
    const login = await invoke(profiles, request('/profile/login', user));
    const state = bizOf(login).searchParams.get('state');
    const back = await invoke(profiles, request(`/profile/callback?state=${state}&code=c`, user, {cookie: bindingOf(login)}));
    return {back, profiles, revoked};
  };
  // Same address, any case: a session.
  assert.equal((await signIn('Ana@Example.com', {subject: 's', email: 'ana@example.COM'})).back.status, 303);
  // Another address: 403 identity_mismatch, no session, the grant is not kept, the page says so.
  const wrong = await signIn('ana@example.com', {subject: 's', email: 'bob@example.com'});
  assert.equal(wrong.back.status, 403);
  assert.match(wrong.back.body, /no es la persona|is not the person/);
  assert.equal(wrong.back.headers['Set-Cookie'], undefined);
  assert.equal(await wrong.profiles.forUser('ana@example.com'), null);
  assert.deepEqual(wrong.revoked, [{clientId: 'c', refreshToken: 'refresh'}]);
  // Biz sends no email today: the previous behaviour holds. A user name that is not an address is not compared.
  assert.equal((await signIn('ana@example.com', {subject: 's'})).back.status, 303);
  assert.equal((await signIn('person-1', {subject: 's', email: 'bob@example.com'})).back.status, 303);
});

test('the access client passes the email Biz sends in the profile, and omits it otherwise', async () => {
  const {projectAccess} = require('../extensions/biz/project-access.cjs');
  const identity = profile => projectAccess({env, transport: async () => Response.json({sub: 's', scope: 'framework_access', organization: 'org', ...profile})}).identity('t');
  assert.deepEqual(await identity({}), {subject: 's', organization: 'org'});
  assert.deepEqual(await identity({email: 'ana@example.com'}), {subject: 's', organization: 'org', email: 'ana@example.com'});
  assert.deepEqual(await identity({email: 42}), {subject: 's', organization: 'org'});
});

test('a session nobody uses for a week ends and revokes its grant; using it keeps it, even past a week in total', async t => {
  const DAY = 24 * 60 * 60 * 1000;
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  for (let day = 0; day < 3; day++) {
    h.clock.advance(3 * DAY);
    assert.ok(await profiles.current(request('/', 'person-1', {cookie})), `day ${(day + 1) * 3}`);
  }
  assert.equal(revocations(h).length, 0);
  // The use was recorded in the store: a restart still knows it.
  h.clock.advance(5 * DAY);
  assert.ok(await restart(h).current(request('/', 'person-1', {cookie})), 'a restart keeps the last use');
  h.clock.advance(8 * DAY);
  assert.equal(await profiles.current(request('/', 'person-1', {cookie})), null);
  assert.equal(await restart(h).current(request('/', 'person-1', {cookie})), null);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); // the revocation is best effort and not awaited
  assert.equal(revocations(h).length, 1);
  assert.deepEqual(sessionFiles(h), []);
});

test('use is recorded at most every ten minutes, so a request does not write the store', async t => {
  const h = harness(t, {grant: false});
  const {profiles, cookie} = await signedIn(h);
  const stamp = () => sessionFiles(h).map(file => JSON.parse(file).data).join();
  const before = stamp();
  for (let i = 0; i < 5; i++) { h.clock.advance(60_000); await profiles.current(request('/', 'person-1', {cookie})); }
  assert.equal(stamp(), before);
  h.clock.advance(6 * 60_000);
  await profiles.current(request('/', 'person-1', {cookie}));
  assert.notEqual(stamp(), before);
});

test('a grant that opens no session is revoked: a profile Biz rejects, a refused sign-in, a mismatch', async () => {
  const cases = [
    ['invalid profile', {}, async () => { throw Error('invalid_biz_profile'); }, 502],
    ['short-lived', {token: {accessToken: 't', refreshToken: 'refresh', clientId: 'c', expiresAt: 1500}}, null, 403],
    ['not the web login subject', {}, async () => ({subject: 'someone-else'}), 403],
  ];
  for (const [name, options, identity, status] of cases) {
    const revoked = [];
    const profiles = loginSessions({...options, revoked});
    let sessions = profiles;
    if (identity) {
      sessions = profileSessions({env, now: () => 1000, auth: {
        async beginProfile() { return {state: 's', url: 'https://biz.test/oauth/authorize?state=s'}; },
        async finishProfile() { return {accessToken: 't', refreshToken: 'refresh', clientId: 'c', expiresAt: 9_000_000}; },
        async revokeProfile(grant) { revoked.push(grant); },
      }, access: {invalidate() {}, identity}});
    }
    const login = await invoke(sessions, request('/profile/login', 'person-1'));
    const state = new URL(login.headers.Location).searchParams.get('state');
    const back = await invoke(sessions, request(`/profile/callback?state=${state}&code=c`, 'person-1', {cookie: bindingOf(login)}));
    assert.equal(back.status, status, name);
    assert.equal(await sessions.forUser('person-1'), null, name);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(revoked, [{clientId: 'c', refreshToken: 'refresh'}], name);
  }
});

test('explicit reconnect requests consent without changing normal sign-in', async () => {
  const profiles = profileSessions({
    env, access: {},
    auth: { async beginProfile() {
      return {state: 'reconnect-state', url: 'https://biz.test/oauth/authorize?state=reconnect-state&code_challenge=challenge'};
    }},
  });
  const normal = await invoke(profiles, request('/profile/login', 'person-1', {method: 'POST'}));
  assert.equal(new URL(normal.headers.Location).searchParams.has('prompt'), false);
  const explicit = await invoke(profiles, request('/profile/login?consent=1', 'person-1', {method: 'POST'}));
  assert.equal(explicit.status, 303);
  const destination = new URL(explicit.headers.Location);
  assert.equal(destination.searchParams.get('prompt'), 'consent');
  assert.equal(destination.searchParams.get('code_challenge'), 'challenge');
});
