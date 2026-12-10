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

/** Make reads of one file (by name) fail with EIO until `state.heal()`; every other read passes through. */
function failReading(t, name) {
  const original = fs.readFileSync, state = {failing: true, hits: 0, heal() { state.failing = false; }};
  t.mock.method(fs, 'readFileSync', function (target, ...rest) {
    if (state.failing && typeof target === 'string' && path.basename(target) === name) {
      state.hits++;
      throw Object.assign(Error('EIO: i/o error, read'), {code: 'EIO'});
    }
    return original.call(this, target, ...rest);
  });
  return state;
}

test('a native client file that cannot be read is retryable: no second client, the code is not spent, and the retry uses the original client', async t => {
  const {native, biz} = fixture(t);
  assert.equal((await call(native, 'GET', '/native/discovery')).body.client_id, 'native-client-1');
  const fault = failReading(t, 'native-client.json');
  const failed = await signIn(native);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, {error: 'sign_in_unavailable'});
  assert.ok(fault.hits > 0);
  assert.equal(biz.registrations.length, 1, 'no second client registered');
  assert.equal(biz.exchanges.length, 0, 'the code was not exchanged with another client');
  assert.equal(biz.codes.has('code-ana'), true, 'the code is not spent');
  assert.equal((await call(native, 'GET', '/native/discovery')).status, 503, 'discovery is unavailable too, and registers nothing');
  assert.equal(biz.registrations.length, 1);
  fault.heal();
  const retried = await signIn(native);
  assert.equal(retried.status, 200);
  assert.equal(biz.registrations.length, 1);
  assert.equal(biz.exchanges.length, 1);
  assert.equal(biz.exchanges[0].client_id, 'native-client-1', 'the same client the code was issued for');
});

test('an absent native client file (ENOENT) still means "no client yet": the first sign-in registers one and exchanges with it', async t => {
  const {native, biz} = fixture(t);
  const signed = await signIn(native);
  assert.equal(signed.status, 200);
  assert.equal(biz.registrations.length, 1);
  assert.equal(biz.exchanges[0].client_id, 'native-client-1');
});

const eioError = () => Object.assign(Error('EIO: i/o error'), {code: 'EIO'});
const bizDir = env => path.join(env.FYSO_DATA, 'ext', 'biz');
const savedClient = env => JSON.parse(fs.readFileSync(path.join(bizDir(env), 'native-client.json'), 'utf8')).clientId;

test('a folder that cannot be prepared (readdir EIO) fails before Biz is asked for a client; the retry registers once', async t => {
  const {native, biz, env} = fixture(t);
  const original = fs.readdirSync;
  let failing = true;
  t.mock.method(fs, 'readdirSync', function (target, ...rest) {
    if (failing && path.resolve(String(target)) === bizDir(env)) throw eioError();
    return original.call(this, target, ...rest);
  });
  const failed = await signIn(native);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, {error: 'sign_in_unavailable'});
  assert.equal(biz.registrations.length, 0, 'Biz was not asked for a client that could not be kept');
  assert.equal(biz.codes.has('code-ana'), true, 'the code is not spent');
  failing = false;
  assert.equal((await signIn(native)).status, 200);
  assert.equal(biz.registrations.length, 1);
  assert.equal(savedClient(env), 'native-client-1');
  assert.equal(biz.exchanges[0].client_id, 'native-client-1');
});

for (const failing of ['write', 'rename']) {
  test(`a client that Biz issued but could not be saved (${failing} EIO) is kept: 503, then the retry, even from another instance, saves that same client`, async t => {
    const {native, biz, env} = fixture(t);
    const name = failing === 'write' ? 'openSync' : 'renameSync', original = fs[name];
    let broken = true;
    t.mock.method(fs, name, function (target, ...rest) {
      const to = name === 'renameSync' ? rest[0] : target;
      if (broken && typeof to === 'string' && path.resolve(to).startsWith(bizDir(env) + path.sep) && path.basename(to).startsWith('native-client.json')) throw eioError();
      return original.call(this, target, ...rest);
    });
    const failed = await signIn(native);
    assert.equal(failed.status, 503);
    assert.deepEqual(failed.body, {error: 'sign_in_unavailable'});
    assert.equal(biz.registrations.length, 1);
    assert.equal(fs.existsSync(path.join(bizDir(env), 'native-client.json')), false);
    assert.equal(biz.codes.has('code-ana'), true, 'the code is not spent');
    assert.equal((await call(native, 'GET', '/native/discovery')).status, 503, 'still failing: still no second client');
    assert.equal(biz.registrations.length, 1);
    broken = false;
    const restarted = nativeSessions({env, transport: biz.fetch, now: () => 1_000_000});
    assert.equal((await signIn(restarted)).status, 200);
    assert.equal(biz.registrations.length, 1, 'the issued client was saved, not replaced');
    assert.equal(savedClient(env), 'native-client-1');
    assert.equal(biz.exchanges.length, 1);
    assert.equal(biz.exchanges[0].client_id, 'native-client-1');
    assert.equal((await call(nativeSessions({env, transport: biz.fetch}), 'GET', '/native/discovery')).body.client_id, 'native-client-1');
    assert.equal(biz.registrations.length, 1);
  });
}

test('a client registration of unknown outcome (pending file) is a retryable 503 and registers nothing; the code is not spent', async t => {
  const {native, biz, env} = fixture(t);
  fs.mkdirSync(bizDir(env), {recursive: true});
  const pending = path.join(bizDir(env), 'native-client.pending.json');
  fs.writeFileSync(pending, JSON.stringify({origin: env.FYSO_BIZ_URL, redirectUri: 'http://127.0.0.1/callback', nonce: 'n', startedAt: 'then'}));
  const failed = await signIn(native);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, {error: 'sign_in_unavailable'});
  assert.equal((await call(native, 'GET', '/native/discovery')).status, 503);
  assert.equal(biz.registrations.length, 0);
  assert.equal(biz.codes.has('code-ana'), true, 'the code is not spent');
  fs.rmSync(pending);   // the person checked Biz and removed it
  assert.equal((await signIn(native)).status, 200);
  assert.equal(biz.registrations.length, 1);
});

test('two instances over the same environment register one client for concurrent first calls', async t => {
  const env = environment(t), biz = fakeBiz();
  // Hold the registration so that both requests are inside the first-use path before Biz answers.
  const transport = async (input, options) => { if (new URL(input).pathname === '/oauth/register') await ticks(); return biz.fetch(input, options); };
  const a = nativeSessions({env, transport}), b = nativeSessions({env, transport});
  const [first, second, third] = await Promise.all([call(a, 'GET', '/native/discovery'), call(b, 'GET', '/native/discovery'), call(b, 'GET', '/native/discovery')]);
  assert.deepEqual([first.status, second.status, third.status], [200, 200, 200]);
  assert.equal(biz.registrations.length, 1);
  assert.equal(new Set([first, second, third].map(r => r.body.client_id)).size, 1);
  assert.equal(savedClient(env), 'native-client-1');
});

/**
 * Count every fs operation on the environment's Biz folder (ext/biz, the native session store included) and throw EIO at
 * operation number `at`, once. The k-th operation is labelled by step to check a run is deterministic up to its fault.
 */
function bizFaults(env, {at = null} = {}) {
  const dir = bizDir(env), ops = [], fds = new Map(), originals = {};
  const log = {ops, at, fired: null, step: 'first'};
  const inside = target => (typeof target === 'string' || target instanceof URL) && (String(target) === dir || String(target).startsWith(dir + path.sep));
  const hit = label => {
    const entry = {index: ops.length, step: log.step, label};
    ops.push(entry);
    if (entry.index === log.at) { log.fired = entry; log.at = null; throw eioError(); }
  };
  const patch = (name, wrap) => { originals[name] = fs[name]; fs[name] = wrap(originals[name]); };
  for (const name of ['mkdirSync', 'readdirSync', 'readFileSync', 'statSync', 'lstatSync', 'rmSync', 'unlinkSync']) {
    patch(name, fn => function (target, ...rest) { if (inside(target)) hit(`${name}`); return fn.call(this, target, ...rest); });
  }
  patch('openSync', fn => function (target, ...rest) { if (inside(target)) hit('openSync'); const fd = fn.call(this, target, ...rest); if (inside(target)) fds.set(fd, String(target)); return fd; });
  patch('closeSync', fn => function (fd, ...rest) { fds.delete(fd); return fn.call(this, fd, ...rest); });
  patch('writeFileSync', fn => function (target, ...rest) { if (typeof target === 'number' ? fds.has(target) : inside(target)) hit('writeFileSync'); return fn.call(this, target, ...rest); });
  for (const name of ['writeSync', 'fsyncSync', 'fstatSync']) patch(name, fn => function (fd, ...rest) { if (fds.has(fd)) hit(name); return fn.call(this, fd, ...rest); });
  patch('renameSync', fn => function (from, to, ...rest) { if (inside(to)) hit('renameSync'); return fn.call(this, from, to, ...rest); });
  return {log, restore: () => { for (const [name, fn] of Object.entries(originals)) fs[name] = fn; }};
}

/** First sign-in of a fresh environment with (at most) one fs fault on ext/biz at operation `at`, then the healed retries. */
async function firstSignIn(t, at, baseline = null) {
  const env = environment(t), biz = fakeBiz(), clock = {at: 1_000_000};
  const injector = bizFaults(env, {at});
  let native = nativeSessions({env, transport: biz.fetch, now: () => clock.at}), result;
  try {
    const attempts = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      biz.codes.add('code-ana');
      result = await signIn(native);
      attempts.push(result.status);
      if (result.status === 200) break;
      assert.ok(result.status >= 500 && result.status < 600 && ['sign_in_unavailable', 'server_error'].includes(result.body?.error),
        `op ${at}: ${result.status} ${JSON.stringify(result.body)} is neither a success nor a retryable 5xx`);
      if (attempt === 1) native = nativeSessions({env, transport: biz.fetch, now: () => clock.at});   // and once more after a restart
      clock.at += 61_000;   // past the rate limit window
    }
    assert.equal(result.status, 200, `op ${at}: the retry after healing succeeds (${attempts})`);
    assert.ok(attempts.length <= 2, `op ${at}: one fault costs at most one failed attempt (${attempts})`);
    if (at !== null) {
      assert.ok(injector.log.fired, `op ${at}: the fault was injected`);
      assert.deepEqual({step: injector.log.fired.step, label: injector.log.fired.label}, {step: baseline[at].step, label: baseline[at].label}, 'deterministic up to the fault');
    }
  } finally { injector.restore(); }
  assert.equal(biz.registrations.length, 1, `op ${at}: exactly one client registered`);
  assert.ok(biz.exchanges.length >= 1 && biz.exchanges.every(exchange => exchange.client_id === 'native-client-1'), `op ${at}: every exchange used native-client-1`);
  assert.equal(savedClient(env), 'native-client-1', `op ${at}: the file holds native-client-1`);
  assert.equal(result.status, 200);
  return injector.log.ops;
}

test('fault injection over the first sign-in (client registration included): a fault in any fs operation of ext/biz is a retryable 5xx or a success, and never a second client', async t => {
  const baseline = await firstSignIn(t, null);
  const labels = new Set(baseline.map(op => op.label));
  for (const label of ['mkdirSync', 'readdirSync', 'readFileSync', 'writeFileSync', 'renameSync', 'rmSync']) assert.ok(labels.has(label), `the first sign-in performs ${label}: ${[...labels]}`);
  assert.ok(baseline.length >= 10, `the first sign-in performs fs operations (${baseline.length})`);
  for (const {index, label} of baseline) await t.test(`op ${index}: ${label}`, st => firstSignIn(st, index, baseline).then(() => {}));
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

const from = client => ({'x-fyso-client-ip': client});

test('rate limits the public routes per client origin: one client exhausting its quota does not stop the others', async t => {
  const {native, biz, clock} = fixture(t);
  const burst = async (client, n) => { const statuses = []; for (let i = 0; i < n; i++) statuses.push((await call(native, 'POST', '/native/token', {body: {}, headers: from(client)})).status); return statuses; };
  const a = await burst('203.0.113.7', 40);
  assert.equal(a.filter(status => status === 429).length, 10);   // 30 a minute for each client
  assert.deepEqual(a.slice(0, 30), Array(30).fill(400));
  // Client A is limited on every public route, but client B signs in and refreshes as usual.
  assert.equal((await call(native, 'POST', '/native/token', {body: {}, headers: from('203.0.113.7')})).status, 429);
  const signed = await call(native, 'POST', '/native/token', {body: {code: 'code-ana', code_verifier: VERIFIER, redirect_uri: REDIRECT}, headers: from('198.51.100.9')});
  assert.equal(signed.status, 200);
  assert.equal((await call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: signed.body.refresh_token}, headers: from('198.51.100.9')})).status, 200);
  // Requests without the gateway's header share one bucket of their own.
  assert.equal((await burst(undefined, 31)).filter(status => status === 429).length, 1);
  assert.equal((await burst('203.0.113.7', 1))[0], 429);
  // The window passes: A is served again.
  clock.at += 61_000;
  assert.equal((await burst('203.0.113.7', 1))[0], 400);
  // Logout has its own quota (60 a minute) per client.
  const out = async client => (await call(native, 'POST', '/native/logout', {headers: {...bearer('x'.repeat(43)), ...from(client)}})).status;
  for (let i = 0; i < 60; i++) assert.equal(await out('203.0.113.7'), 401);
  assert.equal(await out('203.0.113.7'), 429);
  assert.equal(await out('198.51.100.9'), 401);
  assert.equal(biz.exchanges.length, 1);
});

test('the per client rate limit keeps bounded memory: windows expire and the oldest key is evicted at the cap', async t => {
  const {native, clock} = fixture(t);
  const hit = client => call(native, 'POST', '/native/token', {body: {}, headers: from(client)});
  // Fill the quota of one client, then flood with 4096 other keys: that client's window is the oldest, so it is evicted and starts afresh.
  for (let i = 0; i < 30; i++) await hit('victim');
  assert.equal((await hit('victim')).status, 429);
  for (let i = 0; i < 4096; i++) await hit(`flood-${i}`);
  assert.equal((await hit('victim')).status, 400);
  // Expired windows are pruned on the next call.
  clock.at += 61_000;
  assert.equal((await hit('flood-4095')).status, 400);
});

test('the gateway slot sets X-Fyso-Client-Ip from the verified connection on the public routes', () => {
  const caddy = fs.readFileSync(path.join(__dirname, '../extensions/biz/{{ \'native-sign-in.caddy\' if biz_access_organization else \'\' }}.slotjinja'), 'utf8');
  const routes = caddy.split(/^route /m).slice(1);
  assert.equal(routes.length, 3);
  for (const route of routes) {
    assert.match(route, /^\s*request_header X-Fyso-Client-Ip \{client_ip\}$/m);
    assert.ok(route.indexOf('request_header X-Fyso-Client-Ip') < route.search(/import fyso_ext_upstream|reverse_proxy/), 'set before the upstream');
  }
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
  // The winner's 200 spent the token: the record was removed before it, so no replay returns the pair (a helper that lost it signs in again).
  const replay = await spend();
  assert.equal(replay.status, 400);
  assert.deepEqual(replay.body, {error: 'invalid_grant'});
  assert.equal((await check(native, won.access_token)).status, 204);
  assert.equal((await spend()).status, 400);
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
const refreshWith = (native, token, headers) => call(native, 'POST', '/native/token', {body: {grant_type: 'refresh_token', refresh_token: token}, headers});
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
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(pair.access_token)]);   // the record went before the 200
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);   // and the old refresh token is spent: here and after a restart
  assert.equal((await refreshWith(restart(env, biz), first.refresh_token)).status, 400);
  assert.equal((await check(restarted, retry.body.access_token)).status, 204);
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
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(next.access_token)]);   // the record went before the 200
  assert.equal((await check(native, next.access_token)).status, 204);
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

test('a successful refresh removes the record before answering: the old refresh token is spent, here and after a restart', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const next = (await refreshWith(native, first.refresh_token)).body;
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(next.access_token)]);
  assert.equal(hasRecord(env), false);
  assert.equal((await check(native, first.access_token)).status, 401);
  const replay = await refreshWith(native, first.refresh_token);
  assert.equal(replay.status, 400);
  assert.deepEqual(replay.body, {error: 'invalid_grant'});
  const restarted = restart(env, biz);
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);
  assert.equal((await check(restarted, first.access_token)).status, 401);
  assert.equal((await check(native, next.access_token)).status, 204);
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
  assert.equal(hasRecord(env), false);   // removed before the 200: nothing recovers this pair afterwards
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);
  assert.equal((await refreshWith(restart(env, biz), first.refresh_token)).status, 400);   // also after another restart
  assert.equal((await check(restarted, first.access_token)).status, 401);   // the old session is never reactivated
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(pair.access_token)]);   // no second pair
});

test('refreshing again with the new refresh token leaves no record, and every spent refresh token stays invalid_grant, also after a restart', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const next = (await refreshWith(native, first.refresh_token)).body;
  const again = await refreshWith(native, next.refresh_token);
  assert.equal(again.status, 200);
  assert.equal(hasRecord(env), false);
  assert.equal((await refreshWith(native, first.refresh_token)).status, 400);
  assert.equal((await refreshWith(native, next.refresh_token)).status, 400);
  assert.equal((await check(native, first.access_token)).status, 401);
  assert.equal((await check(native, next.access_token)).status, 401);
  const restarted = restart(env, biz);
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400);
  assert.equal((await refreshWith(restarted, next.refresh_token)).status, 400);
  assert.equal((await refreshWith(restarted, again.body.refresh_token)).status, 200);
});

test('the record of a rotation goes when the old session would have ended: sweep drops it', async t => {
  const {native, biz, env, clock} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakFile(t, env, fileOf(first.access_token));
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);   // a refresh that never answered leaves its record
  heal();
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

/** Make deleting a rotation record fail, leaving every other write alone (a refresh still writes the record and the sessions). */
function breakRemoval(t) {
  const {rmSync} = fs;
  const mock = t.mock.method(fs, 'rmSync', (target, ...rest) => {
    if (String(target).endsWith('.rotation.json')) throw eio();
    return rmSync.call(fs, target, ...rest);
  });
  return () => mock.mock.restore();
}

test('a refresh whose record cannot be removed answers 500, not a pair: the retry with the old refresh token returns the same pair once, then it is refused', async t => {
  const {native, biz, env, clock} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakRemoval(t);
  for (let attempt = 0; attempt < 2; attempt++) {   // the helper never got a 200: it may retry while the disk is still failing
    const failed = await refreshWith(native, first.refresh_token);
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, {error: 'server_error'});
    assert.equal(hasRecord(env), true);
    assert.equal((await check(native, first.access_token)).status, 401);   // the old bearer is refused once the record exists
  }
  heal();
  const pair = rotationOf(env, first.refresh_token).pair;
  const retry = await refreshWith(native, first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.equal(hasRecord(env), false);
  assert.deepEqual(fs.readdirSync(storeDir(env)), [fileOf(pair.access_token)]);
  // Now it is spent for good: here and after a restart.
  assert.equal((await refreshWith(native, first.refresh_token)).status, 400);
  assert.equal((await refreshWith(restart(env, biz, clock.at), first.refresh_token)).status, 400);
  assert.equal((await check(native, pair.access_token)).status, 204);
  assert.equal((await refreshWith(native, pair.refresh_token)).status, 200);
});

test('a refresh whose record is deleted but not durably (the folder fsync fails) puts the record back: 500, and the retry returns the same pair', async t => {
  const {native, biz, env} = fixture(t);
  const first = (await signIn(native)).body;
  const {fsyncSync} = fs;
  let folders = 0;
  // Folder fsyncs 1 to 3 are the record, the new session and the discard of the old one; the 4th is the removal of the record.
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && ++folders === 4) throw eio();
    return fsyncSync.call(fs, fd);
  });
  const failed = await refreshWith(native, first.refresh_token);
  mock.mock.restore();
  assert.equal(failed.status, 500);
  assert.equal(folders, 4);
  assert.equal(hasRecord(env), true, 'the record is put back: the helper never got a pair');
  const pair = rotationOf(env, first.refresh_token).pair;
  const retry = await refreshWith(restart(env, biz), first.refresh_token);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, pair);
  assert.equal((await refreshWith(native, first.refresh_token)).status, 400);
  assert.equal(hasRecord(env), false);
});

/** Make listing the native store folder fail with `error` while the returned handle is armed; `handle.heal()` ends it. */
function breakListing(t, env, error = eio) {
  const {readdirSync} = fs;
  const handle = {armed: true, calls: 0, heal() { handle.armed = false; }};
  t.mock.method(fs, 'readdirSync', (target, ...rest) => {
    if (handle.armed && String(target) === storeDir(env)) { handle.calls++; throw error(); }
    return readdirSync.call(fs, target, ...rest);
  });
  return handle;
}

test('a startup recovery that cannot list the folder is not "no rotation pending": every dependent request answers a retryable 500 until it completes', async t => {
  const {native, biz, env, clock} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakFile(t, env, fileOf(first.access_token));
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);   // a refresh that never answered: its record is on disk
  heal();
  const next = rotationOf(env, first.refresh_token).pair;
  assert.equal(hasRecord(env), true);
  // A restart whose folder listing fails (EIO, not ENOENT).
  const listing = breakListing(t, env);
  const restarted = restart(env, biz, clock.at);
  assert.ok(listing.calls >= 1, 'the recovery tried to list the folder');
  const exchanges = biz.exchanges.length, refreshes = biz.refreshes.length;
  const retryable = result => { assert.equal(result.status, 500); assert.deepEqual(result.body, {error: 'server_error'}); };
  for (let round = 0; round < 2; round++) {   // and on every later request: the recovery is retried, not marked done
    retryable(await check(restarted, next.access_token));
    retryable(await check(restarted, first.access_token));
    retryable(await refreshWith(restarted, first.refresh_token));   // not the same pair again, nor a spend
    retryable(await refreshWith(restarted, next.refresh_token));
    retryable(await call(restarted, 'POST', '/native/logout', {headers: bearer(next.access_token)}));
    biz.codes.add('code-ana');
    retryable(await signIn(restarted));
    await assert.rejects(restarted.current({headers: bearer(next.access_token)}), {status: 500, expose: 'server_error'});
  }
  assert.ok(listing.calls > 1, 'every request retried the listing');
  assert.equal(biz.exchanges.length, exchanges, 'no code was spent');
  assert.equal(biz.refreshes.length, refreshes, 'no Biz grant was touched');
  listing.heal();
  assert.equal(hasRecord(env), true, 'the rotation record is untouched');
  // Once the listing works the recovery completes and everything behaves as after a normal restart.
  assert.equal((await check(restarted, first.access_token)).status, 401);
  const done = await refreshWith(restarted, first.refresh_token);
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, next, 'the retry with the old refresh token finishes the rotation');
  assert.equal(hasRecord(env), false, 'and removes the record before answering');
  assert.equal((await refreshWith(restarted, first.refresh_token)).status, 400, 'the old refresh token is spent');
  assert.equal((await refreshWith(restart(env, biz, clock.at), first.refresh_token)).status, 400);
  assert.equal((await check(restarted, next.access_token)).status, 204);
  assert.equal((await refreshWith(restarted, next.refresh_token)).status, 200);
});

test('a startup recovery that fails once is retried by the next request, and an absent folder is simply empty', async t => {
  const {native, biz, env, clock} = fixture(t);
  const first = (await signIn(native)).body;
  const heal = breakFile(t, env, fileOf(first.access_token));
  assert.equal((await refreshWith(native, first.refresh_token)).status, 500);
  heal();
  const next = rotationOf(env, first.refresh_token).pair;
  const listing = breakListing(t, env);
  const restarted = restart(env, biz, clock.at);
  listing.heal();   // a single fault: the constructor's attempt failed, the first request retries and finishes the recovery
  assert.equal((await check(restarted, first.access_token)).status, 401);
  assert.equal(hasRecord(env), true);
  assert.deepEqual((await refreshWith(restarted, first.refresh_token)).body, next);
  assert.equal(hasRecord(env), false);
  assert.equal((await check(restarted, next.access_token)).status, 204);
  // No folder at all (ENOENT) is the one case of "nothing here": a fresh environment signs in normally.
  const fresh = fixture(t);
  assert.equal((await signIn(fresh.native)).status, 200);
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Exhaustive fault injection (the same family of bugs came back five times: a failed disk operation confirmed to the helper as
// done, or leaving the previous secret alive). The whole cycle
//   login (code exchange) -> refresh (canje) -> first use of the new pair -> logout
// runs once without faults while every fs operation the store performs, mutating (mkdir, open, write, fsync, rename, rm) or reading
// (readFile, readdir, stat, exists), is counted and labelled; then once more for each operation k, from a fresh folder, with exactly
// the k-th one throwing EIO. The failing step is retried (in the same process, or
// after a restart over the same folder) and the cycle goes on to its end. "First use" is, in turn, a /native/check with the new
// access token and spending the new refresh token. At every point:
//  (a) a success is never answered unless it is persisted: a restart (a fresh instance over a copy of the folder) agrees;
//  (b) once a refresh answered 200 the old refresh token is invalid_grant (no copy of a pair outlives its answer): here and after a restart;
//  (c) a rotated or revoked bearer is never accepted again: here and after a restart;
//  (d) a failure is a retryable 5xx `server_error`, and the retry (in process or after a restart) succeeds, with the same pair when a
//      rotation record had been written, and without losing the session; a 200 never leaves its record behind.
// Model: a failing operation throws before it takes effect, one at a time (a crash between two operations is not modelled).
// A failed read is a fault like any other: it must never read as an absent file, an empty folder, an unopenable (so deletable)
// session or "no rotation pending" (only ENOENT is "absent"); it is a retryable 5xx, and the state does not change. The test's own
// probes on the main instance and its helpers (`log.quiet`) and the restarted() copy are not faulted. Logout is retried to 204, or to 401 when its first attempt already ended the session
// (the single-fault model never gets there: a failed discard falls back to a tombstone, so a 500 only comes before any change).
// ---------------------------------------------------------------------------------------------------------------------------------

/** Count and label every mutating fs operation inside the native store, and throw EIO at operation number `at`. With `sticky`, every
 *  later operation on the same kind of file (sessions, rotation records, temp files, the folder) fails too, until `log.heal()`. */
function faultInjector(env, {at = null, sticky = false} = {}) {
  const dir = storeDir(env);
  const log = {ops: [], step: 'setup', at, fired: null, paused: false, stuck: null, heal() { log.stuck = null; },
    /** Run test-side code (probes, helpers over the store) without counting nor faulting what it reads. */
    async quiet(fn) { const was = log.paused; log.paused = true; try { return await fn(); } finally { log.paused = was; } },
    quietSync(fn) { const was = log.paused; log.paused = true; try { return fn(); } finally { log.paused = was; } }};
  const fds = new Map();   // fd -> path, of the descriptors opened inside the store
  const inStore = target => { const p = String(target); return p === dir || p.startsWith(dir + path.sep); };
  const kind = target => { const p = String(target); return p === dir ? 'dir' : p.endsWith('.tmp') ? 'tmp' : p.endsWith('.rotation.json') ? 'rotation' : 'session'; };
  const hit = (label, on) => {
    if (log.paused) return;
    const entry = {index: log.ops.length, step: log.step, label};
    log.ops.push(entry);
    if (log.stuck === on) throw eio();
    if (entry.index === log.at) { log.fired = entry; log.at = null; if (sticky) log.stuck = on; throw eio(); }   // once: the retry runs without faults
  };
  const originals = {};
  const patch = (name, wrap) => { originals[name] = fs[name]; fs[name] = wrap(originals[name]); };
  patch('mkdirSync', fn => function (target, ...rest) { if (inStore(target)) hit('mkdir', 'dir'); return fn.call(this, target, ...rest); });
  patch('openSync', fn => function (target, ...rest) {
    const tracked = inStore(target);
    // A folder is opened to be fsynced (a mutation); any other open for reading only is labelled `open-read`.
    const reading = rest[0] === undefined || rest[0] === 'r' || rest[0] === fs.constants.O_RDONLY;
    if (tracked) hit(`${reading && kind(target) !== 'dir' ? 'open-read' : 'open'}:${kind(target)}`, kind(target));
    const fd = fn.call(this, target, ...rest);
    if (tracked) fds.set(fd, String(target));
    return fd;
  });
  // Reads. `existsSync` swallows errors: its fault is a `false` (a read error that looks like "absent"), so a store that decides on it fails the cycle.
  patch('readFileSync', fn => function (target, ...rest) { if (typeof target !== 'number' && inStore(target)) hit(`read:${kind(target)}`, kind(target)); return fn.call(this, target, ...rest); });
  patch('readdirSync', fn => function (target, ...rest) { if (inStore(target)) hit(`readdir:${kind(target)}`, kind(target)); return fn.call(this, target, ...rest); });
  for (const name of ['statSync', 'lstatSync']) patch(name, fn => function (target, ...rest) { if (inStore(target)) hit(`stat:${kind(target)}`, kind(target)); return fn.call(this, target, ...rest); });
  patch('fstatSync', fn => function (fd, ...rest) { if (fds.has(fd)) hit(`stat:${kind(fds.get(fd))}`, kind(fds.get(fd))); return fn.call(this, fd, ...rest); });
  patch('existsSync', fn => function (target) {
    if (inStore(target)) try { hit(`exists:${kind(target)}`, kind(target)); } catch { return false; }
    return fn.call(this, target);
  });
  patch('closeSync', fn => function (fd, ...rest) { fds.delete(fd); return fn.call(this, fd, ...rest); });
  patch('writeSync', fn => function (fd, ...rest) { if (fds.has(fd)) hit(`write:${kind(fds.get(fd))}`, kind(fds.get(fd))); return fn.call(this, fd, ...rest); });
  patch('writeFileSync', fn => function (target, ...rest) {
    const on = typeof target === 'number' ? fds.has(target) && kind(fds.get(target)) : inStore(target) && kind(target);
    if (on) hit('writeFile', on);
    return fn.call(this, target, ...rest);
  });
  // The faults are logical (an operation that throws, or that is not made): a real fsync would only make the ~1000 runs slow, so it is not performed.
  patch('fsyncSync', () => function (fd) { if (fds.has(fd)) hit(`fsync:${kind(fds.get(fd)) === 'dir' ? 'dir' : 'file'}`, kind(fds.get(fd))); });
  patch('renameSync', fn => function (from, to, ...rest) { if (inStore(to)) hit(`rename:${kind(to)}`, kind(to)); return fn.call(this, from, to, ...rest); });
  for (const name of ['rmSync', 'unlinkSync']) patch(name, fn => function (target, ...rest) { if (inStore(target)) hit(`rm:${kind(target)}`, kind(target)); return fn.call(this, target, ...rest); });
  const restore = () => { for (const [name, fn] of Object.entries(originals)) fs[name] = fn; };
  return {log, restore};
}

/**
 * One whole cycle. `variant` is how the new pair is first used: 'check' (/native/check with the new access token) or 'spend' (the
 * new refresh token). `mode` is how a failed step is retried: 'same' process or after a 'restart'. `startup` restarts before every
 * step, so the startup work over the folder (pending rotations) is part of what gets faulted. `sticky`: the fault does not end with the
 * one operation: the operations on the same kind of file keep failing for the rest of the failing attempt (a file that cannot be deleted
 * nor replaced). After each refresh the helper asks again with the old refresh token, as if the 200 was lost: it is refused (invalid_grant). Returns the operations performed.
 */
async function runCycle(t, {variant, mode, startup = false, sticky = false, at = null, baseline = null}) {
  const env = environment(t), biz = fakeBiz(), clock = {at: 1_000_000};
  const injector = faultInjector(env, {at, sticky});
  const {log} = injector;
  const copies = [];
  let native, calls = 0;
  const open = () => { calls = 0; return nativeSessions({env, transport: biz.fetch, now: () => clock.at}); };
  // The public routes are rate limited per window: move the clock on now and then (far from any token lifetime).
  const bump = () => { if (++calls > 20) { clock.at += 61_000; calls = 0; } };
  const api = {
    login: () => { biz.codes.add('code-ana'); bump(); return signIn(native); },
    refresh: token => { bump(); return refreshWith(native, token); },
    check: token => { bump(); return check(native, token); },
    logout: token => { bump(); return call(native, 'POST', '/native/logout', {headers: bearer(token)}); },
  };
  /** A restart: a fresh instance over a copy of the folder as it is on disk now, so the main instance goes on undisturbed. */
  const restarted = () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'native-probe-'));
    copies.push(copy);
    log.quietSync(() => fs.cpSync(env.FYSO_DATA, copy, {recursive: true}));
    return nativeSessions({env: {...env, FYSO_DATA: copy}, transport: biz.fetch, now: () => clock.at});
  };
  const client = {pairs: [], dead: new Set(), spent: new Set()};   // what the helper holds, and what must stay refused
  let probes = 0;   // the test's own probes come from clients of their own: they do not use up the quota of the cycle's helper
  const retryable = result => result.status >= 500 && result.body?.error === 'server_error';
  let where = '';
  const is = (actual, expected, what) => assert.equal(actual, expected, `${where}: ${what}`);

  /** (b) and (c) over everything the helper made unusable so far, here and after a restart. */
  const monotonic = () => log.quiet(async () => {
    for (const [name, instance] of [['here', native], ['after a restart', restarted()]]) {
      for (const token of client.dead) is((await check(instance, token)).status, 401, `a rotated or revoked bearer is refused ${name}`);
      for (const token of client.spent) is((await refreshWith(instance, token, {'x-fyso-client-ip': `probe-${++probes}`})).status, 400, `a spent refresh token is invalid_grant ${name}`);
    }
  });
  /** `next` was answered to a refresh with `prev.refresh_token` (or is the first pair): (a) a restart agrees, and the old pair is spent for good. */
  async function persisted(next, prev) {
    is((await check(restarted(), next.access_token)).status, 204, 'the new access token opens after a restart');
    is((await refreshWith(restarted(), next.refresh_token)).status, 200, 'the new refresh token is spendable after a restart');
    if (!prev) return;
    // The 200 spent the old refresh token: the record went before it was sent, so nothing returns this pair again (`monotonic` checks it here and after a restart).
    client.dead.add(prev.access_token); client.spent.add(prev.refresh_token);
    is(await log.quiet(() => rotationOf(env, prev.refresh_token)), null, 'no rotation record is left behind a 200');
  }
  /** The helper used `pair` (its access token opened, or its refresh token was spent): the one before it is spent for good. */
  async function used(pair, prev, {opens = true} = {}) {
    client.spent.add(prev.refresh_token); client.dead.add(prev.access_token);
    if (opens) is((await check(restarted(), pair.access_token)).status, 204, 'a used pair still opens after a restart');
  }

  /** One step: the operation, then, when it failed, a retryable error and the retry; `accept` says what a success means. */
  async function step(name, operation, {accept, onFailure = async () => {}, okRetry = [200]}) {
    where = `${name}`; log.step = name;
    if (startup) native = open();
    let result = await operation();
    log.heal();   // a sticky fault lasts as long as the failing attempt, not longer
    const wasOk = okRetry[0] === result.status;
    if (!wasOk) {
      assert.ok(retryable(result), `${name}: ${result.status} ${JSON.stringify(result.body)} is neither a success nor a retryable 5xx server_error`);
      where = `${name} (after its failure)`;
      await onFailure();
      await monotonic();   // (b) and (c) hold between the failure and its retry too
      if (mode === 'restart' || startup) { log.step = `${name}/restart`; native = open(); }
      log.step = `${name}/retry`;
      where = `${name} (retry, ${mode}${startup ? ', restart before each step' : ''})`;
      result = await operation();
      assert.ok(okRetry.includes(result.status), `${where}: ${result.status} ${JSON.stringify(result.body)}`);
    }
    await accept(result);
    await monotonic();
    return result;
  }

  try {
    if (!startup) native = open();
    // 1. login (code exchange). A failure leaves nothing usable and the Biz grant ended; the retry is a new login with a new code.
    let failedLogin = false;
    await step('login', api.login, {
      onFailure: async () => {
        await ticks();
        // A failure before the code exchange (the startup recovery that cannot be done) spends no code and mints no grant.
        failedLogin = biz.n > 0;
        assert.deepEqual(biz.revoked, failedLogin ? ['biz-rt-1'] : [], 'the Biz grant of the failed sign-in is ended');
        await log.quiet(() => assert.deepEqual(fs.existsSync(storeDir(env)) ? fs.readdirSync(storeDir(env)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)) : [], [], 'no session is left behind'));
      },
      accept: async result => {
        client.pairs.push(result.body);
        is((await check(restarted(), result.body.access_token)).status, 204, 'the new session opens after a restart');
        is((await refreshWith(restarted(), result.body.refresh_token)).status, 200, 'its refresh token works after a restart');
      },
    });
    const [p1] = client.pairs;
    // 2. refresh (canje). A failure leaves the old session usable or, once the record is written, pending; the retry returns the same pair.
    let recorded = null;
    const refreshStep = async (name, prev, {observe = false} = {}) => {
      await step(name, () => api.refresh(prev.refresh_token), {
        onFailure: async () => {
          recorded = await log.quiet(() => rotationOf(env, prev.refresh_token)?.pair ?? null);
          if (!observe) return;
          // The old bearer is judged alike here and after a restart, and once refused it stays refused.
          const here = (await log.quiet(() => check(native, prev.access_token))).status, there = (await check(restarted(), prev.access_token)).status;
          is(here, there, 'the old bearer is judged the same here and after a restart');
          if (here === 401) client.dead.add(prev.access_token);
        },
        accept: async result => {
          const pair = result.body;
          if (recorded) assert.deepEqual(pair, recorded, `${where}: a written record returns the same pair`);
          recorded = null;
          assert.notDeepEqual(pair, prev);
          client.pairs.push(pair);
          await persisted(pair, prev);
        },
      });
      // The 200 may be lost: the helper asks again with the old refresh token and is refused, it does not get the pair again.
      await step(`${name}/again`, () => api.refresh(prev.refresh_token), {okRetry: [400], accept: async result => assert.deepEqual(result.body, {error: 'invalid_grant'}, `${where}: no pair again`)});
    };
    await refreshStep('refresh', p1, {observe: true});
    const p2 = client.pairs[1];
    // 3. first use of the new pair.
    let last = p2;
    if (variant === 'check') {
      await step('first use (check)', () => api.check(p2.access_token), {okRetry: [204], accept: async () => used(p2, p1)});
    } else {
      await refreshStep('first use (spend)', p2);
      last = client.pairs[2];
      await used(p2, p1, {opens: false});   // spent into the third pair: its access token is rotated
    }
    // 4. logout. A failure before any change leaves the session; the retry ends it (204, or 401 if the failed attempt already had).
    const prev = client.pairs.at(-2);
    await step('logout', () => api.logout(last.access_token), {
      okRetry: [204, 401],
      accept: async () => {
        for (const token of [last.access_token]) client.dead.add(token);
        for (const pair of [prev, last]) client.spent.add(pair.refresh_token);
        is((await call(restarted(), 'POST', '/native/logout', {headers: bearer(last.access_token)})).status, 401, 'nothing left to log out after a restart');
      },
    });
    await ticks();
    assert.ok(biz.revoked.includes(`biz-rt-${biz.n}`), `the Biz grant of the session that logged out is ended (${biz.revoked})`);
    assert.equal(failedLogin, biz.n > 1);
    if (at !== null) {
      assert.ok(log.fired, 'the fault was injected');
      assert.deepEqual({step: log.fired.step, label: log.fired.label}, {step: baseline[at].step, label: baseline[at].label}, 'the run is deterministic up to the fault');
    }
    return log.ops;
  } finally {
    injector.restore();
    for (const copy of copies) fs.rmSync(copy, {recursive: true, force: true});
  }
}

test('exhaustive fault injection over login, refresh, first use and logout: a fault in any fs operation never confirms what is not durable, never revives a spent secret, and retries converge', async t => {
  const configurations = [];
  for (const variant of ['check', 'spend']) {
    for (const startup of [false, true]) {
      const baseline = await runCycle(t, {variant, mode: 'same', startup});
      assert.ok(baseline.length >= 20, `the cycle performs fs operations (${baseline.length})`);
      // The injector sees every kind of operation the store performs (a change of the store to others would show up here).
      const labels = new Set(baseline.map(op => op.label));
      // The reads: sessions and rotation records, the folder listing, and (where the startup recovery finds a pending rotation) the stat of the new session.
      const expected = ['mkdir', 'open:tmp', 'open:dir', 'write:tmp', 'fsync:file', 'fsync:dir', 'rename:session', 'rename:rotation', 'rm:session', 'rm:rotation', 'rm:tmp',
        'read:session', 'read:rotation', 'readdir:dir'];
      for (const label of expected) {
        assert.ok(labels.has(label), `the cycle performs ${label}: ${[...labels]}`);
      }
      // With a restart before every step the mode makes no difference.
      for (const mode of startup ? ['restart'] : ['same', 'restart']) {
        configurations.push({variant, mode, startup, sticky: false, baseline});
        // A startup whose reads keep failing (the folder listing, a record) answers 5xx on every request until it heals; nothing is confirmed meanwhile.
        configurations.push({variant, mode, startup, sticky: true, baseline});
      }
    }
  }
  let cases = 0;
  for (const {variant, mode, startup, sticky, baseline} of configurations) {
    const ordinal = new Map();
    for (const {index, step, label} of baseline) {
      const key = `${step}:${label}`;
      const n = (ordinal.get(key) ?? 0) + 1;
      ordinal.set(key, n);
      cases++;
      await t.test(`${variant}${startup ? '+startup' : ''}${sticky ? '+sticky' : ''}/${mode}: op ${index} ${step}: ${label} #${n}`, st => runCycle(st, {variant, mode, startup, sticky, at: index, baseline}));
    }
  }
  console.log(`native sign-in fault injection: ${cases} cases over ${configurations.length} configurations`);
});
