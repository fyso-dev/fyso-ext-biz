const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {webLogin, openLogin, callback, enabled, restartOnWindows} = require('../extensions/biz/web-login.cjs');
const yaml = require('../extensions/biz/team.cjs').yamlModule();

const TINYAUTH = `# Native Tinyauth configuration. Project-owned.
auth:
  acls:
    policy: deny
apps:
  panel:
    users:
      allow: "admin"
  dagu:
    users:
      allow: "admin"
# Future OAuth/LDAP settings use Tinyauth's native format, without changing Caddy.
`;

function project(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-web-login-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'project/auth'), {recursive: true});
  fs.writeFileSync(path.join(root, 'project/auth/tinyauth.yaml'), TINYAUTH);
  const env = {FYSO_DATA: path.join(root, '.data'), FYSO_BIZ_ACCESS_ORGANIZATION: 'acme', FYSO_BIZ_URL: 'https://biz.test',
    FYSO_WEB_DOMAIN: 'demo.test', FYSO_HTTP_PORT: '6100', FYSO_PROJECT: 'demo', ...extra};
  fs.mkdirSync(env.FYSO_DATA, {recursive: true});
  return {root, env};
}

/** Biz's metadata and registration; every registration gets a new client. */
function biz() {
  const registered = [];
  const transport = async (url, init = {}) => {
    const reply = (status, body) => ({ok: status < 300, status, json: async () => body});
    if (url === 'https://biz.test/.well-known/oauth-authorization-server') {
      return reply(200, {authorization_endpoint: 'https://biz.test/oauth/authorize', token_endpoint: 'https://biz.test/oauth/token',
        registration_endpoint: 'https://biz.test/oauth/register', code_challenge_methods_supported: ['S256']});
    }
    if (url === 'https://biz.test/oauth/register' && init.method === 'POST') {
      registered.push(JSON.parse(init.body));
      return reply(201, {client_id: `client-${registered.length}`, client_secret: `secret-${registered.length}`});
    }
    return reply(404, null);
  };
  return {transport, registered};
}

/** sops, git and bash, recorded; sops keeps the values in memory and git sees changes until committed. */
function tools() {
  const secrets = {}, calls = [];
  let dirty = new Set();
  const run = (command, args, options = {}) => {
    calls.push([command, ...args].join(' '));
    if (command === 'sops' && args[0] === 'decrypt') return JSON.stringify(secrets);
    if (command === 'sops' && args[0] === 'set') {
      secrets[JSON.parse(args[3])[0]] = JSON.parse(options.input);
      dirty.add('secrets.enc.yaml');
      return '';
    }
    // The fake's work tree: whatever is added counts as changed until it is committed.
    if (command === 'git' && args[0] === 'add' && args.at(-1) !== 'secrets.enc.yaml') dirty.add(args.at(-1));
    if (command === 'git' && args[0] === 'status') return dirty.has(args.at(-1)) ? ` M ${args.at(-1)}\n` : '';
    if (command === 'git' && args[0] === 'diff') { if (dirty.has(args.at(-1))) throw Object.assign(Error('changes'), {status: 1}); return ''; }
    if (command === 'git' && args[0] === 'commit') { dirty.delete(args.at(-1)); return ''; }
    return '';
  };
  return {run, secrets, calls, touch: file => dirty.add(file)};
}

test('on only for Biz-managed access without panel publication', () => {
  assert.equal(enabled({FYSO_BIZ_ACCESS_ORGANIZATION: 'acme'}), true);
  assert.equal(enabled({}), false);
  assert.equal(enabled({FYSO_BIZ_ACCESS_ORGANIZATION: 'acme', FYSO_PUBLICATION_SERVICE: 'https://publish.test'}), false);
});

test("the callback is the login's own address for the provider, with the port only over HTTP", () => {
  assert.equal(callback({FYSO_WEB_DOMAIN: 'demo.test', FYSO_HTTP_PORT: '6100'}), 'http://auth.demo.test:6100/api/oauth/callback/fyso-biz');
  assert.equal(callback({FYSO_WEB_DOMAIN: 'demo.test', FYSO_HTTP_PORT: '6100', FYSO_WEB_SCHEME: 'https'}), 'https://auth.demo.test/api/oauth/callback/fyso-biz');
  assert.throws(() => callback({}), /project environment required/);
});

test('registers a confidential client for the callback, keeps it encrypted, opens the login and reloads it once', async t => {
  const {root, env} = project(t);
  const {transport, registered} = biz(), sh = tools();
  const result = await webLogin({env, root, transport, run: sh.run, yaml})();
  assert.deepEqual(result, {enabled: true, registered: true, opened: true});
  assert.deepEqual(registered, [{client_name: 'Fyso demo', redirect_uris: ['http://auth.demo.test:6100/api/oauth/callback/fyso-biz'],
    grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_basic'}]);
  assert.deepEqual(sh.secrets, {FYSO_AUTH_BIZ_LOGIN_CLIENT_ID: 'client-1', FYSO_AUTH_BIZ_LOGIN_SECRET: 'secret-1'});
  // The values go through stdin, never the command line.
  assert.ok(sh.calls.every(call => !call.includes('secret-1')));
  assert.ok(sh.calls.includes('git commit -q -m biz: sign in to this environment with Fyso Business -- secrets.enc.yaml'));
  assert.ok(sh.calls.includes('git commit -q -m biz: let people of the organization sign in with Fyso Business -- project/auth/tinyauth.yaml'));
  assert.equal(sh.calls.filter(call => call.includes('restart web-auth')).length, 1);
  const rules = yaml.parse(fs.readFileSync(path.join(root, 'project/auth/tinyauth.yaml'), 'utf8'));
  assert.deepEqual(rules.apps.panel, {users: {allow: 'admin'}, oauth: {whitelist: '/.+/', groups: 'acme'}});
  assert.deepEqual(rules.apps.dagu.oauth, {whitelist: '/.+/', groups: 'acme'});
  assert.equal(rules.oauth.autoRedirect, 'fyso-biz');
  assert.match(fs.readFileSync(path.join(root, 'project/auth/tinyauth.yaml'), 'utf8'), /^# Native Tinyauth configuration/);
  const record = JSON.parse(fs.readFileSync(path.join(env.FYSO_DATA, 'ext/biz/web-login-client.json'), 'utf8'));
  assert.deepEqual(record, {origin: 'https://biz.test', redirectUri: 'http://auth.demo.test:6100/api/oauth/callback/fyso-biz', clientId: 'client-1'});

  // Run again: nothing to register, nothing to open, no restart.
  const again = await webLogin({env, root, transport, run: sh.run, yaml})();
  assert.deepEqual(again, {enabled: true, registered: false, opened: false});
  assert.equal(registered.length, 1);
  assert.equal(sh.calls.filter(call => call.includes('restart web-auth')).length, 1);

  // A new address (another port or domain) needs a client of its own.
  const moved = await webLogin({env: {...env, FYSO_HTTP_PORT: '6200'}, root, transport, run: sh.run, yaml})();
  assert.equal(moved.registered, true);
  assert.equal(registered[1].redirect_uris[0], 'http://auth.demo.test:6200/api/oauth/callback/fyso-biz');
  assert.equal(sh.secrets.FYSO_AUTH_BIZ_LOGIN_SECRET, 'secret-2');
});

test("keeps the project's own login rules and pending edits", async t => {
  const own = `apps:\n  panel:\n    oauth:\n      whitelist: "ana@example.com"\noauth:\n  autoRedirect: none\n`;
  assert.equal(openLogin(own, 'acme', yaml), null);
  const {root, env} = project(t);
  const sh = tools();
  sh.touch('project/auth/tinyauth.yaml');
  await assert.rejects(webLogin({env, root, transport: biz().transport, run: sh.run, yaml})(), /pending_login_rules/);
});

test("adds the client to secrets the framework left pending, without committing that change for the person", async t => {
  const {root, env} = project(t);
  const sh = tools(), logged = [];
  sh.touch('secrets.enc.yaml');
  const result = await webLogin({env, root, transport: biz().transport, run: sh.run, yaml, log: line => logged.push(line)})();
  assert.equal(result.registered, true);
  assert.deepEqual(Object.keys(sh.secrets), ['FYSO_AUTH_BIZ_LOGIN_CLIENT_ID', 'FYSO_AUTH_BIZ_LOGIN_SECRET']);
  assert.ok(!sh.calls.some(call => call.startsWith('git commit') && call.endsWith('secrets.enc.yaml')));
  assert.match(logged.join('\n'), /commit that file/);
});

test('a failed registration stores nothing and keeps the password login', async t => {
  const {root, env} = project(t);
  const sh = tools();
  const refusing = async url => url.endsWith('/register') ? {ok: false, status: 400, json: async () => ({error: 'invalid_redirect_uri'})} : biz().transport(url);
  await assert.rejects(webLogin({env, root, transport: refusing, run: sh.run, yaml})(), /registration_failed/);
  assert.deepEqual(sh.secrets, {});
  assert.equal(fs.readFileSync(path.join(root, 'project/auth/tinyauth.yaml'), 'utf8'), TINYAUTH);
  await assert.rejects(webLogin({env, root, transport: async () => { throw Error('offline'); }, run: sh.run, yaml})(), /connection_failed/);
});

test('does nothing without Biz-managed access', async t => {
  const {root, env} = project(t, {FYSO_BIZ_ACCESS_ORGANIZATION: ''});
  const sh = tools();
  assert.deepEqual(await webLogin({env, root, transport: biz().transport, run: sh.run, yaml})(), {enabled: false});
  assert.deepEqual(sh.calls, []);
});

test("native Windows restarts the login through the supervisor's authenticated loopback, never through Bash", async t => {
  const {root, env} = project(t);
  const {transport} = biz(), sh = tools();
  let restarts = 0;
  const result = await webLogin({env, root, transport, run: sh.run, yaml, platform: 'win32', restartWindows: async () => (restarts++, true)})();
  assert.deepEqual(result, {enabled: true, registered: true, opened: true});
  assert.equal(restarts, 1);
  assert.ok(sh.calls.every(call => !call.startsWith('bash ')));
  // The request itself: the supervisor's port and token from the project's state, process-compose's restart route.
  const asked = [];
  const request = async (url, init) => (asked.push([url, init.method, init.headers['X-PC-Token-Key']]), {ok: true, status: 200});
  assert.equal(await restartOnWindows(env, request), false, 'no supervisor: nothing to restart');
  const state = path.join(env.FYSO_DATA, 'windows-supervisor');
  fs.mkdirSync(state, {recursive: true});
  fs.writeFileSync(path.join(state, 'port'), '41234');
  fs.writeFileSync(path.join(state, 'token'), 'abc123');
  assert.equal(await restartOnWindows(env, request), true);
  assert.deepEqual(asked, [['http://127.0.0.1:41234/process/restart/web-auth', 'POST', 'abc123']]);
  await assert.rejects(restartOnWindows(env, async () => ({ok: false, status: 500})), /answered 500/);
});
