const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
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
      if (form.get('grant_type') === 'refresh_token' && !refresh) return Response.json({error: 'invalid_grant'}, {status: 400});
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
  const secret = 's'.repeat(32);
  const leave = grant => fs.writeFileSync(file, JSON.stringify({origin: BIZ, clientId: 'app-client', accessToken: 'panel-access',
    refreshToken: 'panel-refresh', expiresAt: now + 3600000, connectedAt: new Date(now).toISOString(), claimSecret: secret, ...grant}));
  assert.equal(await auth.claimPanelGrant(secret), null, 'none left');
  // Only the holder of the claim secret consumes it: anything else leaves the file.
  leave({});
  for (const presented of [undefined, '', 'x'.repeat(32), secret.slice(1), `${secret}x`, [secret]]) {
    assert.equal(await auth.claimPanelGrant(presented), null, String(presented));
    assert.ok(fs.existsSync(file), 'not consumed');
  }
  for (const claimSecret of [undefined, 'short', 's'.repeat(31)]) {
    leave({claimSecret});
    assert.equal(await auth.claimPanelGrant(claimSecret ?? secret), null, `secret ${claimSecret}`);
    assert.ok(fs.existsSync(file), 'a file without a valid claimSecret is not consumed');
  }
  leave({});
  const grant = await auth.claimPanelGrant(secret);
  assert.deepEqual(grant, {accessToken: 'panel-access', expiresAt: now + 3600000});
  assert.equal(grant.refreshToken, 'panel-refresh');
  assert.equal(grant.clientId, 'app-client');
  assert.equal(fs.existsSync(file), false, 'one use');
  assert.equal(await auth.claimPanelGrant(secret), null);
  for (const bad of [{origin: 'https://other.invalid'}, {connectedAt: new Date(now - 25 * 3600000).toISOString()}, {clientId: ''}]) {
    leave(bad);
    assert.equal(await auth.claimPanelGrant(secret), null, JSON.stringify(bad));
    assert.equal(fs.existsSync(file), false);
  }
  leave({expiresAt: now + 1000});
  const renewed = await auth.claimPanelGrant(secret);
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
  // The outcome of that call is unknown: nothing registers again until the pending file is dealt with by hand.
  const pendingFile = path.join(h.env.FYSO_DATA, 'ext', 'biz', 'profile-client.pending.json');
  await assert.rejects(h.store.beginProfile(callback), {message: 'registration_pending'});
  assert.equal(h.biz.count('oauth.register'), 1);
  fs.rmSync(pendingFile);
  await assert.rejects(h.store.beginProfile(callback), {message: 'registration_failed'});
  assert.equal(fs.existsSync(pendingFile), false, 'a refusal issued nothing');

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

test('a panel session renews its profile grant unless Biz explicitly refuses the credential', async t => {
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
  for (const [status, code, error] of [
    [404, 'not_found', 'remote_unavailable'],
    [408, 'timeout', 'remote_unavailable'],
    [429, 'rate_limited', 'remote_unavailable'],
    [503, 'unavailable', 'remote_unavailable'],
    [400, 'invalid_grant', 'access_denied'],
    [401, 'invalid_client', 'access_denied'],
    [401, 'unexpected', 'remote_unavailable'],
  ]) {
    answer = {status, body: {error: code}};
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
  const claimSecret = 'c'.repeat(43);
  fs.writeFileSync(file, JSON.stringify({origin: BIZ, clientId: 'app-client', accessToken: 'panel-access', refreshToken: 'panel-refresh', claimSecret,
    expiresAt: now + 3600000, connectedAt: new Date(now).toISOString()}));
  const fault = failReading(t, 'panel-grant.json');
  await assert.rejects(auth.claimPanelGrant(), {message: 'state_unavailable'});
  assert.equal(fs.existsSync(file), true);
  fault.heal();
  assert.equal((await auth.claimPanelGrant(claimSecret)).accessToken, 'panel-access');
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

// Registration that survives a restart: a durable pending file (`client.pending.json`) is written before Biz is asked.
const CHILD = path.join(__dirname, 'helpers', 'auth-restart-child.cjs');
/** One run of `store().begin()` in a new Node process over the same FYSO_DATA, against a fake Biz counting registrations in a file. */
function restart(e, behavior = {}) {
  const countFile = path.join(e.FYSO_DATA, 'registrations.log');
  const run = spawnSync(process.execPath, [CHILD], {encoding: 'utf8', env: {...e, PATH: process.env.PATH, RESTART_COUNT_FILE: countFile,
    ...Object.fromEntries(Object.entries(behavior).map(([name, value]) => [`RESTART_${name}`, value]))}});
  const registered = fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length : 0;
  return {...JSON.parse(run.stdout.trim().split('\n').pop() || '{}'), status: run.status, registered, stderr: run.stderr};
}
const bizFolder = e => path.join(e.FYSO_DATA, 'ext', 'biz');
const readFile = (e, name) => JSON.parse(fs.readFileSync(path.join(bizFolder(e), name), 'utf8'));
const exists = (e, name) => fs.existsSync(path.join(bizFolder(e), name));

test('a client Biz issued whose file could not be saved is saved by a restarted process: one registration in all', t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const first = restart(e, {FAIL_CLIENT: '1'});
  assert.deepEqual([first.status, first.error, first.cause, first.registered], [1, 'state_unavailable', 'EIO', 1]);
  assert.equal(exists(e, 'client.json'), false);
  const pending = readFile(e, 'client.pending.json');
  assert.deepEqual([pending.origin, pending.redirectUri, pending.clientId], [BIZ, addresses(e).callback, 'client-1']);
  assert.match(pending.nonce, /^[0-9a-f-]{36}$/);
  assert.equal(typeof pending.startedAt, 'string');
  // The obstruction is gone and the service restarts: the same client is saved, Biz is not asked again.
  const second = restart(e);
  assert.deepEqual([second.status, second.clientId, second.registered], [0, 'client-1', 1]);
  assert.equal(readFile(e, 'client.json').clientId, 'client-1');
  assert.equal(exists(e, 'client.pending.json'), false);
  // And it stays that way.
  assert.deepEqual([restart(e).clientId, restart(e).registered], ['client-1', 1]);
});

test('a registration whose outcome is unknown blocks new ones after a restart: registration_pending, Biz is not called', t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  for (const [behavior, error] of [['network', 'connection_failed'], ['http500', 'registration_failed']]) {
    fs.rmSync(bizFolder(e), {recursive: true, force: true});
    fs.rmSync(path.join(e.FYSO_DATA, 'registrations.log'), {force: true});
    const first = restart(e, {REGISTER: behavior});
    assert.deepEqual([first.status, first.error, first.registered], [1, error, 1], behavior);
    assert.equal(exists(e, 'client.pending.json'), true, `${behavior}: the outcome is unknown, the pending file stays`);
    assert.equal(readFile(e, 'client.pending.json').clientId, undefined);
    const second = restart(e);
    assert.deepEqual([second.status, second.error, second.registered], [1, 'registration_pending', 1], `${behavior}: no second registration`);
    assert.equal(exists(e, 'client.json'), false);
    // Manual recovery: the person checked Biz and removed the file.
    fs.rmSync(path.join(bizFolder(e), 'client.pending.json'));
    const third = restart(e);
    assert.deepEqual([third.status, third.clientId, third.registered], [0, 'client-2', 2], behavior);
    assert.equal(exists(e, 'client.pending.json'), false);
  }
});

/** `count` processes of `restart` at once over the same FYSO_DATA, started at the same instant; resolves with each one's result. */
async function restartTogether(e, count, behavior = {}) {
  const countFile = path.join(e.FYSO_DATA, 'registrations.log');
  const goAt = Date.now() + 1500;   // after every process has loaded
  const children = Array.from({length: count}, () => new Promise(resolve => {
    const child = spawn(process.execPath, [CHILD], {env: {...e, PATH: process.env.PATH, RESTART_COUNT_FILE: countFile, RESTART_GO_AT: String(goAt),
      ...Object.fromEntries(Object.entries(behavior).map(([name, value]) => [`RESTART_${name}`, value]))}});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({...JSON.parse(stdout.trim().split('\n').pop() || '{}'), status, stderr}));
  }));
  const results = await Promise.all(children);
  const registered = fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length : 0;
  return {results, registered};
}

test('processes that start together on one data folder register one client: the others get registration_pending, Biz is called once', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const {results, registered} = await restartTogether(e, 4, {DELAY: '600'});
  assert.equal(registered, 1, 'Biz registered exactly one client');
  const winners = results.filter(result => result.clientId), losers = results.filter(result => !result.clientId);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.equal(winners[0].clientId, 'client-1');
  for (const loser of losers) assert.deepEqual([loser.error, loser.status], ['registration_pending', 1], loser.stderr);
  assert.equal(readFile(e, 'client.json').clientId, 'client-1');
  assert.equal(exists(e, 'client.pending.json'), false);
  assert.equal(exists(e, 'client.pending.lock'), false, 'the lock is released');
  // Afterwards everyone reuses the one client.
  assert.deepEqual([restart(e).clientId, restart(e).registered], ['client-1', 1]);
});

test('a lock folder taken by another process is registration_pending and Biz is not called; removed, registration works', t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  fs.mkdirSync(path.join(bizFolder(e), 'client.pending.lock'), {recursive: true});
  const blocked = restart(e);
  assert.deepEqual([blocked.status, blocked.error, blocked.registered], [1, 'registration_pending', 0]);
  assert.equal(exists(e, 'client.pending.json'), false, 'nothing was reserved');
  assert.equal(exists(e, 'client.pending.lock'), true, 'a lock that is not ours is left alone');
  fs.rmdirSync(path.join(bizFolder(e), 'client.pending.lock'));
  const freed = restart(e);
  assert.deepEqual([freed.status, freed.clientId, freed.registered], [0, 'client-1', 1]);
  assert.equal(exists(e, 'client.pending.lock'), false);
});

test('a lock folder that cannot be created is state_unavailable and Biz is not called; the lock is released before Biz is asked', async t => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  const mkdir = fs.mkdirSync;
  const fault = t.mock.method(fs, 'mkdirSync', function (target, ...rest) {
    if (String(target).endsWith('client.pending.lock')) throw Object.assign(Error('EACCES: permission denied'), {code: 'EACCES'});
    return mkdir.call(this, target, ...rest);
  });
  await assert.rejects(auth.begin(addresses(e).callback), error => error.message === 'state_unavailable' && error.cause.code === 'EACCES');
  assert.equal(registrations(calls), 0);
  fault.mock.restore();
  // Healthy again: while Biz is being asked the lock is already gone and the pending file is in place.
  const seen = [];
  const watching = async (url, options) => {
    if (url.endsWith('/oauth/register')) seen.push([exists(e, 'client.pending.lock'), exists(e, 'client.pending.json')]);
    return transport(url, options);
  };
  assert.equal((await store({env: e, transport: watching, now: () => 1000}).begin(addresses(e).callback)).clientId, 'client-1');
  assert.deepEqual(seen, [[false, true]]);
});

test('a client another process saved between the first read and the lock is reused: no Biz call, no pending file left', async t => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', function (target, ...rest) {
    if (String(target).endsWith('client.pending.lock')) {   // the other process finishes just before this one takes the lock
      fs.writeFileSync(path.join(bizFolder(e), 'client.json'), JSON.stringify({origin: BIZ, redirectUri: addresses(e).callback, clientId: 'client-other'}));
      fs.writeFileSync(path.join(bizFolder(e), 'client.pending.json'), JSON.stringify({origin: BIZ, redirectUri: addresses(e).callback, nonce: 'n', startedAt: 'then'}));
    }
    return mkdir.call(this, target, ...rest);
  });
  assert.equal((await auth.begin(addresses(e).callback)).clientId, 'client-other');
  assert.equal(registrations(calls), 0);
  assert.equal(exists(e, 'client.pending.json'), false);
  assert.equal(exists(e, 'client.pending.lock'), false);
});

test('a refusal by Biz issued nothing: the pending file is removed and the next start registers', t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const refused = restart(e, {REGISTER: 'http403'});
  assert.deepEqual([refused.status, refused.error, refused.registered], [1, 'registration_failed', 1]);
  assert.equal(exists(e, 'client.pending.json'), false);
  const next = restart(e);
  assert.deepEqual([next.status, next.clientId, next.registered], [0, 'client-2', 2]);
});

test('a pending file that cannot be written means Biz is not called: state_unavailable', t => {
  const e = env();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const failed = restart(e, {FAIL_PENDING: '1'});
  assert.deepEqual([failed.status, failed.error, failed.cause, failed.registered], [1, 'state_unavailable', 'EIO', 0]);
  assert.equal(exists(e, 'client.pending.json'), false);
  assert.equal(exists(e, 'client.json'), false);
  const healed = restart(e);
  assert.deepEqual([healed.status, healed.clientId, healed.registered], [0, 'client-1', 1]);
});

test('each client file has its own pending file; a valid client file wins over a leftover one; a record of another environment is replaced', async t => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  const cases = [['client', () => auth.begin(addresses(e).callback)],
    ['profile-client', () => auth.beginProfile('https://panel.demo.localhost/extensions/biz/oauth/callback')],
    ['profile-loopback-client', () => auth.beginLoopbackProfile('http://127.0.0.1:53111/callback')],
    ['native-client', () => auth.nativeClientId()]];
  const dir = bizFolder(e);
  fs.mkdirSync(dir, {recursive: true});
  const redirects = {client: addresses(e).callback, 'profile-client': 'https://panel.demo.localhost/extensions/biz/oauth/callback',
    'profile-loopback-client': 'http://127.0.0.1/callback', 'native-client': 'http://127.0.0.1/callback'};
  for (const [name, start] of cases) {
    // A matching pending record without a client_id blocks only its own client.
    fs.writeFileSync(path.join(dir, `${name}.pending.json`), JSON.stringify({origin: BIZ, redirectUri: redirects[name], nonce: 'n', startedAt: 'then'}));
    await assert.rejects(start(), {message: 'registration_pending'}, name);
  }
  assert.equal(registrations(calls), 0);
  for (const [name, start] of cases) {
    // One for another environment (here, another origin) is replaced; Biz registers the first client.
    fs.writeFileSync(path.join(dir, `${name}.pending.json`), JSON.stringify({origin: 'https://other.example.invalid', redirectUri: redirects[name], nonce: 'n', startedAt: 'then'}));
    const started = await start();
    assert.equal(started.clientId ?? started, 'client-1', name);
    assert.equal(fs.existsSync(path.join(dir, `${name}.json`)), true);
    assert.equal(fs.existsSync(path.join(dir, `${name}.pending.json`)), false, `${name}: removed once saved`);
  }
  assert.equal(registrations(calls), 4);
  // A valid client file wins; the leftover pending file is removed.
  fs.writeFileSync(path.join(dir, 'client.pending.json'), JSON.stringify({origin: BIZ, redirectUri: redirects.client, nonce: 'n', startedAt: 'then'}));
  assert.equal((await auth.begin(addresses(e).callback)).clientId, 'client-1');
  assert.equal(fs.existsSync(path.join(dir, 'client.pending.json')), false);
  assert.equal(registrations(calls), 4);
  // A pending file that cannot be understood is not proof that nothing was issued.
  fs.rmSync(path.join(dir, 'client.json'));
  fs.writeFileSync(path.join(dir, 'client.pending.json'), '{');
  await assert.rejects(auth.begin(addresses(e).callback), {message: 'registration_pending'});
  assert.equal(registrations(calls), 4);
});

test('a pending file that cannot be read is state_unavailable and Biz is not called', async t => {
  const e = env(), {transport, calls} = server();
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const auth = store({env: e, transport, now: () => 1000});
  failReading(t, 'client.pending.json');
  await assert.rejects(auth.begin(addresses(e).callback), error => error.message === 'state_unavailable' && error.cause.code === 'EIO');
  assert.equal(registrations(calls), 0);
});

test('private files are written durably: the file is fsynced before the rename, the folder after it, and a folder that cannot be synced is tolerated', t => {
  const {writePrivate} = require('../extensions/biz/atomic-write.cjs');
  const e = env(), dir = path.join(e.FYSO_DATA, 'ext', 'biz'), file = path.join(dir, 'x.json');
  t.after(() => fs.rmSync(e.FYSO_DATA, {recursive: true, force: true}));
  const events = [];
  const open = fs.openSync, fsync = fs.fsyncSync, rename = fs.renameSync;
  const fds = new Map();
  t.mock.method(fs, 'openSync', function (target, ...rest) { const fd = open.call(this, target, ...rest); fds.set(fd, path.resolve(String(target))); return fd; });
  t.mock.method(fs, 'fsyncSync', function (fd) { events.push(`fsync ${path.basename(fds.get(fd) || '?')}`); return fsync.call(this, fd); });
  t.mock.method(fs, 'renameSync', function (from, to) { events.push('rename'); return rename.call(this, from, to); });
  writePrivate(file, {a: 1});
  assert.equal(events.length, 3);
  assert.match(events[0], /^fsync x\.json\..*\.tmp$/);
  assert.deepEqual(events.slice(1), ['rename', 'fsync biz']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {a: 1});
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Platforms that cannot open or sync a folder (Windows) still write.
  for (const code of ['EISDIR', 'EPERM', 'EINVAL', 'EBADF']) {
    t.mock.method(fs, 'fsyncSync', function (fd) { if (fds.get(fd) === dir) throw Object.assign(Error(code), {code}); return fsync.call(this, fd); });
    writePrivate(file, {code});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {code});
    t.mock.restoreAll();
    t.mock.method(fs, 'openSync', function (target, ...rest) { const fd = open.call(this, target, ...rest); fds.set(fd, path.resolve(String(target))); return fd; });
  }
  // Any other failure of the folder sync is a failed write.
  t.mock.method(fs, 'fsyncSync', function (fd) { if (fds.get(fd) === dir) throw Object.assign(Error('EIO'), {code: 'EIO'}); return fsync.call(this, fd); });
  assert.throws(() => writePrivate(file, {b: 2}), {code: 'EIO'});
});
