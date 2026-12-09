const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {nativeSessions} = require('../extensions/biz/native-sign-in.cjs');
const {profileStore} = require('../extensions/biz/profile-store.cjs');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {projectAccess} = require('../extensions/biz/project-access.cjs');

const VERIFIER = 'v'.repeat(43);
const REDIRECT = 'http://127.0.0.1:53682/callback';
const PEOPLE = {
  'code-ana': {sub: 'ana@acme.test', organization: 'acme', scope: 'framework_access', nombre: 'Ana Pérez'},
  'code-bob': {sub: 'bob@other.test', organization: 'other', scope: 'framework_access', nombre: 'Bob'},
};

/** A local fyso.biz: OAuth metadata, dynamic registration, token, userinfo, access report and revocation. */
function fakeBiz({accessTtl = 3600} = {}) {
  const biz = {registrations: [], exchanges: [], refreshes: [], revoked: [], tokens: new Map(), refreshTokens: new Map(), codes: new Set(Object.keys(PEOPLE)), n: 0, refuseRefresh: false};
  const mint = person => {
    const access = `biz-at-${++biz.n}`, refresh = `biz-rt-${biz.n}`;
    biz.tokens.set(access, person); biz.refreshTokens.set(refresh, person);
    return {access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: accessTtl};
  };
  biz.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const key = `${options.method || 'GET'} ${url.pathname}`;
    const body = typeof options.body === 'string' && options.headers?.['Content-Type']?.includes('json') ? JSON.parse(options.body) : new URLSearchParams(options.body || '');
    switch (key) {
    case 'GET /.well-known/oauth-authorization-server':
      return Response.json({authorization_endpoint: `${url.origin}/oauth/authorize`, token_endpoint: `${url.origin}/oauth/token`,
        registration_endpoint: `${url.origin}/oauth/register`, revocation_endpoint: `${url.origin}/oauth/revoke`, code_challenge_methods_supported: ['S256']});
    case 'POST /oauth/register':
      biz.registrations.push(body);
      return Response.json({client_id: `native-client-${biz.registrations.length}`});
    case 'POST /oauth/token': {
      if (body.get('grant_type') === 'authorization_code') {
        biz.exchanges.push(Object.fromEntries(body));
        const code = body.get('code');
        if (!biz.codes.delete(code) || !body.get('client_id') || body.get('code_verifier') !== VERIFIER) return Response.json({error: 'invalid_grant'}, {status: 400});
        return Response.json(mint(PEOPLE[code]));
      }
      biz.refreshes.push(Object.fromEntries(body));
      const person = biz.refreshTokens.get(body.get('refresh_token'));
      if (!person || biz.refuseRefresh) return Response.json({error: 'invalid_grant'}, {status: 400});
      biz.refreshTokens.delete(body.get('refresh_token'));
      return Response.json(mint(person));
    }
    case 'POST /oauth/revoke':
      biz.revoked.push(body.get('token'));
      return new Response(null, {status: 200});
    case 'GET /oauth/userinfo': {
      const person = biz.tokens.get(String(options.headers.Authorization).slice(7));
      return person ? Response.json(person) : Response.json({error: 'invalid_token'}, {status: 401});
    }
    case 'GET /oauth/framework-access': {
      const person = biz.tokens.get(String(options.headers.Authorization).slice(7));
      return person ? Response.json({capabilities: ['app:panel', 'action:bots:list'], who: person.sub}) : Response.json({error: 'invalid_token'}, {status: 401});
    }
    default: throw Error(`unexpected ${key}`);
    }
  };
  return biz;
}

function environment(t, extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'native-'));
  t.after(() => fs.rmSync(data, {recursive: true, force: true}));
  return {FYSO_DATA: data, FYSO_BIZ_URL: 'https://biz.example', FYSO_BIZ_ACCESS_ORGANIZATION: 'acme', FYSO_WEB_DOMAIN: 'project.test', ...extra};
}

function fixture(t, {env = environment(t), biz = fakeBiz(), clock = {at: 1_000_000}, transport = biz.fetch} = {}) {
  const native = nativeSessions({env, transport, now: () => clock.at});
  return {env, biz, clock, native};
}

async function call(native, method, url, {body, headers = {}} = {}) {
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Object.assign(Readable.from(raw ? [raw] : []), {method, url, headers: {...(raw ? {'content-type': 'application/json'} : {}), ...headers}});
  const result = {status: 0, headers: {}, body: undefined};
  const res = {writeHead(status, h) { result.status = status; result.headers = h; return this; }, end(data) { result.text = data; result.body = data ? JSON.parse(data) : undefined; }};
  assert.equal(await native.handle(req, res), true);
  return result;
}
const signIn = (native, code = 'code-ana') => call(native, 'POST', '/native/token', {body: {code, code_verifier: VERIFIER, redirect_uri: REDIRECT}});
const ticks = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const isRefreshGrant = (input, options = {}) => new URL(input).pathname === '/oauth/token' && String(options.body).includes('grant_type=refresh_token');
/** A transport that holds Biz refresh grants until `release()`; `reached` resolves when the first one arrives. */
function gatedBiz(biz) {
  const gate = {};
  const open = new Promise(resolve => { gate.release = resolve; });
  let notify;
  gate.reached = new Promise(resolve => { notify = resolve; });
  gate.transport = async (input, options) => {
    if (isRefreshGrant(input, options)) { notify(); await open; }
    return biz.fetch(input, options);
  };
  return gate;
}
const bearer = token => ({authorization: `Bearer ${token}`});
const check = (native, token) => call(native, 'GET', '/native/check', {headers: token ? bearer(token) : {}});

test('registers one public native client, persists it privately and reuses it', async t => {
  const {native, biz, env} = fixture(t);
  const first = await call(native, 'GET', '/native/discovery');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {version: 1, issuer: 'https://biz.example', authorization_endpoint: 'https://biz.example/oauth/authorize',
    client_id: 'native-client-1', scope: 'framework_access', organization: 'acme',
    token_path: '/extensions/biz/native/token', logout_path: '/extensions/biz/native/logout'});
  assert.equal(biz.registrations.length, 1);
  assert.equal(biz.registrations[0].token_endpoint_auth_method, 'none');
  assert.deepEqual(biz.registrations[0].redirect_uris, ['http://127.0.0.1/callback']);
  assert.deepEqual(biz.registrations[0].grant_types, ['authorization_code', 'refresh_token']);
  const file = path.join(env.FYSO_DATA, 'ext', 'biz', 'native-client.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A restart (a new object over the same data) and concurrent first calls register nothing more.
  const restarted = nativeSessions({env, transport: biz.fetch});
  assert.equal((await call(restarted, 'GET', '/native/discovery')).body.client_id, 'native-client-1');
  assert.equal(biz.registrations.length, 1);
  const racing = fixture(t);
  const both = await Promise.all([call(racing.native, 'GET', '/native/discovery'), call(racing.native, 'GET', '/native/discovery')]);
  assert.equal(both[0].body.client_id, both[1].body.client_id);
  assert.equal(racing.biz.registrations.length, 1);
});

test('exchanges a code for opaque tokens and stores only hashes and sealed Biz tokens', async t => {
  const {native, biz, env} = fixture(t);
  const result = await signIn(native);
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  const {access_token: access, refresh_token: refresh, token_type: type, expires_in: ttl} = result.body;
  assert.equal(type, 'Bearer');
  assert.equal(ttl, 3600);
  for (const token of [access, refresh]) assert.match(token, /^[A-Za-z0-9_-]{43,}$/);
  assert.notEqual(access, refresh);
  assert.deepEqual(biz.exchanges[0], {grant_type: 'authorization_code', code: 'code-ana', redirect_uri: REDIRECT, client_id: 'native-client-1', code_verifier: VERIFIER});
  // Nothing on disk spells a token: the opaque pair, or the Biz one.
  const dir = path.join(env.FYSO_DATA, 'ext', 'biz', 'native');
  const disk = fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
  for (const secret of [access, refresh, 'biz-at-1', 'biz-rt-1', 'ana@acme.test']) assert.equal(disk.includes(secret), false, secret);
  for (const name of fs.readdirSync(dir)) if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
  const ok = await check(native, access);
  assert.equal(ok.status, 204);
  assert.deepEqual(ok.headers, {'Cache-Control': 'no-store', 'Remote-User': 'ana@acme.test', 'Remote-Name': Buffer.from('Ana Pérez', 'utf8').toString('latin1'),
    'Remote-Email': 'ana@acme.test', 'Remote-Groups': 'acme'});
  // A restart keeps the session: the store is the truth.
  assert.equal((await check(nativeSessions({env, transport: biz.fetch, now: () => 1_000_000}), access)).status, 204);
});

test('refuses a person of another organization and ends that grant at Biz', async t => {
  const {native, biz} = fixture(t);
  const result = await signIn(native, 'code-bob');
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, {error: 'access_denied'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(biz.revoked, ['biz-rt-1']);
});

test('refuses bad exchange requests and replayed or unknown codes', async t => {
  const {native} = fixture(t);
  const bad = body => call(native, 'POST', '/native/token', {body});
  assert.equal((await bad({code: 'code-ana', code_verifier: VERIFIER, redirect_uri: 'http://127.0.0.1/callback'})).status, 400);
  assert.equal((await bad({code: 'code-ana', code_verifier: VERIFIER, redirect_uri: 'http://evil.test:53682/callback'})).status, 400);
  assert.equal((await bad({code: 'code-ana', code_verifier: VERIFIER, redirect_uri: 'http://127.0.0.1:53682/other'})).status, 400);
  assert.equal((await bad({code: 'code-ana', code_verifier: 'short', redirect_uri: REDIRECT})).status, 400);
  assert.equal((await bad({code_verifier: VERIFIER, redirect_uri: REDIRECT})).status, 400);
  assert.equal((await call(native, 'POST', '/native/token', {body: 'not json'})).status, 400);
  assert.equal((await call(native, 'POST', '/native/token', {body: {code: 'x'.repeat(5000)}})).status, 413);
  assert.equal((await call(native, 'POST', '/native/token', {body: '{}', headers: {'content-type': 'text/plain'}})).status, 415);
  assert.equal((await bad({code: 'unknown', code_verifier: VERIFIER, redirect_uri: REDIRECT})).body.error, 'invalid_grant');
  assert.equal((await signIn(native)).status, 200);
  assert.equal((await signIn(native)).status, 400); // the code is single-use at Biz
});

test('checks unknown, malformed, expired and revoked tokens as 401', async t => {
  const {native, clock} = fixture(t);
  const {access_token: access} = (await signIn(native)).body;
  assert.equal((await check(native)).status, 401);
  assert.equal((await check(native, 'a'.repeat(43))).status, 401);
  assert.equal((await check(native, 'short')).status, 401);
  assert.equal((await call(native, 'GET', '/native/check', {headers: {authorization: `Basic ${access}`}})).status, 401);
  assert.equal((await check(native, access)).status, 204);
  clock.at += 3600 * 1000 + 1;
  assert.equal((await check(native, access)).status, 401);
  // Revocation: a second sign-in, then logout.
  const second = fixture(t, {env: environment(t)});
  const {access_token: other} = (await signIn(second.native)).body;
  assert.equal((await check(second.native, other)).status, 204);
  assert.equal((await call(second.native, 'POST', '/native/logout', {headers: bearer(other)})).status, 204);
  assert.equal((await check(second.native, other)).status, 401);
});

test('refresh issues a new pair, spends the old tokens and keeps the person', async t => {
  const {native, clock, biz} = fixture(t);
  const first = (await signIn(native)).body;
  const refreshed = await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: first.refresh_token}});
  assert.equal(refreshed.status, 200);
  const next = refreshed.body;
  assert.notEqual(next.access_token, first.access_token);
  assert.notEqual(next.refresh_token, first.refresh_token);
  assert.equal((await check(native, next.access_token)).status, 204);
  assert.equal((await check(native, first.access_token)).status, 401);
  // The old refresh token is single-use.
  assert.equal((await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: first.refresh_token}})).status, 400);
  // An access token that expired is renewed through the refresh token.
  clock.at += 2 * 3600 * 1000;
  assert.equal((await check(native, next.access_token)).status, 401);
  const again = await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: next.refresh_token}});
  assert.equal(again.status, 200);
  assert.equal((await check(native, again.body.access_token)).headers['Remote-User'], 'ana@acme.test');
  assert.ok(biz.refreshes.length >= 1, 'the Biz token was renewed too');
  // The refresh needs a well-formed token, and Biz refusing the grant ends the session.
  assert.equal((await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: 'nope'}})).status, 400);
  clock.at += 2 * 3600 * 1000;
  biz.refuseRefresh = true;
  assert.equal((await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: again.body.refresh_token}})).status, 400);
  assert.equal((await check(native, again.body.access_token)).status, 401);
});

test('logout revokes the token and the Biz grant, and needs a valid bearer', async t => {
  const {native, biz} = fixture(t);
  const {access_token: access, refresh_token: refresh} = (await signIn(native)).body;
  assert.equal((await call(native, 'POST', '/native/logout')).status, 401);
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer('b'.repeat(43))})).status, 401);
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 204);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(biz.revoked, ['biz-rt-1']);
  assert.equal((await check(native, access)).status, 401);
  assert.equal((await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: refresh}})).status, 400);
});

/** Make deleting the session files fail (and, with `rename`, replacing them too) until the returned function is called. */
function breakStore(t, {rename = false} = {}) {
  const {rmSync, renameSync} = fs;
  const mocks = [t.mock.method(fs, 'rmSync', (target, ...rest) => {
    if (String(target).endsWith('.json')) throw Object.assign(Error('EPERM'), {code: 'EPERM'});
    return rmSync.call(fs, target, ...rest);
  })];
  if (rename) mocks.push(t.mock.method(fs, 'renameSync', () => { throw Object.assign(Error('EIO'), {code: 'EIO'}); }));
  return () => mocks.forEach(m => m.mock.restore());
}

test('logout stays revoked after a restart when deleting the session file fails', async t => {
  const {native, biz, env} = fixture(t);
  const {access_token: access} = (await signIn(native)).body;
  const heal = breakStore(t);
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 204);
  heal();
  await ticks();
  assert.deepEqual(biz.revoked, ['biz-rt-1']);
  assert.equal((await check(native, access)).status, 401);
  assert.equal((await check(nativeSessions({env, transport: biz.fetch, now: () => 1_000_000}), access)).status, 401);
});

test('logout fails when the session cannot be made unopenable, and a retry finishes it', async t => {
  const {native, biz, env} = fixture(t);
  const {access_token: access, refresh_token: refresh} = (await signIn(native)).body;
  const heal = breakStore(t, {rename: true});
  const failed = await call(native, 'POST', '/native/logout', {headers: bearer(access)});
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, {error: 'server_error'});
  await ticks();
  assert.deepEqual(biz.revoked, []);                                   // the Biz grant is kept for the retry
  assert.equal((await check(native, access)).status, 401);             // already refused in memory
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 500);   // still broken
  heal();
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 204);
  await ticks();
  assert.deepEqual(biz.revoked, ['biz-rt-1']);
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 401);   // nothing left to retry
  assert.equal((await check(native, access)).status, 401);
  const restarted = nativeSessions({env, transport: biz.fetch, now: () => 1_000_000});
  assert.equal((await check(restarted, access)).status, 401);
  assert.equal((await call(restarted, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: refresh}})).status, 400);
});

test('a tombstoned session file is refused after a restart', async t => {
  const {native, biz, env} = fixture(t);
  const {access_token: access} = (await signIn(native)).body;
  const heal = breakStore(t);                // deleting fails, the tombstone replaces the file
  await call(native, 'POST', '/native/logout', {headers: bearer(access)});
  heal();
  const dir = path.join(env.FYSO_DATA, 'ext', 'biz', 'native');
  const [file] = fs.readdirSync(dir).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')), {version: 1, endsAt: 0});
  assert.equal((await check(nativeSessions({env, transport: biz.fetch, now: () => 1_000_000}), access)).status, 401);
});

test('a token of another environment is unknown here', async t => {
  const a = fixture(t), b = fixture(t);
  const {access_token: access, refresh_token: refresh} = (await signIn(a.native)).body;
  assert.equal((await check(a.native, access)).status, 204);
  assert.equal((await check(b.native, access)).status, 401);
  assert.equal((await call(b.native, 'POST', '/native/logout', {headers: bearer(access)})).status, 401);
  assert.equal((await call(b.native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: refresh}})).status, 400);
  assert.equal((await check(a.native, access)).status, 204);
});

test('is inert without managed access and leaves other routes alone', async t => {
  const env = environment(t, {FYSO_BIZ_ACCESS_ORGANIZATION: ''});
  const {native} = fixture(t, {env});
  assert.equal((await call(native, 'GET', '/native/discovery')).status, 404);
  assert.equal((await check(native, 'a'.repeat(43))).status, 404);
  const req = {method: 'GET', url: '/profile/access', headers: {}};
  assert.equal(await native.handle(req, {}), false);
});

test('rate limits the public routes', async t => {
  const {native} = fixture(t);
  let limited = 0;
  for (let i = 0; i < 40; i++) if ((await call(native, 'POST', '/native/token', {body: {}})).status === 429) limited++;
  assert.equal(limited, 10);
});

test('the project access check authorizes a bearer with the person own Biz token', async t => {
  const {native, env, biz} = fixture(t);
  const {access_token: access} = (await signIn(native)).body;
  const access_ = projectAccess({env, transport: biz.fetch});
  const profiles = {current: async () => null, forUser: async () => null, revoke() {}};
  const policy = projectPolicy({env, profiles, native, access: access_, root: env.FYSO_DATA});
  const run = headers => new Promise(resolve => {
    const res = {writeHead(status, h) { this.status = status; this.headers = h; return this; }, end() { resolve(this); }};
    policy({headers: {'remote-user': 'ana@acme.test', 'x-fyso-policy-host': 'panel.project.test', 'x-forwarded-method': 'GET',
      'x-fyso-policy-path': '/api/omb/bots', ...headers}}, res);
  });
  assert.equal((await run({authorization: `Bearer ${access}`})).status, 204);
  assert.ok(biz.tokens.has('biz-at-1'));
  // Not allowed what the person's report does not grant, as with a cookie session.
  assert.equal((await run({authorization: `Bearer ${access}`, 'x-fyso-policy-path': '/api/composio/setup', 'x-forwarded-method': 'POST'})).status, 403);
  // The bearer must be the person the gateway identified, and still valid.
  assert.equal((await run({authorization: `Bearer ${access}`, 'remote-user': 'someone@acme.test'})).status, 401);
  assert.equal((await run({authorization: `Bearer ${'c'.repeat(43)}`})).status, 401);
  // Without a bearer the cookie path decides: no panel session, no entry.
  assert.equal((await run({})).status, 403);
  // The person's report: capabilities come from Biz for the token the native session holds.
  const reports = [];
  const spy = projectAccess({env, transport: async (url, options) => { reports.push(options.headers.Authorization); return biz.fetch(url, options); }});
  const spied = projectPolicy({env, profiles, native, access: spy, root: env.FYSO_DATA});
  await new Promise(resolve => spied({headers: {'remote-user': 'ana@acme.test', authorization: `Bearer ${access}`, 'x-fyso-policy-host': 'panel.project.test',
    'x-forwarded-method': 'GET', 'x-fyso-policy-path': '/api/omb/bots'}}, {writeHead() { return this; }, end: resolve}));
  assert.deepEqual([...new Set(reports)], ['Bearer biz-at-1']);
});

test('logout while Biz renews the grant ends the session and revokes the rotated grant', async t => {
  const biz = fakeBiz({accessTtl: 30}), gate = gatedBiz(biz);
  const {native, env} = fixture(t, {biz, transport: gate.transport});
  const {access_token: access} = (await signIn(native)).body;
  const dir = path.join(env.FYSO_DATA, 'ext', 'biz', 'native');
  assert.equal(fs.readdirSync(dir).length, 1);
  // The Biz token is about to expire, so this request renews it; Biz holds the answer.
  const renewal = native.current({headers: bearer(access)});
  await gate.reached;
  const loggedOut = call(native, 'POST', '/native/logout', {headers: bearer(access)});
  await ticks();
  gate.release();
  assert.equal(await renewal, null);
  assert.equal((await loggedOut).status, 204);
  await ticks();
  assert.equal(await native.current({headers: bearer(access)}), null);
  assert.equal((await check(native, access)).status, 401);
  assert.deepEqual(fs.readdirSync(dir), []);
  // Biz rotated biz-rt-1 into biz-rt-2: that is the grant still alive, and the only one revoked.
  assert.deepEqual(biz.revoked, ['biz-rt-2']);
});

test('logout while Biz renews for a refresh grant issues nothing', async t => {
  const biz = fakeBiz(), gate = gatedBiz(biz);
  const {native, env, clock} = fixture(t, {biz, transport: gate.transport});
  const {access_token: access, refresh_token: refresh} = (await signIn(native)).body;
  const dir = path.join(env.FYSO_DATA, 'ext', 'biz', 'native');
  clock.at += 3_560_000;   // the Biz token has 40 seconds left; the bearer is still valid
  const spent = call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: refresh}});
  await gate.reached;
  const loggedOut = call(native, 'POST', '/native/logout', {headers: bearer(access)});
  await ticks();
  gate.release();
  const result = await spent;
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, {error: 'invalid_grant'});
  assert.equal((await loggedOut).status, 204);
  await ticks();
  assert.equal((await check(native, access)).status, 401);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(biz.revoked, ['biz-rt-2']);
});

test('a refresh token is spent by one request: a concurrent one with the same token is refused', async t => {
  const biz = fakeBiz(), gate = gatedBiz(biz);
  const {native, clock} = fixture(t, {biz, transport: gate.transport});
  const {refresh_token: refresh} = (await signIn(native)).body;
  clock.at += 3_560_000;   // the Biz token needs a renewal, which holds the first request
  const spend = () => call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: refresh}});
  const both = [spend(), spend()];
  await gate.reached;
  await ticks();
  gate.release();
  const results = await Promise.all(both);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
  assert.deepEqual(results.find(result => result.status === 400).body, {error: 'invalid_grant'});
  const won = results.find(result => result.status === 200).body;
  assert.deepEqual((await spend()).body, won);   // the record outlives the response: a retry returns the same pair
  assert.equal((await check(native, won.access_token)).status, 204);   // the helper holds it: the record goes
  assert.equal((await spend()).status, 400);   // and afterwards it is spent for good
});

test('a refresh that fails on Biz leaves the token usable for a retry', async t => {
  const biz = fakeBiz();
  let down = true;
  const transport = async (input, options) => {
    if (down && isRefreshGrant(input, options)) throw Error('offline');
    return biz.fetch(input, options);
  };
  const {native, clock} = fixture(t, {biz, transport});
  const {refresh_token: refresh} = (await signIn(native)).body;
  clock.at += 3_560_000;
  const spend = () => call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: refresh}});
  assert.equal((await spend()).status, 502);
  down = false;
  assert.equal((await spend()).status, 200);
});

test('logout refuses an access token past its lifetime', async t => {
  const {native, clock} = fixture(t);
  const {access_token: access} = (await signIn(native)).body;
  clock.at += 3600 * 1000 + 1;
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 401);
});

const storeDir = env => path.join(env.FYSO_DATA, 'ext', 'biz', 'native');
const fileOf = token => `${createHash('sha256').update(token).digest('hex')}.json`;
const restart = (env, biz, at = 1_000_000) => nativeSessions({env, transport: biz.fetch, now: () => at});
const refreshWith = (native, token) => call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: token}});
const eio = () => Object.assign(Error('EIO'), {code: 'EIO'});
/** Make every write into the native store fail (the rename that publishes a session file) until the returned function is called. */
function breakWrites(t, env) {
  const {renameSync} = fs;
  const m = t.mock.method(fs, 'renameSync', (from, to, ...rest) => {
    if (String(to).startsWith(storeDir(env) + path.sep)) throw eio();
    return renameSync.call(fs, from, to, ...rest);
  });
  return () => m.mock.restore();
}
/** Make deleting and replacing one session file fail (the old session of a rotation), leaving other writes alone. */
function breakFile(t, env, name) {
  const {rmSync, renameSync} = fs;
  const mocks = [
    t.mock.method(fs, 'rmSync', (target, ...rest) => {
      if (String(target).endsWith(name)) throw eio();
      return rmSync.call(fs, target, ...rest);
    }),
    t.mock.method(fs, 'renameSync', (from, to, ...rest) => {
      if (String(to).endsWith(name)) throw eio();
      return renameSync.call(fs, from, to, ...rest);
    }),
  ];
  return () => mocks.forEach(m => m.mock.restore());
}

const sha = value => createHash('sha256').update(value).digest('hex');
const rotationOf = (env, refreshToken) => profileStore({dir: storeDir(env)}).readRotation(sha(refreshToken));
const rotationFileOf = refreshToken => `${sha(sha(refreshToken))}.rotation.json`;

test('refresh answers 500 when the old session cannot be made unopenable: the old bearer is refused and a retry after a restart finishes it', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakFile(t, env, fileOf(first.access_token));
  const failed = await refreshWith(native, first.refresh_token);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, {error: 'server_error'});
  heal();
  // Old session, new session and the rotation record are all left; the new session is not undone.
  const pair = rotationOf(env, first.refresh_token).pair;
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(first.access_token), fileOf(pair.access_token), rotationFileOf(first.refresh_token)].sort());
  assert.equal((await check(native, first.access_token)).status, 401);   // the old bearer is refused once the rotation is pending
  const restarted = restart(env, biz);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  const retry = await refreshWith(restarted, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.equal((await check(restarted, retry.body.access_token)).status, 204);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(pair.access_token)]);
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);   // done: the old refresh token is spent
});

test('refresh retries in the same process after the old session could not be discarded, with the same pair', async t => {
  const {native, env} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakFile(t, env, fileOf(first.access_token));
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);
  heal();
  const pair = rotationOf(env, first.refresh_token).pair;
  const retry = await refreshWith(native, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.equal((await check(native, first.access_token)).status, 401);
  assert.equal((await check(native, pair.access_token)).status, 204);
  assert.equal((await refreshWith(native, first.refresh_token)).status, 400);
});

test('refresh whose old file was deleted but the folder fsync (and the tombstone) failed keeps the session: the retry after a restart returns the same pair', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const {fsyncSync} = fs;
  let folders = 0;
  // Folder fsyncs 1 and 2 are the rotation record and the new session; from the 3rd on (the old session's discard and its tombstone) they fail.
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && ++folders >= 3) throw eio();
    return fsyncSync.call(fs, fd);
  });
  const failed = await refreshWith(native, first.refresh_token);
  mock.mock.restore();
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, {error: 'server_error'});
  assert.equal(folders, 4);
  const pair = rotationOf(env, first.refresh_token).pair;
  assert.equal(fs.existsSync(path.join(storeDir(env), fileOf(pair.access_token))), true);   // the new session was not undone
  assert.equal((await check(native, first.access_token)).status, 401);
  const restarted = restart(env, biz);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  // At startup the old file goes (the new one is there); the record stays: it holds the pair nobody received.
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(pair.access_token), rotationFileOf(first.refresh_token)].sort());
  const retry = await refreshWith(restarted, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(pair.access_token), rotationFileOf(first.refresh_token)].sort());   // the exchange does not remove the record
  // Using the new access token removes it; a failure there is swallowed and the next use retries.
  const heal = breakFile(t, env, '.rotation.json');
  assert.equal((await check(restarted, retry.body.access_token)).status, 204);
  heal();
  assert.equal(fs.readdirSync(storeDir(env)).some(name => name.endsWith('.rotation.json')), true);
  assert.equal((await check(restarted, retry.body.access_token)).status, 204);
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(pair.access_token)]);
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  // The new pair keeps working as a session: its own refresh succeeds.
  assert.equal((await refreshWith(restarted, retry.body.refresh_token)).status, 200);
});

test('refresh whose new session cannot be written leaves the record: the old bearer is refused and the retry recreates the same session', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const {renameSync} = fs;
  const mock = t.mock.method(fs, 'renameSync', (from, to, ...rest) => {
    if (String(to).startsWith(storeDir(env) + path.sep) && !String(to).endsWith('.rotation.json')) throw eio();   // sessions only
    return renameSync.call(fs, from, to, ...rest);
  });
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);
  mock.mock.restore();
  const pair = rotationOf(env, first.refresh_token).pair;
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(first.access_token), rotationFileOf(first.refresh_token)].sort());
  assert.equal((await check(native, first.access_token)).status, 401);
  const restarted = restart(env, biz);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(first.access_token), rotationFileOf(first.refresh_token)].sort());   // no new session: the old one stays
  const retry = await refreshWith(restarted, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.equal((await check(restarted, pair.access_token)).headers['Remote-User'], 'ana@acme.test');
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(pair.access_token)]);
});

test('a rotation record never holds a token in the clear, and sweep drops it once expired', async t => {
  const {native, env, clock, biz} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakFile(t, env, fileOf(first.access_token));
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);
  heal();
  const pair = rotationOf(env, first.refresh_token).pair;
  const raw = fs.readFileSync(path.join(storeDir(env), rotationFileOf(first.refresh_token)), 'utf8');
  for (const secret of [first.refresh_token, first.access_token, pair.access_token, pair.refresh_token]) assert.equal(raw.includes(secret), false);
  assert.equal(profileStore({dir: storeDir(env)}).readRotation('0'.repeat(64)), null);   // another refresh token opens nothing
  clock.at += 31 * 24 * 3600 * 1000;
  biz.codes.add('code-ana');
  assert.equal((await signIn(native)).status, 200);   // a sign-in sweeps the store
  assert.equal(fs.readdirSync(storeDir(env)).some(name => name.endsWith('.rotation.json')), false);
});

test('refresh that succeeded stays done after a restart: the old pair is gone', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const next = (await refreshWith(native, first.refresh_token)).body;
  assert.equal((await check(native, next.access_token)).status, 204);   // the helper uses the new pair: the record goes
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(next.access_token)]);
  const restarted = restart(env, biz);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);
  assert.equal((await check(restarted, next.access_token)).status, 204);
});

test('refresh answers 500 when the new session cannot be written, and the old refresh token still works after a restart', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakWrites(t, env);
  const failed = await refreshWith(native, first.refresh_token);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, {error: 'server_error'});
  heal();
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(first.access_token)]);   // no partial file, no temp file
  assert.equal((await check(native, first.access_token)).status, 204);
  const restarted = restart(env, biz);
  const retry = await refreshWith(restarted, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.equal((await check(restarted, first.access_token)).status, 401);
});

test('sign-in answers 500 when the session cannot be written, ends the Biz grant and leaves nothing usable', async t => {
  const {native, biz, env} = fixture(t);
  const heal = breakWrites(t, env);
  const failed = await signIn(native);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, {error: 'server_error'});
  heal();
  await ticks();
  assert.deepEqual(biz.revoked, ['biz-rt-1']);
  assert.deepEqual(fs.readdirSync(storeDir(env)), []);
  assert.equal((await check(restart(env, biz), 'a'.repeat(43))).status, 401);
  // The code is spent at Biz, so a new sign-in needs a new code; the helper starts over.
  assert.equal((await signIn(native)).status, 400);
});

test('a Biz grant renewal that cannot be written is not served from memory and ends the rotated grant', async t => {
  const biz = fakeBiz({accessTtl: 30});
  const {native, env} = fixture(t, {biz});
  const {access_token: access} = (await signIn(native)).body;
  const heal = breakWrites(t, env);
  await assert.rejects(native.current({headers: bearer(access)}));
  heal();
  await ticks();
  assert.deepEqual(biz.revoked, ['biz-rt-2']);                  // Biz rotated biz-rt-1 into biz-rt-2: that grant is ended
  const cached = native.lookup(access);
  assert.equal(cached.accessToken, 'biz-at-1');                 // memory keeps what the file holds
  assert.equal(cached.refreshToken, 'biz-rt-1');
  // After a restart the file still holds the spent Biz grant: Biz refuses it and the session ends, nothing succeeds.
  const restarted = restart(env, biz);
  assert.equal(await restarted.current({headers: bearer(access)}), null);
  assert.equal((await check(restarted, access)).status, 401);
});

test('refresh answers 502 when the Biz renewal cannot be written, and the old refresh token no longer works after a restart', async t => {
  const {native, biz, env, clock} = fixture(t);
  const first = (await signIn(native)).body;
  clock.at += 3_560_000;   // the Biz token has 40 seconds left
  const heal = breakWrites(t, env);
  assert.equal((await refreshWith(native, first.refresh_token)).status, 502);
  heal();
  await ticks();
  assert.deepEqual(biz.revoked, ['biz-rt-2']);
  assert.equal(native.lookup(first.access_token).accessToken, 'biz-at-1');
  const restarted = restart(env, biz, clock.at);
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);   // Biz refuses the spent grant: the session ends
});

test('logout falls back to a tombstone when the folder fsync fails, and stays revoked after a restart', async t => {
  const {native, biz, env} = fixture(t);
  const {access_token: access, refresh_token: refresh} = (await signIn(native)).body;
  const {fsyncSync} = fs;
  let failed = 0;
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    if (!failed && fs.fstatSync(fd).isDirectory()) { failed++; throw eio(); }
    return fsyncSync.call(fs, fd);
  });
  assert.equal((await call(native, 'POST', '/native/logout', {headers: bearer(access)})).status, 204);
  mock.mock.restore();
  assert.equal(failed, 1);
  await ticks();
  assert.deepEqual(biz.revoked, ['biz-rt-1']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(storeDir(env), fileOf(access)), 'utf8')), {version: 1, endsAt: 0});
  const restarted = restart(env, biz);
  assert.equal((await check(restarted, access)).status, 401);
  assert.equal((await refreshWith(restarted, refresh)).status, 400);
});

test('profile store discard fsyncs the folder after deleting, else tombstones the file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discard-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = profileStore({dir});
  const secret = 's'.repeat(43);
  const session = store.create(secret, {user: 'u', refreshToken: '', accessToken: 'a', endsAt: Date.now() + 60_000});
  store.write(session);
  const file = path.join(dir, `${session.index}.json`);
  const {fsyncSync} = fs;
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && mock.mock.callCount() < 2) throw eio();   // the discard's own fsync only
    return fsyncSync.call(fs, fd);
  });
  store.discard(session.index);
  mock.mock.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {version: 1, endsAt: 0});
  assert.equal(store.fromCookie(secret), null);
  // Healthy folder: the file is just deleted.
  store.write(session);
  store.discard(session.index);
  assert.equal(fs.existsSync(file), false);
});

test('profile store keeps a rotation record sealed under the old refresh digest, removable and listed without it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = profileStore({dir});
  const digest = 'a'.repeat(64), pair = {access_token: 'x'.repeat(43), refresh_token: 'y'.repeat(43), token_type: 'Bearer', expires_in: 3600};
  const old = 'b'.repeat(64), next = 'c'.repeat(64);
  store.writeRotation(digest, {endsAt: 99, old, next, pair});
  const remote = store.remoteIndex(digest);
  assert.deepEqual(store.readRotation(digest), {endsAt: 99, old, next, pair});
  assert.equal(store.readRotation('d'.repeat(64)), null);
  assert.deepEqual(store.rotations(), [{remote, endsAt: 99, old, next}]);
  assert.equal(fs.readFileSync(path.join(dir, `${remote}.rotation.json`), 'utf8').includes(pair.access_token), false);
  store.removeRotation(remote);
  assert.equal(store.readRotation(digest), null);
  assert.deepEqual(store.rotations(), []);
  fs.writeFileSync(path.join(dir, `${remote}.rotation.json`), '{"version":1,"endsAt":99,"old":"b","next":"c","pair":"zz"}');
  assert.deepEqual(store.rotations(), [{remote, endsAt: 0, old: null, next: null}]);   // malformed: listed as dead
  assert.equal(store.readRotation(digest), null);
});

const hasRecord = env => fs.readdirSync(storeDir(env)).some(name => name.endsWith('.rotation.json'));

test('a successful refresh leaves the record on disk until the new access token is used', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const next = (await refreshWith(native, first.refresh_token)).body;
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(next.access_token), rotationFileOf(first.refresh_token)].sort());
  assert.equal((await check(native, first.access_token)).status, 401);   // the old bearer is refused meanwhile, and does not remove it
  assert.equal(hasRecord(env), true);
  assert.equal((await check(native, next.access_token)).status, 204);
  assert.equal(hasRecord(env), false);
  assert.equal((await check(native, first.access_token)).status, 401);
  assert.equal((await refreshWith(native, first.refresh_token)).status, 400);
  assert.equal((await check(restart(env, biz), first.access_token)).status, 401);
});

test('a failure at the last step of a refresh, then a restart: the retry with the old refresh token returns the same pair', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  // The old session cannot be discarded (the last step before answering): 500, the record and the new session stay.
  const heal = breakFile(t, env, fileOf(first.access_token));
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);
  heal();
  const pair = rotationOf(env, first.refresh_token).pair;
  const restarted = restart(env, biz);
  const retry = await refreshWith(restarted, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.equal(hasRecord(env), true);   // the response may be lost again: the record stays
  assert.deepEqual((await refreshWith(restart(env, biz), first.refresh_token)).body, pair);   // even after another restart
  assert.equal((await check(restarted, first.access_token)).status, 401);   // the old session is never reactivated
  assert.deepEqual(fs.readdirSync(storeDir(env)).sort(), [fileOf(pair.access_token), rotationFileOf(first.refresh_token)].sort());   // no second pair
});

test('refreshing with the new refresh token removes the record: the old refresh token is spent and the old bearer refused', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const next = (await refreshWith(native, first.refresh_token)).body;
  assert.equal(hasRecord(env), true);
  const again = await refreshWith(native, next.refresh_token);
  assert.equal(again.status, 200);
  assert.equal(fs.readdirSync(storeDir(env)).includes(rotationFileOf(first.refresh_token)), false);
  assert.equal((await refreshWith(native, first.refresh_token)).status, 400);
  assert.equal((await check(native, first.access_token)).status, 401);
  // Same after a restart: the pending record is found on disk and removed by the first use.
  const other = (await refreshWith(native, again.body.refresh_token)).body;
  const restarted = restart(env, biz);
  assert.equal(fs.readdirSync(storeDir(env)).includes(rotationFileOf(again.body.refresh_token)), true);
  assert.equal((await refreshWith(restarted, other.refresh_token)).status, 200);
  assert.equal(fs.readdirSync(storeDir(env)).includes(rotationFileOf(again.body.refresh_token)), false);
  assert.equal((await refreshWith(restarted, again.body.refresh_token)).status, 400);
});

test('the record of a rotation goes when the old session would have ended: sweep drops it', async t => {
  const {native, biz, env, clock} = fixture(t);
  const first = (await signIn(native)).body;
  await refreshWith(native, first.refresh_token);
  const [record] = profileStore({dir: storeDir(env)}).rotations();
  assert.equal(record.endsAt, 1_000_000 + 30 * 24 * 3600 * 1000);   // the old session's own end, not a new lifetime
  clock.at = record.endsAt - 1;
  biz.codes.add('code-ana');
  assert.equal((await signIn(native)).status, 200);
  assert.equal(hasRecord(env), true);
  clock.at = record.endsAt;
  biz.codes.add('code-ana');
  assert.equal((await signIn(native)).status, 200);
  assert.equal(hasRecord(env), false);
});
