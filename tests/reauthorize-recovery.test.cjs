// Biz answers an agent grant with `reauthorize_required` (401/403): the error says how to authorize again, and the
// reauthorization can be completed with no manual step in the installed project. docs/biz-67-reauthorize-recovery.md.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs'), path = require('node:path');
const {execFile} = require('node:child_process');
const {serveBiz, fakeBiz, tempProject} = require('./helpers/index.cjs');
const {server} = require('../extensions/biz/gateway.cjs');
const {store} = require('../extensions/biz/auth.cjs');
const {projectAccess} = require('../extensions/biz/project-access.cjs');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {failureOf} = require('../extensions/biz/biz.cjs');

const BIZ_CLI = path.join(__dirname, '../extensions/biz/biz.cjs');
const LOGIN = 'https://biz.demo.test/login';
const SIGN_IN = 'https://panel.demo.test/api/ext/biz/profile/sign-in?error=reauthorize_required';

/** A project whose agent grant Biz refuses with `reauthorize_required`, against a fake Biz on loopback HTTP. */
async function expired(t, {status = 401, ...options} = {}) {
  const biz = await serveBiz();
  t.after(() => biz.close());
  const project = tempProject(t, {bizUrl: biz.url, ...options});
  project.writeAgentGrant({accessToken: 'agent-old', refreshToken: 'refresh-old'});
  biz.expire('agent-old');
  biz.reauthorizeStatus = status;
  return {biz, project};
}

/** `node extensions/biz/biz.cjs <args>` as the mise tasks run it: the project's environment (or `env`), its own process. */
function cli(project, ...args) {
  const env = args.at(-1)?.env;
  if (env) args.pop();
  return new Promise(resolve => execFile(process.execPath, [BIZ_CLI, ...args], {env: {PATH: process.env.PATH, ...(env ?? project.env)}, encoding: 'utf8'},
    (error, stdout, stderr) => resolve({status: error ? error.code : 0, stdout, stderr, lines: stderr.trim().split('\n')})));
}

/** The project's login gateway on loopback; what the person's browser does after Biz's consent is `consent`. */
async function gateway(t, project) {
  const login = server({env: project.env, auth: store({env: project.env})});
  await new Promise(resolve => login.listen(0, '127.0.0.1', resolve));
  t.after(() => login.close());
  const base = `http://127.0.0.1:${login.address().port}`;
  return {
    /** GET /login, the person's consent at Biz, then Biz's redirect back to GET /callback. Resolves to the callback's answer. */
    async reauthorize(biz) {
      const start = await fetch(`${base}/login`, {redirect: 'manual'});
      assert.equal(start.status, 302);
      const back = new URL(biz.consent(start.headers.get('location')));
      return fetch(`${base}/callback${back.search}`, {redirect: 'manual', headers: {cookie: start.headers.get('set-cookie').split(';')[0]}});
    },
  };
}

/** The policy decision for the agent login (`biz.<domain>/login`), for a person whose panel session is `session()`. */
function loginPolicy(project, biz, session) {
  const handler = projectPolicy({env: project.env, root: project.root, profiles: {forUser: () => session()},
    access: projectAccess({env: project.env, transport: biz.fetch, root: project.root})});
  return async (pathname = '/login', method = 'GET') => {
    const answer = {};
    await handler({headers: {'remote-user': 'ana', 'x-fyso-policy-host': `biz.${project.env.FYSO_WEB_DOMAIN}`, 'x-fyso-policy-path': pathname, 'x-forwarded-method': method}},
      {writeHead(status, headers) { Object.assign(answer, {status, location: headers?.Location}); return {end() {}}; }});
    return answer;
  };
}

/** Every file of the project with its digest, to compare what a recovery left alone. */
function snapshot(root, skip = []) {
  const files = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const file = path.join(dir, entry.name), relative = path.relative(root, file).split(path.sep).join('/');
      if (entry.isDirectory()) walk(file);
      else if (!skip.includes(relative)) files[relative] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  };
  walk(root);
  return files;
}

test('regression: a grant Biz asks to reauthorize is replaced by the sign-in and the project works again with no manual step', async t => {
  const {biz, project} = await expired(t);
  // The person's panel session is the one Biz also asks to authorize again; later it is the fresh one.
  let session = {accessToken: 'profile-old'};
  biz.person('profile-old', {scenario: 'reauthorize'}).person('profile-new', {scenario: 'admin'});
  const policy = loginPolicy(project, biz, () => session);
  const web = await gateway(t, project);
  const installed = snapshot(project.root);

  // 1. The command fails and says where to authorize again.
  const before = await cli(project, 'check');
  assert.equal(before.status, 1);
  assert.equal(before.lines[0], 'Fyso Biz: access_denied (reauthorize_required)');
  assert.ok(before.lines.slice(1).join('\n').includes(LOGIN), before.stderr);

  // 2. That address is not a dead end: while the panel session is also expired, it leads to the panel's sign-in.
  assert.deepEqual(await policy('/login'), {status: 303, location: SIGN_IN}, 'base: 403, no way to reauthorize');
  session = {accessToken: 'profile-new'};
  assert.equal((await policy('/login')).status, 204);

  // 3. The consent at Biz and the callback store the new credential in place of the old one.
  const callback = await web.reauthorize(biz);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), 'https://panel.demo.test/#/extensions/biz/overview');
  const grant = project.readAgentGrant();
  assert.match(grant.accessToken, /^access-\d+$/);
  assert.match(grant.refreshToken, /^refresh-\d+$/);
  assert.notEqual(grant.accessToken, 'agent-old');
  assert.equal(JSON.stringify(grant).includes('agent-old') || JSON.stringify(grant).includes('refresh-old'), false, 'nothing of the old grant is kept');

  // 4. The same commands work again, and the project's files were not touched except for the grant and the client the login registers.
  const check = await cli(project, 'check');
  assert.deepEqual([check.status, JSON.parse(check.stdout), check.stderr], [0, {ok: true, toolCount: 2}, '']);
  const context = await cli(project);
  assert.equal(context.status, 0, context.stderr);
  assert.equal(JSON.parse(context.stdout).organization, 'acme');
  const after = snapshot(project.root);
  assert.deepEqual(Object.keys(after).filter(file => after[file] !== installed[file]).sort(), ['.data/ext/biz/client.json', '.data/ext/biz/oauth.json']);
});

test('the agent login only offers the panel sign-in to a session Biz asks to reauthorize, and opens nothing else', async t => {
  const {biz, project} = await expired(t);
  biz.person('profile-old', {scenario: 'reauthorize'}).person('frozen', {scenario: 'frozen'}).person('member', {scenario: 'member'});
  let token = 'profile-old';
  const policy = loginPolicy(project, biz, () => ({accessToken: token}));
  assert.deepEqual(await policy('/login'), {status: 303, location: SIGN_IN});
  assert.equal((await policy('/login', 'POST')).status, 403, 'only a navigation to /login');
  assert.equal((await policy('/callback')).status, 403, 'the callback is never opened to an expired session');
  assert.equal((await policy('/')).status, 403);
  // Neither a frozen person nor a member without the agent connection is sent to sign in again: they are refused as before.
  token = 'frozen';
  assert.equal((await policy('/login')).status, 403);
  token = 'member';
  assert.equal((await policy('/login')).status, 403);
});

test('the context read ends with an actionable error that names reauthorize_required and the login address', async t => {
  for (const status of [401, 403]) {
    const {project} = await expired(t, {status});
    const read = await cli(project);
    assert.equal(read.status, 1, `${status}`);
    assert.equal(read.lines[0], 'Fyso Biz: access_denied (reauthorize_required)');
    assert.match(read.lines.slice(1).join('\n'), /authorize again/i);
    assert.ok(read.lines.slice(1).join('\n').includes(LOGIN), read.stderr);
    assert.doesNotMatch(read.stderr, /operation_failed/);
    assert.equal(read.stdout, '');
  }
});

test('biz:check with an expired authorization still exits 1 with its code, and says how to reauthorize', async t => {
  for (const status of [401, 403]) {
    const {project} = await expired(t, {status});
    const check = await cli(project, 'check');
    assert.equal(check.status, 1, `${status}`);
    assert.equal(check.lines[0], 'Fyso Biz: access_denied (reauthorize_required)');
    assert.ok(check.lines.slice(1).join('\n').includes(LOGIN), check.stderr);
    assert.equal(check.stdout, '');
  }
  // Without a gateway address the hint points at the panel's Biz page instead of inventing an address.
  const {project} = await expired(t);
  const bare = await cli(project, 'check', {env: {FYSO_DATA: project.env.FYSO_DATA, FYSO_BIZ_URL: project.env.FYSO_BIZ_URL}});
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /^Fyso Biz: access_denied \(reauthorize_required\)\n.*Biz page/);
});

test('a personal token is not sent to the login: the project connection is not the one that expired', async t => {
  const {biz, project} = await expired(t);
  biz.expire('fyb_expired');
  const token = await cli(project, 'check', {env: {...project.env, BOT_FYSO_BIZ_TOKEN: 'fyb_expired'}});
  assert.equal(token.status, 1);
  assert.equal(token.stderr.split('\n')[0], 'Fyso Biz: access_denied (reauthorize_required)');
  assert.doesNotMatch(token.stderr, /biz\.demo\.test\/login/);
});

test('recovery keeps the installed configuration and the managed teams and agents', async t => {
  const {biz, project} = await expired(t);
  project.writeFile('.copier-answers.ext-biz.yml', `_src_path: gh:x/biz\nbiz_url: ${biz.url}\nbiz_access_organization: acme # gitleaks:allow\nbiz_access_project: ''\n`);
  project.writeFile('.config/mise/conf.d/ext-biz.toml', `[env]\nFYSO_BIZ_URL = "${biz.url}"\nFYSO_BIZ_ACCESS_ORGANIZATION = "acme"\nFYSO_BIZ_ACCESS_PROJECT = "installation"\n`);
  project.writeFile('project/bots/biz/ventas/souls/vendedor.md', '# Vendedor\n');
  project.writeFile('project/bots/biz/ventas/source.json', {team: 'e1', version: 3});
  project.writeState({connected: true, version: 'v2', etag: 'e1', organization: 'acme', project: 'installation'});
  project.writeProfileGrant();
  const status = await cli(project, 'status');
  const installed = snapshot(project.root, ['.data/ext/biz/oauth.json', '.data/ext/biz/client.json']);
  const teams = require('../extensions/biz/teams-sync.cjs').links(project.root);

  const callback = await (await gateway(t, project)).reauthorize(biz);
  assert.equal(callback.status, 302);

  assert.deepEqual(snapshot(project.root, ['.data/ext/biz/oauth.json', '.data/ext/biz/client.json']), installed,
    'answers, mise conf.d, team and bots, setup state and the panel session grant are untouched');
  assert.deepEqual(require('../extensions/biz/teams-sync.cjs').links(project.root), teams);
  assert.deepEqual(JSON.parse((await cli(project, 'status')).stdout), {...JSON.parse(status.stdout), connectedAt: project.readAgentGrant().connectedAt});
  assert.equal(project.readProfileGrant().accessToken, 'profile-token', 'the person\'s panel grant is not the agent grant');
});

test('other errors keep their codes and get no reauthorization hint', async t => {
  const {biz, project} = await expired(t);
  project.writeAgentGrant({accessToken: 'agent-fine'});
  const same = async (spec, expected) => {
    biz.clear().always('mcp', spec);
    const check = await cli(project, 'check');
    assert.equal(check.status, 1);
    assert.equal(check.lines[0], expected);
    assert.equal(check.lines.length, 1, check.stderr);
  };
  await same(fakeBiz.reply(503, {error: 'unavailable'}), 'Fyso Biz: remote_unavailable (unavailable)');
  await same(fakeBiz.networkError(), 'Fyso Biz: connection_failed');
  await same(fakeBiz.http(403), 'Fyso Biz: access_denied (access_denied)');
  await same(fakeBiz.http(401), 'Fyso Biz: access_denied (invalid_token)');
  await same(fakeBiz.http(403, {error: 'acceso_denegado'}), 'Fyso Biz: acceso_denegado');
  await same(fakeBiz.ok('not json'), 'Fyso Biz: invalid_response');
  // The same classification, without a process.
  assert.deepEqual(failureOf(Object.assign(Error('remote_unavailable'), {status: 503})), {code: 'remote_unavailable', detail: ''});
  assert.deepEqual(failureOf(Object.assign(Error('access_denied'), {status: 403, bizCode: 'access_denied'})), {code: 'access_denied', detail: ' (access_denied)'});
  assert.deepEqual(failureOf(Object.assign(Error('weird'), {status: 502})), {code: 'biz_http_error', detail: ' (HTTP 502)'});
  assert.equal(failureOf(Error('something else')).code, 'operation_failed');
});
