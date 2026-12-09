const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {origin, addresses, store} = require('../extensions/biz/auth.cjs');

const BIZ = 'https://biz.example.invalid';
function env() {
  return {FYSO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'biz-auth-')), FYSO_BIZ_URL: BIZ, FYSO_WEB_DOMAIN: 'demo.localhost', FYSO_HTTP_PORT: '6100', FYSO_PROJECT: 'demo'};
}
function server({refresh = true} = {}) {
  const calls = [];
  let n = 0;
  const transport = async (url, options = {}) => {
    calls.push({url, options});
    const reply = body => new Response(JSON.stringify(body), {headers: {'content-type': 'application/json'}});
    if (url.endsWith('/.well-known/oauth-authorization-server')) return reply({authorization_endpoint: `${BIZ}/oauth/authorize`, token_endpoint: `${BIZ}/oauth/token`, registration_endpoint: `${BIZ}/oauth/register`, code_challenge_methods_supported: ['S256']});
    if (url.endsWith('/oauth/register')) return reply({client_id: 'client-1'});
    if (url.endsWith('/oauth/token')) {
      const form = new URLSearchParams(options.body);
      if (form.get('grant_type') === 'refresh_token' && !refresh) return new Response('{}', {status: 400});
      n++;
      return reply({access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: 'bearer', expires_in: 3600, form: Object.fromEntries(form)});
    }
    return new Response('', {status: 404});
  };
  return {transport, calls};
}

test('accepts HTTPS origins and HTTP only on loopback', () => {
  assert.equal(origin('https://biz.example'), 'https://biz.example');
  assert.equal(origin('http://localhost:8787'), 'http://localhost:8787');
  for (const bad of ['http://biz.example', 'https://u:p@biz.example', 'https://biz.example/api', 'ftp://localhost', 'nope']) assert.throws(() => origin(bad), {message: 'invalid_origin'});
});

test('callback and page addresses follow the project gateway', () => {
  assert.deepEqual(addresses(env()), {callback: 'http://biz.demo.localhost:6100/callback', login: 'http://biz.demo.localhost:6100/login', page: 'http://panel.demo.localhost:6100/#/extensions/biz/overview'});
  assert.equal(addresses({...env(), FYSO_WEB_SCHEME: 'https'}).callback, 'https://biz.demo.localhost/callback');
});

test('login uses PKCE S256, stores tokens privately and reuses the registration', async () => {
  const e = env(), {transport, calls} = server(), auth = store({env: e, transport});
  const request = await auth.begin(addresses(e).callback);
  const url = new URL(request.url);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://biz.demo.localhost:6100/callback');
  assert.ok(!request.url.includes(request.verifier));
  await auth.finish(request, 'code-1');
  const token = calls.find(c => c.url.endsWith('/oauth/token'));
  assert.equal(new URLSearchParams(token.options.body).get('code_verifier'), request.verifier);
  const file = path.join(e.FYSO_DATA, 'ext/biz/oauth.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(await auth.accessToken(), 'access-1');
  assert.deepEqual(Object.keys(auth.status()).sort(), ['connected', 'connectedAt', 'renewable']);
  await auth.begin(addresses(e).callback);
  assert.equal(calls.filter(c => c.url.endsWith('/oauth/register')).length, 1);
});

test('refreshes an expiring token and keeps the rotated refresh token', async () => {
  const e = env(), {transport} = server();
  let clock = Date.now();
  const auth = store({env: e, transport, now: () => clock});
  const request = await auth.begin(addresses(e).callback);
  await auth.finish(request, 'code-1');
  clock += 3600 * 1000;
  assert.equal(await auth.accessToken(), 'access-2');
  const saved = JSON.parse(fs.readFileSync(path.join(e.FYSO_DATA, 'ext/biz/oauth.json'), 'utf8'));
  assert.equal(saved.refreshToken, 'refresh-2');
});

test('a revoked grant fails closed; logout forgets it', async () => {
  const e = env(), {transport} = server({refresh: false});
  let clock = Date.now();
  const auth = store({env: e, transport, now: () => clock});
  await auth.finish(await auth.begin(addresses(e).callback), 'code-1');
  clock += 3600 * 1000;
  await assert.rejects(auth.accessToken(), {message: 'access_denied'});
  auth.logout();
  assert.deepEqual(auth.status(), {connected: false});
  await assert.rejects(auth.accessToken(), {message: 'not_connected'});
});

test('refuses authorization servers on another origin', async () => {
  const e = env();
  const transport = async () => new Response(JSON.stringify({authorization_endpoint: 'https://evil.invalid/a', token_endpoint: `${BIZ}/t`, registration_endpoint: `${BIZ}/r`, code_challenge_methods_supported: ['S256']}));
  await assert.rejects(store({env: e, transport}).begin('http://x/callback'), {message: 'oauth_not_supported'});
});

test('OAuth grants use the provider MCP route; personal tokens keep /api/mcp', () => {
  const {endpoint} = require('../extensions/biz/biz.cjs');
  assert.equal(endpoint('https://biz.example'), 'https://biz.example/api/mcp');
  assert.equal(endpoint('https://biz.example', true), 'https://biz.example/mcp');
});

test('profile sign-in has its own registration and does not replace the agent grant', async (t) => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  const agent = await auth.begin(addresses(e).callback);
  assert.equal(new URL(agent.url).searchParams.get('scope'), 'mcp');
  await auth.finish(agent, 'agent-code');

  const profile = await auth.beginProfile('https://panel.demo.localhost/api/ext/biz/profile/callback');
  assert.equal(new URL(profile.url).searchParams.get('scope'), 'framework_access');
  await assert.rejects(auth.finish(profile, 'profile-code'), /invalid_callback/);
  await assert.rejects(auth.finishProfile(agent, 'agent-code'), /invalid_callback/);
  assert.deepEqual(await auth.finishProfile(profile, 'profile-code'), {accessToken: 'access-2', expiresAt: 3601000});
  assert.equal(await auth.accessToken(), 'access-1');
  assert.equal(calls.filter(c => c.url.endsWith('/oauth/register')).length, 2);
  assert.ok(fs.existsSync(path.join(e.FYSO_DATA, 'ext/biz/profile-client.json')));
});

test('the desktop app\'s loopback sign-in registers its own port-less client and exchanges on the port it used', async (t) => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  const web = await auth.beginProfile('https://panel.demo.localhost/extensions/biz/oauth/callback');
  const app = await auth.beginLoopbackProfile('http://127.0.0.1:53111/callback');
  const register = calls.filter(c => c.url.endsWith('/oauth/register')).map(c => JSON.parse(c.options.body).redirect_uris);
  assert.deepEqual(register, [['https://panel.demo.localhost/extensions/biz/oauth/callback'], ['http://127.0.0.1/callback']]);
  assert.equal(new URL(app.url).searchParams.get('redirect_uri'), 'http://127.0.0.1:53111/callback');
  assert.equal(new URL(app.url).searchParams.get('scope'), 'framework_access');
  await auth.finishProfile(app, 'code');
  assert.equal(new URLSearchParams(calls.at(-1).options.body).get('redirect_uri'), 'http://127.0.0.1:53111/callback');
  // Another port reuses the client; the web callback's client is untouched.
  await auth.beginLoopbackProfile('http://127.0.0.1:60000/callback');
  await auth.beginProfile(web.redirectUri);
  assert.equal(calls.filter(c => c.url.endsWith('/oauth/register')).length, 2);
  for (const bad of ['http://localhost:53111/callback', 'http://127.0.0.1/callback', 'http://127.0.0.1:80/callback', 'https://127.0.0.1:53111/callback',
    'http://127.0.0.1:53111/other', 'http://127.0.0.1:53111/callback?x=1', 'http://127.0.0.1:99999/callback', null]) {
    assert.throws(() => auth.beginLoopbackProfile(bad), {message: 'invalid_redirect'}, String(bad));
  }
});

test('the panel grant the desktop app left is used once, only for this Biz and within a day, renewed when about to expire', async (t) => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  let now = Date.parse('2026-12-01T12:00:00Z');
  const auth = store({env: e, transport, now: () => now});
  const dir = path.join(e.FYSO_DATA, 'ext', 'biz'), file = path.join(dir, 'panel-grant.json');
  fs.mkdirSync(dir, {recursive: true});
  const leave = grant => fs.writeFileSync(file, JSON.stringify({origin: BIZ, clientId: 'app-client', accessToken: 'panel-access',
    refreshToken: 'panel-refresh', expiresAt: now + 3600000, connectedAt: new Date(now).toISOString(), ...grant}));
  assert.equal(await auth.claimPanelGrant(), null, 'none left');
  leave({});
  const grant = await auth.claimPanelGrant();
  assert.deepEqual(grant, {accessToken: 'panel-access', expiresAt: now + 3600000});
  assert.equal(grant.refreshToken, 'panel-refresh');
  assert.equal(grant.clientId, 'app-client');
  assert.equal(fs.existsSync(file), false, 'one use');
  assert.equal(await auth.claimPanelGrant(), null);
  for (const bad of [{origin: 'https://other.invalid'}, {connectedAt: new Date(now - 25 * 3600000).toISOString()}, {clientId: ''}]) {
    leave(bad);
    assert.equal(await auth.claimPanelGrant(), null, JSON.stringify(bad));
    assert.equal(fs.existsSync(file), false);
  }
  leave({expiresAt: now + 1000});
  const renewed = await auth.claimPanelGrant();
  assert.equal(renewed.accessToken, 'access-1');
  const form = new URLSearchParams(calls.at(-1).options.body);
  assert.deepEqual([form.get('grant_type'), form.get('refresh_token'), form.get('client_id')], ['refresh_token', 'panel-refresh', 'app-client']);
});

test('profile OAuth failures report the failing step without saving a grant', async t => {
  const {fakeBiz, harness} = require('./helpers/index.cjs');
  const h = harness(t, {grant: false});
  const callback = 'https://panel.example.test/callback';

  h.biz.queue('oauth.metadata', fakeBiz.networkError(), fakeBiz.http(503));
  await assert.rejects(h.store.beginProfile(callback), {message: 'connection_failed'});
  await assert.rejects(h.store.beginProfile(callback), {message: 'oauth_not_supported'});
  h.biz.queue('oauth.register', fakeBiz.networkError(), fakeBiz.http(403));
  await assert.rejects(h.store.beginProfile(callback), {message: 'connection_failed'});
  await assert.rejects(h.store.beginProfile(callback), {message: 'registration_failed'});

  const pending = await h.store.beginProfile(callback);
  for (const code of [null, 123, 'x'.repeat(2001)]) {
    await assert.rejects(h.store.finishProfile(pending, code), {message: 'invalid_callback'});
  }
  assert.equal(h.biz.count('oauth.token'), 0);
  h.biz.queue('oauth.token', fakeBiz.networkError(), fakeBiz.http(503), fakeBiz.ok({access_token: 'token', token_type: 'Bearer', expires_in: 0}));
  await assert.rejects(h.store.finishProfile(pending, 'code'), {message: 'connection_failed'});
  await assert.rejects(h.store.finishProfile(pending, 'code'), {message: 'remote_unavailable'});
  await assert.rejects(h.store.finishProfile(pending, 'code'), {message: 'invalid_profile_token'});
  assert.deepEqual(h.store.profileStatus(), {connected: false});
});

test('a panel session renews its profile grant: a refusal is final, 429 and 5xx are outages', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  let answer = null;
  const {transport} = server();
  const auth = store({env: e, now: () => 1000, transport: async (url, options = {}) => {
    if (answer && url.endsWith('/oauth/token') && new URLSearchParams(options.body).get('grant_type') === 'refresh_token') {
      return new Response(JSON.stringify(answer.body), {status: answer.status});
    }
    return transport(url, options);
  }});
  const profile = await auth.beginProfile('https://panel.demo.localhost/extensions/biz/oauth/callback');
  const grant = await auth.finishProfile(profile, 'code');
  // Hidden from readers of the token, available to the session that renews it.
  assert.deepEqual([grant.refreshToken, grant.clientId, grant.lifetime], ['refresh-1', 'client-1', 3600000]);
  for (const [status, error] of [[429, 'remote_unavailable'], [503, 'remote_unavailable'], [400, 'access_denied'], [401, 'access_denied']]) {
    answer = {status, body: {error: status === 400 ? 'invalid_grant' : 'x'}};
    await assert.rejects(auth.refreshProfile(grant), {message: error});
  }
  answer = null;
  const renewed = await auth.refreshProfile(grant);
  assert.deepEqual([renewed.accessToken, renewed.refreshToken, renewed.clientId], ['access-2', 'refresh-2', 'client-1']);
});

test('signing out revokes a panel grant at Biz only on its own origin, best effort', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const revoked = [];
  for (const [endpoint, expected] of [[`${BIZ}/oauth/revoke`, true], ['https://elsewhere.invalid/oauth/revoke', false], [undefined, false]]) {
    const {transport} = server();
    const auth = store({env: e, now: () => 1000, transport: async (url, options = {}) => {
      if (url.endsWith('/.well-known/oauth-authorization-server')) {
        const meta = await (await transport(url, options)).json();
        return new Response(JSON.stringify({...meta, ...(endpoint && {revocation_endpoint: endpoint})}));
      }
      if (url.endsWith('/oauth/revoke')) { revoked.push(new URLSearchParams(options.body).get('token')); return new Response(null, {status: 200}); }
      return transport(url, options);
    }});
    assert.equal(await auth.revokeProfile({clientId: 'client-1', refreshToken: 'refresh-x'}), expected);
  }
  assert.deepEqual(revoked, ['refresh-x']);
});

test('managed panel OAuth requests the environment organization', async (t) => {
  const e = {...env(), FYSO_BIZ_ACCESS_ORGANIZATION: 'globex'};
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const {transport} = server();
  const auth = store({env: e, transport});
  const panel = await auth.beginProfile('http://panel.demo.localhost:6100/extensions/biz/oauth/callback');
  const desktop = await auth.beginLoopbackProfile('http://127.0.0.1:6100/callback');
  const agent = await auth.begin(addresses(e).callback);
  for (const request of [panel, desktop]) {
    assert.equal(new URL(request.url).searchParams.get('organization'), 'globex');
  }
  assert.equal(new URL(agent.url).searchParams.has('organization'), false);
});

/** Make reads of one file (by name) fail with EIO until `state.heal()`; every other read passes through. */
function failReading(t, name) {
  const original = fs.readFileSync, state = {failing: true, heal() { state.failing = false; }};
  t.mock.method(fs, 'readFileSync', function (target, ...rest) {
    if (state.failing && typeof target === 'string' && path.basename(target) === name) throw Object.assign(Error('EIO: i/o error, read'), {code: 'EIO'});
    return original.call(this, target, ...rest);
  });
  return state;
}
const registrations = calls => calls.filter(c => c.url.endsWith('/oauth/register')).length;

test('a client file that cannot be read never registers a second client; an absent one registers the first', async t => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  const cases = [['client.json', () => auth.begin(addresses(e).callback)],
    ['profile-client.json', () => auth.beginProfile('https://panel.demo.localhost/extensions/biz/oauth/callback')],
    ['profile-loopback-client.json', () => auth.beginLoopbackProfile('http://127.0.0.1:53111/callback')],
    ['native-client.json', () => auth.nativeClientId()]];
  for (const [name, start] of cases) {
    const target = path.join(e.FYSO_DATA, 'ext', 'biz', name);
    assert.equal(fs.existsSync(target), false, `${name} absent: ENOENT`);
    await start();
    const before = registrations(calls);
    assert.ok(fs.existsSync(target), `${name} registered once`);
    const fault = failReading(t, name);
    await assert.rejects(start(), error => error.message === 'state_unavailable' && error.cause.code === 'EIO', name);
    assert.equal(registrations(calls), before, `${name}: nothing registered on a failed read`);
    fault.heal();
    await start();
    assert.equal(registrations(calls), before, `${name}: the saved client is reused once readable`);
    t.mock.restoreAll();
  }
  assert.equal(registrations(calls), 4);
});

test('a panel grant the app left that cannot be read is an error and the file stays', async t => {
  const e = env(), {transport} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const now = Date.parse('2026-12-01T12:00:00Z');
  const auth = store({env: e, transport, now: () => now});
  const dir = path.join(e.FYSO_DATA, 'ext', 'biz'), file = path.join(dir, 'panel-grant.json');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(file, JSON.stringify({origin: BIZ, clientId: 'app-client', accessToken: 'panel-access', refreshToken: 'panel-refresh',
    expiresAt: now + 3600000, connectedAt: new Date(now).toISOString()}));
  const fault = failReading(t, 'panel-grant.json');
  await assert.rejects(auth.claimPanelGrant(), {message: 'state_unavailable'});
  assert.equal(fs.existsSync(file), true);
  fault.heal();
  assert.equal((await auth.claimPanelGrant()).accessToken, 'panel-access');
  assert.equal(fs.existsSync(file), false);
});

test('saved grants that cannot be read are errors, not "not connected": status, renewal, profile status, ref and shared grant', async t => {
  const e = env(), {transport} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const now = 1_000_000;
  const auth = store({env: e, transport, now: () => now});
  const dir = path.join(e.FYSO_DATA, 'ext', 'biz');
  fs.mkdirSync(dir, {recursive: true});
  const grant = {origin: BIZ, clientId: 'c', accessToken: 'at', refreshToken: 'rt', expiresAt: now + 3600000, connectedAt: 'then'};
  // Absent (ENOENT): disconnected, no error.
  assert.deepEqual(auth.status(), {connected: false});
  assert.deepEqual(auth.profileStatus(), {connected: false});
  assert.equal(auth.profileRef(), null);
  await assert.rejects(auth.accessToken(), {message: 'not_connected'});
  // Malformed content that was read is still "not connected".
  fs.writeFileSync(path.join(dir, 'oauth.json'), '{');
  assert.deepEqual(auth.status(), {connected: false});
  fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify(grant));
  fs.writeFileSync(path.join(dir, 'profile-oauth.json'), JSON.stringify({...grant, ref: 'session-1'}));
  assert.deepEqual(auth.status(), {connected: true, connectedAt: 'then', renewable: true});
  assert.deepEqual(auth.profileStatus(), {connected: true});
  assert.equal(auth.profileRef(), 'session-1');
  for (const [name, reads] of [['oauth.json', [() => auth.status(), () => auth.accessToken()]],
    ['profile-oauth.json', [() => auth.profileStatus(), () => auth.profileRef(), () => auth.profileAccessToken(), () => auth.sharedProfile('session-1')]]]) {
    const fault = failReading(t, name);
    for (const read of reads) {
      await assert.rejects(async () => read(), error => error.message === 'state_unavailable' && error.cause.code === 'EIO', `${name} ${read}`);
    }
    fault.heal();
    t.mock.restoreAll();
  }
  assert.equal(await auth.accessToken(), 'at');
  assert.deepEqual(await auth.sharedProfile('session-1'), {accessToken: 'at', expiresAt: now + 3600000});
});

test('a grant that cannot be read while it needs renewing is not spent: the refresh token is untouched', async t => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const now = 1_000_000;
  const auth = store({env: e, transport, now: () => now});
  const dir = path.join(e.FYSO_DATA, 'ext', 'biz');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'oauth.json');
  fs.writeFileSync(file, JSON.stringify({origin: BIZ, clientId: 'c', accessToken: 'old', refreshToken: 'rt', expiresAt: now + 1000, connectedAt: 'then'}));
  const fault = failReading(t, 'oauth.json');
  await assert.rejects(auth.accessToken(), {message: 'state_unavailable'});
  assert.equal(calls.length, 0, 'nothing sent to Biz');
  fault.heal();
  assert.equal(await auth.accessToken(), 'access-1');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken, 'refresh-1');
});
