const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {Readable} = require('node:stream');
const {pathToFileURL} = require('node:url');
const {setTimeout: delay} = require('node:timers/promises');
const {run, status, relaySubject} = require('../extensions/biz/mcp-relay.cjs');
const {mcpPolicy} = require('../extensions/biz/mcp-policy.cjs');

const HOST = 'https://mcp.example.test';
const identity = async token => ({subject: PEOPLE[token].sub});
const PEOPLE = {
  'owner-token': {sub: 'owner', organization: 'acme', scope: 'framework_access'},
  'other-token': {sub: 'other', organization: 'acme', scope: 'framework_access'},
  'outsider-token': {sub: 'owner', organization: 'elsewhere', scope: 'framework_access'},
  'agent-token': {sub: 'owner', organization: 'acme', scope: 'mcp'},
};

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('condition not reached');
}

// The real Worker module, its Durable Objects in memory, and Biz's userinfo faked.
async function service(t, organizations = 'acme') {
  const module = await import(pathToFileURL(path.join(__dirname, '../service/worker.mjs')));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://biz.example.test/oauth/userinfo');
    const person = PEOPLE[options.headers.Authorization.slice(7)];
    return person ? Response.json(person) : new Response(null, {status: 401});
  });
  const objects = new Map();
  const env = {
    MCP_RELAY_HOST: 'mcp.example.test', MCP_RELAY_ORGANIZATIONS: organizations, BIZ_ORIGIN: 'https://biz.example.test',
    MCP_RELAY: {
      idFromName: name => name,
      get: id => {
        if (!objects.has(id)) {
          const data = new Map();
          objects.set(id, new module.McpRelay({storage: {get: async key => data.get(key), put: async (key, value) => { data.set(key, value); }}}));
        }
        return objects.get(id);
      },
    },
  };
  // Ends the long polls still waiting, so their timers do not hold the test process.
  const release = () => { for (const object of objects.values()) object.releasePoll(null); };
  return {env, objects, release, send: (url, options) => module.default.fetch(new Request(url, options), env)};
}

// A project with a fake framework switch and a fake MCP server on a private socket.
async function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-relay-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'framework/scripts'), {recursive: true});
  fs.writeFileSync(path.join(root, 'framework/scripts/mcp-access.cjs'), `
    const fs = require('node:fs');
    exports.relaySwitch = root => {
      try { return {state: 'enabled', extension: JSON.parse(fs.readFileSync(root + '/project/mcp-relay.json')).extension}; }
      catch { return {state: 'off'}; }
    };`);
  const file = path.join(root, 'project/mcp-relay.json');
  fs.mkdirSync(path.dirname(file));
  const turn = on => on ? fs.writeFileSync(file, '{"extension":"biz","level":"operate"}') : fs.rmSync(file, {force: true});
  turn(true);
  const calls = [];
  const answer = {status: 200};
  const socketPath = path.join(root, 'mcp.sock');
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    calls.push({url: req.url, method: req.method, headers: req.headers, body});
    const {id} = JSON.parse(body);
    res.writeHead(answer.status, {'content-type': 'application/json'}).end(JSON.stringify({jsonrpc: '2.0', id, result: {ok: true}}));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => server.close());
  const env = {FYSO_DATA: path.join(root, '.data'), FYSO_HTTP_PORT: '7080', FYSO_MCP_RELAY_SERVICE: HOST};
  return {root, env, socketPath, calls, turn, answer};
}

// The link against the service; stopped and awaited after the test.
function link(t, relay, local, options = {}) {
  const controller = new AbortController();
  const transport = (url, {signal, ...request}) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
    relay.send(url, request).then(resolve, reject);
  });
  const done = run({env: local.env, root: local.root, socketPath: local.socketPath, signal: controller.signal,
    token: async () => 'owner-token', identity, platform: 'linux', idle: 10, transport, ...options});
  t.after(async () => { controller.abort(); await done; relay.release(); });
}

const instanceOf = local => JSON.parse(fs.readFileSync(path.join(local.env.FYSO_DATA, 'ext/biz/mcp-relay.json'))).instance;
const state = local => status({env: local.env, root: local.root, platform: 'linux'});
const rpc = {jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'fyso_status'}};
const ask = (relay, instance, token = 'owner-token', body = rpc, headers = {}) => relay.send(`${HOST}/mcp/instances/${instance}`, {
  method: 'POST', body: JSON.stringify(body),
  headers: {...(token && {Authorization: `Bearer ${token}`}), ...headers},
});

test('carries an owner call to the project MCP socket and back, without the client token', async t => {
  const relay = await service(t), local = await project(t);
  link(t, relay, local);
  await until(() => state(local).state === 'connected');
  const instance = instanceOf(local);
  assert.equal(state(local).url, `${HOST}/mcp/instances/${instance}`);

  const response = await ask(relay, instance);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {jsonrpc: '2.0', id: 1, result: {ok: true}});
  const [call] = local.calls;
  assert.equal(call.url, '/mcp');
  assert.equal(call.method, 'POST');
  assert.equal(call.body, JSON.stringify(rpc));
  assert.match(call.headers.authorization, /^Bearer fyso-ext-biz\.[A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(JSON.stringify(local.calls), /owner-token/);
  const secret = call.headers.authorization.split('.')[1];
  assert.equal(relaySubject(local.env, crypto.createHash('sha256').update(secret).digest('hex')), 'owner');
  assert.equal(relaySubject(local.env, 'a'.repeat(64)), null);
  assert.equal(relaySubject(local.env, 'nonsense'), null);
  assert.equal(relaySubject({}, 'a'.repeat(64)), null);
  assert.doesNotMatch(fs.readFileSync(path.join(local.env.FYSO_DATA, 'ext/biz/mcp-relay.json'), 'utf8'), new RegExp(secret));

  // A refused local credential must not send the client back to sign in.
  local.answer.status = 401;
  assert.equal((await ask(relay, instance)).status, 403);
});

test('serves only the owner, in a listed organization, with a framework_access token', async t => {
  const relay = await service(t), local = await project(t);
  link(t, relay, local);
  await until(() => state(local).state === 'connected');
  const instance = instanceOf(local);

  const anonymous = await ask(relay, instance, null);
  assert.equal(anonymous.status, 401);
  const metadata = /resource_metadata="([^"]+)"/.exec(anonymous.headers.get('www-authenticate'))[1];
  assert.deepEqual(await (await relay.send(metadata)).json(), {
    resource: `${HOST}/mcp/instances/${instance}`, authorization_servers: ['https://biz.example.test'],
    scopes_supported: ['framework_access'], bearer_methods_supported: ['header'],
  });
  assert.equal((await ask(relay, instance, 'unknown-token')).status, 401);
  for (const token of ['other-token', 'outsider-token', 'agent-token']) {
    assert.equal((await ask(relay, instance, token)).status, 403, token);
  }
  assert.equal((await ask(relay, instance, 'owner-token', rpc, {Origin: 'https://evil.test'})).status, 403);
  assert.equal((await relay.send(`${HOST}/mcp/instances/${instance}`)).status, 405);
  assert.equal((await relay.send(metadata, {method: 'POST'})).status, 405);
  assert.equal((await relay.send(`${HOST}/mcp/instances/not-an-id`)).status, 404);
  assert.equal((await relay.send(`${HOST}/mcp/link/${instance}/next`, {method: 'POST', headers: {Authorization: 'Bearer other-token'}})).status, 403);
  assert.equal(local.calls.length, 0);

  relay.env.MCP_RELAY_ORGANIZATIONS = '';
  assert.equal((await ask(relay, instance)).status, 403);
});

test('switching off stops delivery, and the client is told the instance is offline', async t => {
  const relay = await service(t), local = await project(t);
  link(t, relay, local);
  await until(() => state(local).state === 'connected');
  const instance = instanceOf(local);
  // The poll already waiting receives this call after the switch went off.
  await until(() => relay.objects.get(instance)?.waiter);
  local.turn(false);
  const response = await ask(relay, instance);
  const answer = await response.json();
  assert.equal(answer.id, 1);
  assert.match(answer.error.message, /^This instance is offline since \d{4}-/);
  assert.equal(local.calls.length, 0);
  await until(() => state(local).state === 'idle');

  const batch = await (await ask(relay, instance, 'owner-token', [rpc, {jsonrpc: '2.0', method: 'notifications/initialized'}])).json();
  assert.equal(batch.length, 1);
  assert.equal((await ask(relay, instance, 'owner-token', {jsonrpc: '2.0', method: 'notifications/initialized'})).status, 202);
  assert.equal((await ask(relay, instance, 'owner-token', 'x'.repeat(1024 * 1024))).status, 413);
});

test('a waiting call is not delivered once another account connects, which gets its own address', async t => {
  const relay = await service(t), local = await project(t);
  let connected = 'owner-token';
  link(t, relay, local, {token: async () => connected});
  await until(() => state(local).state === 'connected');
  const first = instanceOf(local);
  await until(() => relay.objects.get(first)?.waiter);
  connected = 'other-token';
  const answer = await (await ask(relay, first)).json();
  assert.match(answer.error.message, /offline/);
  assert.equal(local.calls.length, 0);
  await until(() => instanceOf(local) !== first);
  const second = instanceOf(local);
  await until(() => relay.objects.get(second)?.waiter);
  assert.equal((await ask(relay, second, 'other-token')).status, 200);
  assert.equal((await ask(relay, second)).status, 403);
});

test('a busy instance that stopped polling stays online, unless it says it is off', async t => {
  const relay = await service(t);
  t.after(relay.release);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const instance = crypto.randomUUID();
  const poll = (action, body) => relay.send(`${HOST}/mcp/link/${instance}/${action}`, {
    method: 'POST', headers: {Authorization: 'Bearer owner-token'}, body,
  });
  const complete = (id, result) => poll(`complete?id=${id}`, JSON.stringify(result));
  const done = {status: 200, body: '{}'};

  assert.equal((await poll('next')).status, 204);
  const object = relay.objects.get(instance);
  const first = ask(relay, instance);
  await until(() => object.pending.size === 1);
  const running = await (await poll('next')).json();

  now += 30_000;
  const second = ask(relay, instance);
  await until(() => object.pending.size === 2);
  const queued = await (await poll('next')).json();
  assert.notEqual(queued.id, running.id);

  assert.equal((await complete(queued.id, {offline: true})).status, 204);
  assert.match((await (await second).json()).error.message, /^This instance is offline since /);
  assert.equal(object.pending.size, 1);
  assert.match((await (await ask(relay, instance)).json()).error.message, /^This instance is offline since /);
  assert.equal((await complete(running.id, done)).status, 204);
  assert.equal((await first).status, 200);

  // Nothing in flight: an old poll means offline.
  assert.equal((await poll('next')).status, 204);
  now += 30_000;
  assert.match((await (await ask(relay, instance)).json()).error.message, /offline/);
});

test('reports why the link is not serving', async t => {
  const local = await project(t);
  assert.equal(state(local).state, 'failing');
  assert.match(state(local).reason, /not running/);
  assert.equal(state(local).url, null);
  assert.equal(status({env: local.env, root: local.root, platform: 'win32'}).state, 'idle');
  assert.match(status({env: local.env, root: path.join(local.root, 'absent'), platform: 'linux'}).reason, /Update the framework/);

  const cases = [
    ['idle', /Setup tab/, {token: async () => { throw Error('not_connected'); }}],
    ['failing', /could not be renewed/, {token: async () => { throw Error('access_denied'); }}],
    ['failing', /HTTP 403/, {transport: async () => new Response(null, {status: 403})}],
    ['failing', /unreachable/, {transport: async () => { throw Error('offline'); }}],
  ];
  for (const [expected, reason, options] of cases) {
    const controller = new AbortController();
    const done = run({env: local.env, root: local.root, socketPath: local.socketPath, signal: controller.signal,
      token: async () => 'owner-token', identity, platform: 'linux', idle: 10, ...options});
    await until(() => reason.test(state(local).reason));
    assert.equal(state(local).state, expected);
    controller.abort();
    await done;
  }
  await assert.rejects(run({env: {...local.env, FYSO_MCP_RELAY_SERVICE: 'http://mcp.example.test'}}), /HTTPS origin/);
});

test('the policy gives the relay credential the owner grants, and nothing without managed access', async t => {
  const local = await project(t);
  const controller = new AbortController();
  await run({env: local.env, root: local.root, signal: controller.signal, token: async () => 'owner-token', identity,
    platform: 'linux', transport: async () => { controller.abort(); return new Response(null, {status: 204}); }});
  const digest = JSON.parse(fs.readFileSync(path.join(local.env.FYSO_DATA, 'ext/biz/mcp-relay.json'))).digest;
  const granted = ['app:mcp', 'mcp:tool:fyso_status'];
  const options = {
    env: {...local.env, FYSO_BIZ_ACCESS_ORGANIZATION: 'acme'}, relay: true,
    profiles: {remote: async () => null}, owner: async () => 'owner-token',
    access: {identity, capabilities: async token => { assert.equal(token, 'owner-token'); return granted; }},
  };
  const check = (handler, operation, of = digest) => handler(
    Readable.from([Buffer.from(JSON.stringify({principal: {kind: 'delegated', extension: 'biz', digest: of}, ...operation}))]),
    {writeHead: code => ({end: () => code})});

  const policy = mcpPolicy(options);
  assert.equal(await check(policy, {method: 'authenticate'}), 204);
  assert.equal(await check(policy, {method: 'tools/call', tool: 'fyso_status'}), 204);
  assert.equal(await check(policy, {method: 'tools/call', tool: 'fyso_bot_run'}), 403);
  assert.equal(await check(policy, {method: 'authenticate'}, 'a'.repeat(64)), 403);
  assert.equal(await check(mcpPolicy({...options, relay: false}), {method: 'authenticate'}), 403);
  const unmanaged = mcpPolicy({...options, env: local.env});
  assert.equal(await check(unmanaged, {method: 'authenticate'}), 403);
  assert.equal(await check(unmanaged, {method: 'authenticate'}, 'a'.repeat(64)), 403);
  // Another account connected in Setup: the first one's credential is worth nothing with its grants.
  const switched = mcpPolicy({...options, owner: async () => 'other-token'});
  assert.equal(await check(switched, {method: 'authenticate'}), 403);
  assert.equal(await check(switched, {method: 'tools/call', tool: 'fyso_status'}), 403);
  const signedOut = mcpPolicy({...options, owner: async () => { throw Error('not_connected'); }});
  assert.equal(await check(signedOut, {method: 'authenticate'}), 503);
});
