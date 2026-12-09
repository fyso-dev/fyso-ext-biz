const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {harness} = require('./helpers/index.cjs');
const {expandCapabilities, inventoryOf} = require('../extensions/biz/department-capabilities.cjs');

const env = {
  FYSO_WEB_DOMAIN: 'project.test',
  FYSO_BIZ_ACCESS_ORGANIZATION: 'acme',
  FYSO_BIZ_ACCESS_PROJECT: 'project-id',
};

function check(handler, path, {host = 'panel.project.test', method = 'GET', user = 'ana'} = {}) {
  const req = {headers: {
    'remote-user': user, 'x-fyso-policy-host': host, 'x-fyso-policy-path': path, 'x-forwarded-method': method,
  }};
  return handler(req, {writeHead: status => ({end: () => status})});
}

test('requires both panel and route permissions for a protected request', async () => {
  const calls = [];
  const permissions = new Set(['app:panel', 'action:bots:list']);
  const handler = projectPolicy({
    env, profiles: {current: () => ({accessToken: 'person'})},
    access: {capabilities: async token => {
      calls.push(token);
      assert.equal(token, 'person');
      return [...permissions];
    }},
  });
  assert.equal(await check(handler, '/api/omb/bots'), 204);
  assert.deepEqual(calls, ['person']);
  permissions.delete('action:bots:list');
  assert.equal(await check(handler, '/api/omb/bots'), 403);
  assert.equal(await check(handler, '/api/omb/bots', {method: 'POST'}), 403);
});

test('keeps sign-in routes reachable and denies native hosts and unmapped operations', async () => {
  const handler = projectPolicy({env, profiles: {current: () => null}});
  assert.equal(await check(handler, '/'), 303);
  assert.equal(await check(handler, '/api/ext/biz/profile/sign-in'), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/login', {method: 'POST'}), 204);
  // The automatic login the policy redirects to: a navigation, so GET must be reachable without a session.
  assert.equal(await check(handler, '/api/ext/biz/profile/login'), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/login', {method: 'PUT'}), 403);
  assert.equal(await check(handler, '/api/ext/biz/profile/handoff', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/handoff/claim', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/handoff'), 403);
  assert.equal(await check(handler, '/extensions/biz/oauth/callback'), 204);
  assert.equal(await check(handler, '/assets/../config/team.yaml'), 403);
  assert.equal(await check(handler, '/api/agent/remote', {method: 'POST'}), 403);
  assert.equal(await check(handler, '/', {host: 'dagu.project.test'}), 403);
  assert.equal(await check(handler, '/api/omb/bots'), 403);
});

test('signs in at the navigation path the framework serves outside /api/, and the API path on an older framework', async () => {
  // Firefox labels the redirect from / cross-site, and the gateway refuses cross-site /api/* (access API 2 adds the route).
  const redirect = async (root, host = 'panel.project.test') => {
    const out = [];
    const handler = projectPolicy({env: {...env, FYSO_HTTP_PORT: '8080'}, root, profiles: {current: () => null, forUser: () => null}});
    await handler({headers: {'remote-user': 'ana', 'x-fyso-policy-host': host, 'x-fyso-policy-path': '/', 'x-forwarded-method': 'GET'}},
      {writeHead: (status, headers) => { out.push(status, headers.Location); return {end() {}}; }});
    return out;
  };
  const root = projectRoot();
  // The 303 goes straight to the automatic login (no page to click); the app host asks to come back to itself.
  assert.deepEqual(await redirect(root), [303, '/api/ext/biz/profile/login']);
  fs.mkdirSync(path.join(root, 'framework/panel'), {recursive: true});
  fs.writeFileSync(path.join(root, 'framework/panel/access-api.json'), '{"version":1}\n');
  assert.deepEqual(await redirect(root), [303, '/api/ext/biz/profile/login']);
  fs.writeFileSync(path.join(root, 'framework/panel/access-api.json'), '{"version":2}\n');
  assert.deepEqual(await redirect(root), [303, '/extensions/biz/sign-in?auto=1']);
  const back = encodeURIComponent('http://omb.project.test:8080/');
  assert.deepEqual(await redirect(root, 'omb.project.test'), [303, `http://panel.project.test:8080/extensions/biz/sign-in?auto=1&return_to=${back}`]);

  const handler = projectPolicy({env, root, profiles: {current: () => null}});
  assert.equal(await check(handler, '/extensions/biz/sign-in'), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/sign-in'), 204);
  assert.equal(await check(handler, '/extensions/biz/sign-in', {method: 'POST'}), 403);
});

test('the publish preview is a profile-session route: POST only, nothing else is opened', async () => {
  const handler = projectPolicy({env, profiles: {current: () => null}});
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-preview', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-preview'), 403);
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-preview', {method: 'POST', host: 'dagu.project.test'}), 403);
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-previews', {method: 'POST'}), 403);
});

test('the Caddy snippet lets the profile cookie reach the extension\'s own routes (the API\'s department scope reads it) and no other upstream', () => {
  const caddy = fs.readFileSync(path.join(__dirname, '../extensions/biz/{{ \'authorize.caddy\' if biz_access_organization else \'\' }}.slotjinja'), 'utf8');
  // The policy (forward_auth) reads the cookie first; only then is it stripped, from everything but these paths.
  assert.ok(caddy.indexOf('forward_auth') < caddy.indexOf('@bizStripProfileCookie'));
  const kept = /^@bizStripProfileCookie not path (.+)$/m.exec(caddy)[1].split(/\s+/);
  assert.deepEqual(kept, ['/api/panel-access', '/extensions/biz/oauth/callback', '/api/ext/biz/*']);
  assert.match(caddy, /^request_header @bizStripProfileCookie Cookie /m);
});

test('returns an unavailable decision without granting access', async () => {
  const handler = projectPolicy({
    env, profiles: {current: () => ({accessToken: 'person'})},
    access: {capabilities: async () => { throw Error('unavailable'); }},
  });
  assert.equal(await check(handler, '/api/omb/bots'), 503);
});

test('separates workflow metadata, execution, outputs, and extension actions', async () => {
  const permissions = new Set([
    'app:panel', 'workflow:invoice:read', 'workflow:invoice:run',
    'page:extension:reports', 'action:extension:reports:get:status',
  ]);
  const handler = projectPolicy({
    env, profiles: {current: () => ({accessToken: 'person'})},
    access: {capabilities: async () => [...permissions]},
  });
  assert.equal(await check(handler, '/'), 204);
  assert.equal(await check(handler, '/config/project.json'), 204);
  assert.equal(await check(handler, '/config/team.yaml'), 403);
  assert.equal(await check(handler, '/api/dagu/dags/invoice'), 204);
  assert.equal(await check(handler, '/api/dagu/dags/invoice/enqueue', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/dagu/dags/payroll/enqueue', {method: 'POST'}), 403);
  assert.equal(await check(handler, '/api/dagu/dags/invoice', {method: 'PATCH'}), 403);
  assert.equal(await check(handler, '/api/dagu/dag-runs/invoice/run_1/outputs'), 403);
  assert.equal(await check(handler, '/extensions/reports/panel/index.html'), 204);
  assert.equal(await check(handler, '/extensions/other/panel/index.html'), 403);
  assert.equal(await check(handler, '/api/ext/reports/status'), 204);
  assert.equal(await check(handler, '/api/ext/reports/status', {method: 'POST'}), 403);
  permissions.delete('app:panel');
  assert.equal(await check(handler, '/'), 403);
  assert.equal(await check(handler, '/api/dagu/dags/invoice'), 403);
});

test('panel members can load the Marketplace catalog with only panel access', async () => {
  let session = {accessToken: 'person'};
  let capabilities = ['app:panel'];
  let frozen = false;
  const handler = projectPolicy({
    env, profiles: {current: () => session},
    access: {report: async () => ({capabilities, frozen})},
  });
  const start = '/api/dagu/dags/fyso-ext-catalog/start';
  const run = '/api/dagu/dag-runs/fyso-ext-catalog/run_1';
  const post = {method: 'POST'};
  assert.equal(await check(handler, start, post), 204);
  assert.equal(await check(handler, '/api/dagu/dags/fyso-ext-catalog/dag-runs'), 204);
  assert.equal(await check(handler, run), 204);
  assert.equal(await check(handler, `${run}/outputs`), 204);
  for (const workflow of ['fyso-ext-install', 'fyso-ext-remove', 'fyso-ext-catalog-copy']) {
    assert.equal(await check(handler, `/api/dagu/dags/${workflow}/start`, post), 403);
    assert.equal(await check(handler, `/api/dagu/dag-runs/${workflow}/run_1/outputs`), 403);
  }
  assert.equal(await check(handler, '/api/dagu/dags/fyso-ext-catalog/enqueue', post), 403);
  assert.equal(await check(handler, run, post), 403);
  frozen = true;
  assert.equal(await check(handler, start, post), 403);
  frozen = false;
  capabilities = [];
  assert.equal(await check(handler, start, post), 403);
  assert.equal(await check(handler, run), 403);
  session = null;
  assert.equal(await check(handler, start, post), 403);
});

test('revokes the linked session before forwarding native web logout', async () => {
  const revocations = [];
  const handler = projectPolicy({env, profiles: {
    current: () => null,
    revoke: request => revocations.push(request.headers['remote-user']),
  }});
  assert.equal(await check(handler, '/api/session/logout'), 403);
  assert.equal(await check(handler, '/api/session/logout', {method: 'POST'}), 204);
  assert.deepEqual(revocations, ['ana']);
});

test('connector read, OAuth, probe and definition writes use different permissions', async () => {
  const permissions = new Set(['app:panel', 'action:connectors:read', 'action:connectors:test']);
  const handler = projectPolicy({
    env, profiles: {current: () => ({accessToken: 'person'})},
    access: {capabilities: async () => [...permissions]},
  });
  assert.equal(await check(handler, '/api/omb/connectors/catalog'), 204);
  assert.equal(await check(handler, '/api/omb/mcp/servers/demo/test', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/omb/connectors/sheets/authorize', {method: 'POST'}), 403);
  assert.equal(await check(handler, '/api/connectors/mcp/demo', {method: 'DELETE'}), 403);
  permissions.add('action:connectors:manage');
  assert.equal(await check(handler, '/api/connectors/mcp/demo', {method: 'DELETE'}), 204);
  assert.equal(await check(handler, '/api/omb/mcp/servers/demo/test/633151c4-db73-4ee9-87bf-554d327e8091', {method: 'POST'}), 403);
});

test('human-requests: answering a task needs the workflow run permission, the wiki its own', async () => {
  const permissions = new Set(['app:panel', 'workflow:ext-human-requests-request:run', 'action:wiki:read']);
  const handler = projectPolicy({
    env, profiles: {current: () => ({accessToken: 'person'})},
    access: {capabilities: async () => [...permissions]},
  });
  const runPath = '/api/dagu/dag-runs/ext-human-requests-request/run_1/human-tasks';
  assert.equal(await check(handler, `${runPath}/ask/complete`, {method: 'POST'}), 204);
  assert.equal(await check(handler, `${runPath}/ask/push-back`, {method: 'POST'}), 204);
  assert.equal(await check(handler, `${runPath}/resume`, {method: 'POST'}), 204);
  assert.equal(await check(handler, `${runPath}/ask/complete`), 403);
  assert.equal(await check(handler, `${runPath}/ask/delete`, {method: 'POST'}), 403);
  assert.equal(await check(handler, '/api/dagu/dag-runs/other/run_1/human-tasks/ask/complete', {method: 'POST'}), 403);

  assert.equal(await check(handler, '/api/dagu/wiki'), 204);
  assert.equal(await check(handler, '/api/dagu/wiki/page'), 204);
  assert.equal(await check(handler, '/api/dagu/wiki', {method: 'POST'}), 403);
  assert.equal(await check(handler, '/api/dagu/wiki/page', {method: 'PATCH'}), 403);
  permissions.add('action:wiki:write');
  assert.equal(await check(handler, '/api/dagu/wiki', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/dagu/wiki/page', {method: 'DELETE'}), 204);
  assert.equal(await check(handler, '/api/dagu/wiki/other'), 403);
});

test('works with the organization alone and narrows connector management by the framework policy', async () => {
  const organizationOnly = {FYSO_WEB_DOMAIN: 'project.test', FYSO_BIZ_ACCESS_ORGANIZATION: 'acme'};
  let report = {capabilities: ['app:panel', 'action:connectors:manage'], admin: false, departments: [], policy: null};
  const handler = projectPolicy({env: organizationOnly, profiles: {current: () => ({accessToken: 'person'})},
    access: {report: async () => report}});
  const add = () => check(handler, '/api/connectors/mcp', {method: 'POST'});
  // A Biz that sends no policy: the action capability decides, as before.
  assert.equal(await add(), 204);
  // With a policy, the framework capability is required too.
  report = {...report, policy: {preset: 'cuidado'}};
  assert.equal(await add(), 403);
  report = {...report, capabilities: [...report.capabilities, 'framework:mcp_servers:catalog']};
  assert.equal(await add(), 204);
  // Unconfigured stays open.
  assert.equal(await check(projectPolicy({env: {FYSO_WEB_DOMAIN: 'project.test'}, profiles: {}}), '/'), 204);
});

// Other hosts of the project (omb., dagu., docs., biz.): the profile cookie is host-only on the panel,
// so the session comes from the gateway's Remote-User.
function projectRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-hosts-'));
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true}); fs.writeFileSync(path.join(root, file), text); };
  write('framework/apps/omb.yaml', 'id: omb\nname: Chat\n');
  write('framework/apps/dagu.yaml', 'id: dagu\nname: Automations\n');
  write('extensions/silverbullet/app.yaml', 'id: silverbullet\nurl: http://docs.${FYSO_WEB_DOMAIN}:${FYSO_HTTP_PORT}\n');
  write('extensions/hub/app.yaml', 'id: hub\nurl: "https://portal.example.com/"\n');
  write('extensions/biz/app.yaml', 'id: biz\nurl: /#/extensions/biz/overview\n');
  write('project/apps/crm/app.yaml', 'id: crm\nurl: "http://crm.${FYSO_WEB_DOMAIN}"\n');
  write('project/apps/sneaky/app.yaml', 'id: sneaky\nurl: http://omb.${FYSO_WEB_DOMAIN}\n');
  write('.copier-answers.ext-silverbullet.yml', '_commit: x\n');
  return root;
}

function hostPolicy({report, session = {accessToken: 'person'}, users = []} = {}) {
  const lookups = [];
  const handler = projectPolicy({
    env: {...env, FYSO_HTTP_PORT: '8080'}, root: projectRoot(),
    profiles: {current: () => { throw Error('the cookie session is for the panel'); },
      forUser: user => { lookups.push(user); return session; }},
    access: {report: async () => (typeof report === 'function' ? report() : report)},
  });
  return {handler, lookups};
}

const departmentReport = levels => expandCapabilities({
  capabilities: ['app:panel'], admin: levels === 'admin',
  departments: levels === 'admin' ? [] : [{id: 'd', name: 'D', role: {id: 'r', name: 'R', levels}, teams: []}],
  policy: null,
}, {inventory: inventoryOf(projectRoot())});

test('omb. and dagu.: an admin is allowed, a member without the app capability is not', async () => {
  const admin = hostPolicy({report: departmentReport('admin')});
  assert.equal(await check(admin.handler, '/', {host: 'omb.project.test'}), 204);
  assert.equal(await check(admin.handler, '/api/chat', {host: 'omb.project.test', method: 'POST'}), 204);
  assert.equal(await check(admin.handler, '/', {host: 'dagu.project.test'}), 204);
  assert.deepEqual(admin.lookups.slice(0, 1), ['ana']);

  const member = hostPolicy({report: departmentReport({objetivos: 0, agentes: 1, fuentes: 0})});
  assert.equal(await check(member.handler, '/', {host: 'omb.project.test'}), 403);
  assert.equal(await check(member.handler, '/', {host: 'dagu.project.test'}), 403);
});

test('app hosts need app:panel as well as the app capability, and wildcard grants count', async () => {
  const noPanel = hostPolicy({report: {capabilities: ['app:omb'], admin: false, departments: [], policy: null}});
  assert.equal(await check(noPanel.handler, '/', {host: 'omb.project.test'}), 403);
  const wildcard = hostPolicy({report: {capabilities: ['app:panel', 'app:*'], admin: false, departments: [], policy: null}});
  assert.equal(await check(wildcard.handler, '/', {host: 'omb.project.test'}), 204);
  assert.equal(await check(wildcard.handler, '/', {host: 'docs.project.test'}), 204);
});

test('app hosts without a live profile session: 403, and a sign-in redirect to the panel for /', async () => {
  const none = hostPolicy({session: null, report: departmentReport('admin')});
  assert.equal(await check(none.handler, '/api/x', {host: 'omb.project.test'}), 403);
  assert.equal(await check(none.handler, '/', {host: 'omb.project.test', method: 'POST'}), 403);
  assert.equal(await check(none.handler, '/', {host: 'omb.project.test'}), 303);
  const redirects = [];
  const handler = projectPolicy({env: {...env, FYSO_HTTP_PORT: '8080'}, root: projectRoot(), profiles: {forUser: () => null}});
  await handler({headers: {'remote-user': 'ana', 'x-fyso-policy-host': 'omb.project.test', 'x-fyso-policy-path': '/', 'x-forwarded-method': 'GET'}},
    {writeHead: (status, headers) => { redirects.push([status, headers.Location]); return {end() {}}; }});
  assert.deepEqual(redirects, [[303, `http://panel.project.test:8080/api/ext/biz/profile/login?return_to=${encodeURIComponent('http://omb.project.test:8080/')}`]]);
});

test('a frozen project allows reads on app hosts and refuses writes', async () => {
  const frozen = hostPolicy({report: {capabilities: [], frozen: true, admin: false, departments: [], policy: null}});
  assert.equal(await check(frozen.handler, '/', {host: 'omb.project.test'}), 204);
  assert.equal(await check(frozen.handler, '/api/chat', {host: 'omb.project.test', method: 'POST'}), 403);
  assert.equal(await check(frozen.handler, '/login', {host: 'biz.project.test'}), 403);
});

test('extension and project apps map their url host to app:<id>', async () => {
  const admin = hostPolicy({report: {capabilities: ['app:panel', 'app:silverbullet'], admin: false, departments: [], policy: null}});
  assert.equal(await check(admin.handler, '/page', {host: 'docs.project.test'}), 204);
  assert.equal(await check(admin.handler, '/', {host: 'crm.project.test'}), 403);
  assert.equal(await check(admin.handler, '/', {host: 'portal.project.test'}), 403);
  const crm = hostPolicy({report: {capabilities: ['app:panel', 'app:crm'], admin: false, departments: [], policy: null}});
  assert.equal(await check(crm.handler, '/', {host: 'crm.project.test'}), 204);
  assert.equal(await check(crm.handler, '/', {host: 'docs.project.test'}), 403);
  // An app file cannot take over a framework host.
  const sneaky = hostPolicy({report: {capabilities: ['app:panel', 'app:sneaky'], admin: false, departments: [], policy: null}});
  assert.equal(await check(sneaky.handler, '/', {host: 'omb.project.test'}), 403);
  // Members get the extension and project apps at agentes 1 (derived), not the framework ones.
  const member = hostPolicy({report: departmentReport({objetivos: 0, agentes: 1, fuentes: 0})});
  assert.equal(await check(member.handler, '/', {host: 'docs.project.test'}), 204);
});

test('biz. serves only the agent login routes, behind the Biz page', async () => {
  const person = hostPolicy({report: {capabilities: ['app:panel', 'page:extension:biz', 'action:biz:connect-agent'], admin: false, departments: [], policy: null}});
  assert.equal(await check(person.handler, '/login', {host: 'biz.project.test'}), 204);
  assert.equal(await check(person.handler, '/callback', {host: 'biz.project.test'}), 204);
  assert.equal(await check(person.handler, '/login', {host: 'biz.project.test', method: 'POST'}), 403);
  assert.equal(await check(person.handler, '/health', {host: 'biz.project.test'}), 403);
  assert.equal(await check(person.handler, '/', {host: 'biz.project.test'}), 403);
  const without = hostPolicy({report: {capabilities: ['app:panel'], admin: false, departments: [], policy: null}});
  assert.equal(await check(without.handler, '/login', {host: 'biz.project.test'}), 403);
  // The Biz page alone is not the agent's connection.
  const reader = hostPolicy({report: {capabilities: ['app:panel', 'page:extension:biz'], admin: false, departments: [], policy: null}});
  assert.equal(await check(reader.handler, '/login', {host: 'biz.project.test'}), 403);
  assert.equal(await check(reader.handler, '/callback', {host: 'biz.project.test'}), 403);
});

test('unknown hosts, foreign domains and unsafe paths are refused', async () => {
  const admin = hostPolicy({report: departmentReport('admin')});
  assert.equal(await check(admin.handler, '/', {host: 'nope.project.test'}), 403);
  assert.equal(await check(admin.handler, '/', {host: 'omb.evil.test'}), 403);
  assert.equal(await check(admin.handler, '/', {host: 'a.omb.project.test'}), 403);
  assert.equal(await check(admin.handler, '/', {host: 'project.test'}), 403);
  assert.equal(await check(admin.handler, '/', {host: 'auth.project.test'}), 403);
  assert.equal(await check(admin.handler, '/a/../b', {host: 'omb.project.test'}), 403);
  assert.equal(await check(admin.handler, '/a%2fb', {host: 'omb.project.test'}), 403);
  assert.equal(await check(admin.handler, '//x', {host: 'omb.project.test'}), 403);
  const unavailable = hostPolicy({report: () => { throw Error('down'); }});
  assert.equal(await check(unavailable.handler, '/', {host: 'omb.project.test'}), 503);
});

test('panel behavior is unchanged: it still uses the cookie session', async () => {
  const handler = projectPolicy({env, profiles: {current: () => ({accessToken: 'p'}), forUser: () => { throw Error('panel does not look up by user'); }},
    access: {capabilities: async () => ['app:panel', 'action:bots:list']}});
  assert.equal(await check(handler, '/api/omb/bots'), 204);
  assert.equal(await check(handler, '/api/omb/bots', {method: 'POST'}), 403);
});

function policyHarness(t) {
  const h = harness(t, {grant: false});
  h.project.writeFile('framework/apps/omb.yaml', 'id: omb\n');
  h.project.writeFile('framework/apps/dagu.yaml', 'id: dagu\n');
  h.project.writeFile('extensions/silverbullet/app.yaml', 'id: silverbullet\nurl: https://docs.${FYSO_WEB_DOMAIN}\n');
  const handler = projectPolicy({...h, now: h.clock.now, profiles: {
    current: req => ({accessToken: req.headers['remote-user']}),
    forUser: user => ({accessToken: user}),
  }});
  return {...h, handler};
}

test('host and path authorization by principal', async t => {
  const {handler, biz, env} = policyHarness(t);
  const principals = [
    ['admin', 'admin'],
    ['member with one department', 'member'],
    ['member with no departments', 'member', {departments: []}],
    ['no access (frozen by Biz)', 'noAccess'],
    ['frozen', 'frozen'],
    ['reauthorize_required', 'reauthorize'],
  ];
  for (const [name, scenario, overrides] of principals) biz.person(name, {scenario, ...overrides});

  // Status columns follow the principal order above.
  const routes = [
    ['panel', 'GET', '/',                               [204, 204, 204, 204, 204, 403]],
    ['panel', 'GET', '/api/omb/bots',                    [204, 204, 403, 204, 204, 403]],
    ['panel', 'POST', '/api/dagu/dags/invoice/start',     [204, 403, 403, 403, 403, 403]],
    ['omb', 'GET', '/',                                 [204, 403, 403, 204, 204, 403]],
    ['omb', 'POST', '/api/chat',                        [204, 403, 403, 403, 403, 403]],
    // Frozen people have no departments, so they are limited: the Dagu UI reads project-wide results.
    ['dagu', 'GET', '/',                                [204, 403, 403, 403, 403, 403]],
    ['docs', 'HEAD', '/guide',                          [204, 204, 403, 204, 204, 403]],
    // The agent's connection is the administrator's: members reach the Biz page but not the agent login.
    ['biz', 'GET', '/login',                            [204, 403, 403, 403, 403, 403]],
    ['biz', 'GET', '/callback',                         [204, 403, 403, 403, 403, 403]],
    ['biz', 'GET', '/',                                 [403, 403, 403, 403, 403, 403]],
    ['biz', 'GET', '/health',                           [403, 403, 403, 403, 403, 403]],
    ['biz', 'POST', '/login',                           [403, 403, 403, 403, 403, 403]],
  ];
  for (const [sub, method, route, statuses] of routes) {
    for (const [index, [user]] of principals.entries()) {
      const expected = statuses[index];
      const host = `${sub}.${env.FYSO_WEB_DOMAIN}`;
      await t.test(`${user} · ${method} ${host}${route} → ${expected === 204 ? 'allow' : 'deny'} ${expected}`, async () => {
        assert.equal(await check(handler, route, {host, method, user}), expected);
      });
    }
  }
});

test('regression: app hosts such as omb. are allowed with the right capability', async t => {
  const {handler, biz, env} = policyHarness(t);
  const request = {host: `omb.${env.FYSO_WEB_DOMAIN}`, method: 'POST'};
  biz.person('allowed', {capabilities: ['app:panel', 'app:omb'], departments: []});
  biz.person('denied', {capabilities: ['app:panel', 'app:dagu'], departments: []});
  assert.equal(await check(handler, '/api/chat', {...request, user: 'allowed'}), 204);
  assert.equal(await check(handler, '/api/chat', {...request, user: 'denied'}), 403);
});

test('connector account deletion requires management permission', async t => {
  const {handler, biz, env} = policyHarness(t);
  const request = {host: `panel.${env.FYSO_WEB_DOMAIN}`, method: 'DELETE'};
  const route = '/api/omb/connectors/sheets/accounts/account_1';
  biz.person('manager', {departments: [], capabilities: [
    'app:panel', 'action:connectors:manage', 'framework:mcp_servers:catalog',
  ]});
  biz.person('reader', {departments: [], capabilities: ['app:panel', 'action:connectors:read']});
  assert.equal(await check(handler, route, {...request, user: 'manager'}), 204);
  assert.equal(await check(handler, route, {...request, user: 'reader'}), 403);
});

test('request lists and details need the read-work permission, like the work page', async () => {
  const permissions = new Set(['app:panel']);
  const handler = projectPolicy({env, profiles: {current: () => ({accessToken: 'person'})}, access: {capabilities: async () => [...permissions]}});
  for (const path of ['/api/ext/biz/requests', '/api/ext/biz/request']) assert.equal(await check(handler, path), 403);
  permissions.add('action:biz:read-work');
  for (const path of ['/api/ext/biz/requests', '/api/ext/biz/request']) assert.equal(await check(handler, path), 204);
  assert.equal(await check(handler, '/api/ext/biz/requests', {method: 'POST'}), 403);
});

test('the dispatch routing is saved through the Biz API, and a person limited to some departments cannot start its workflow with their own parameters', async () => {
  const member = {id: 'd1', name: 'Ventas', role: {id: 'miembro', levels: {objetivos: 2, agentes: 2}}, teams: []};
  const report = overrides => ({capabilities: ['app:panel', 'workflow:*:run'], admin: false, departments: [member], policy: null, reauthorizeRequired: false, ...overrides});
  const check_ = async (reportOf, route, environment = {...env, FYSO_BIZ_ACCESS_PROJECT: undefined}) => {
    const handler = projectPolicy({env: environment, profiles: {current: () => ({accessToken: 'person'})}, access: {report: async () => reportOf}});
    return check(handler, route, {method: 'POST'});
  };
  const api = '/api/ext/biz/dispatch/config';
  assert.equal(await check_(report(), api), 204);
  assert.equal(await check_(report({capabilities: ['app:panel']}), api), 403);
  for (const operation of ['start', 'enqueue']) {
    const workflow = `/api/dagu/dags/ext-biz-dispatch-config/${operation}`;
    assert.equal(await check_(report(), workflow), 403, 'a department-limited person');
    assert.equal(await check_(report({departments: []}), workflow), 403, 'a person with no department');
    assert.equal(await check_(report({admin: true}), workflow), 204, 'an administrator');
    assert.equal(await check_(report({departments: undefined}), workflow), 204, 'a Biz that does not scope');
    assert.equal(await check_(report(), workflow, env), 204, 'project mode does not scope');
    assert.equal(await check_(report(), workflow.replace('ext-biz-dispatch-config', 'invoice')), 204, 'other workflows are unchanged');
  }
});

test('a person limited to some departments cannot start, answer or read the project-wide workflows, and an unscoped one still can', async () => {
  const member = {id: 'd1', name: 'Ventas', role: {id: 'miembro', levels: {objetivos: 2, agentes: 2}}, teams: []};
  const capabilities = ['app:panel', 'workflow:*:run', 'workflow:*:read', 'workflow:*:read-outputs'];
  const report = overrides => ({capabilities, admin: false, departments: [member], policy: null, reauthorizeRequired: false, ...overrides});
  const check_ = async (reportOf, route, method, environment = {...env, FYSO_BIZ_ACCESS_PROJECT: undefined}) => {
    const handler = projectPolicy({env: environment, profiles: {current: () => ({accessToken: 'person'})}, access: {report: async () => reportOf}});
    return check(handler, route, {method});
  };
  for (const name of ['ext-biz-dispatch-config', 'ext-biz-dispatch', 'ext-biz-context', 'ext-biz-objective', 'ext-biz-checkin', 'ext-biz-team', 'ext-biz-dispatch.yaml', 'ext-biz-team.yml']) {
    const routes = [
      ['POST', `/api/dagu/dags/${name}/start`], ['POST', `/api/dagu/dags/${name}/enqueue`],
      ['POST', `/api/dagu/dag-runs/${name}/run_1/human-tasks/resume`], ['POST', `/api/dagu/dag-runs/${name}/run_1/human-tasks/ask/complete`],
      ['GET', `/api/dagu/dags/${name}`], ['GET', `/api/dagu/dags/${name}/dag-runs`], ['GET', `/api/dagu/dag-runs/${name}/run_1`], ['GET', `/api/dagu/dag-runs/${name}/run_1/outputs`],
    ];
    for (const [method, route] of routes) {
      assert.equal(await check_(report(), route, method), 403, `limited: ${method} ${route}`);
      assert.equal(await check_(report({departments: []}), route, method), 403, `no department: ${method} ${route}`);
      assert.equal(await check_(report({admin: true}), route, method), 204, `admin: ${method} ${route}`);
      assert.equal(await check_(report({departments: undefined}), route, method), 204, `unscoped Biz: ${method} ${route}`);
      assert.equal(await check_(report(), route, method, env), 204, `project mode: ${method} ${route}`);
    }
  }
  // Unrelated workflows stay as they were for a limited person; a longer name is its own workflow, not the project-wide one.
  for (const name of ['invoice', 'ext-biz-dispatch-other', 'ext-biz-brand', 'ext-biz-sync']) {
    assert.equal(await check_(report(), `/api/dagu/dags/${name}/start`, 'POST'), 204, name);
  }
  assert.equal(await check_(report(), '/api/dagu/dags/invoice/start', 'POST'), 204);
  assert.equal(await check_(report(), '/api/dagu/dag-runs/invoice/run_1/outputs', 'GET'), 204);
});

test('the Dagu host is closed to a person limited to some departments, whatever they hold', async t => {
  const {handler, biz, env} = policyHarness(t);
  biz.person('limited', {capabilities: ['app:panel', 'app:dagu'], departments: []});
  biz.person('admin', {scenario: 'admin'});
  const request = {host: `dagu.${env.FYSO_WEB_DOMAIN}`};
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
    for (const route of ['/', '/api/v2/dags/ext-biz-dispatch-config/start', '/api/v2/dag-runs']) {
      assert.equal(await check(handler, route, {...request, method, user: 'limited'}), 403, `${method} ${route}`);
    }
  }
  assert.equal(await check(handler, '/', {...request, user: 'admin'}), 204, 'an administrator is unchanged');
  assert.equal(await check(handler, '/api/v2/dags/x/start', {...request, method: 'POST', user: 'admin'}), 204);
  // Project mode does not scope.
  const project = projectPolicy({env: {...env, FYSO_BIZ_ACCESS_PROJECT: 'project-id'}, access: {report: async () => ({capabilities: ['app:panel', 'app:dagu'], admin: false, departments: [], policy: null, reauthorizeRequired: false})},
    root: process.cwd(), profiles: {current: () => null, forUser: () => ({accessToken: 'p'})}});
  assert.equal(await check(project, '/', {...request, user: 'limited'}), 204, 'project mode does not scope');
});

test('a frozen project does not let a person limited to some departments read project-wide results, on the panel or the Dagu host', async t => {
  const member = {id: 'd1', name: 'Ventas', role: {id: 'miembro', levels: {objetivos: 2, agentes: 2}}, teams: []};
  const base = {capabilities: [], admin: false, policy: null, reauthorizeRequired: false};
  const reports = {
    'no department': {...base, departments: []},
    'another department only': {...base, departments: [member]},
  };
  const unscoped = {
    'administrator': {...base, admin: true, departments: []},
    'a Biz that does not scope': {...base, departments: undefined},
  };
  const panelRoute = '/api/dagu/dag-runs/ext-biz-context/run_1/outputs';
  // `ext-biz-team` lists every team the project credential sees: a frozen limited viewer must not read its earlier runs either.
  const teamRoutes = ['/api/dagu/dag-runs/ext-biz-team/run_1', '/api/dagu/dag-runs/ext-biz-team/run_1/outputs', '/api/dagu/dags/ext-biz-team/dag-runs'];
  const environment = {...env, FYSO_BIZ_ACCESS_PROJECT: undefined, FYSO_HTTP_PORT: '8080'};
  const handlerFor = (report, extraEnv = environment) => projectPolicy({env: extraEnv, root: projectRoot(),
    profiles: {current: () => ({accessToken: 'person'}), forUser: () => ({accessToken: 'person'})},
    access: {report: async () => report}});
  const reads = async (handler, label, expected, domain = env.FYSO_WEB_DOMAIN) => {
    assert.equal(await check(handler, panelRoute, {host: `panel.${domain}`}), expected, `${label}: panel read`);
    for (const route of teamRoutes) assert.equal(await check(handler, route, {host: `panel.${domain}`}), expected, `${label}: team read ${route}`);
    assert.equal(await check(handler, '/', {host: `dagu.${domain}`}), expected, `${label}: dagu host read`);
    assert.equal(await check(handler, '/api/v2/dag-runs', {host: `dagu.${domain}`}), expected, `${label}: dagu host API read`);
  };
  // Frozen by Biz.
  for (const [label, report] of Object.entries(reports)) await reads(handlerFor({...report, frozen: true}), `frozen by Biz, ${label}`, 403);
  for (const [label, report] of Object.entries(unscoped)) await reads(handlerFor({...report, frozen: true}), `frozen by Biz, ${label}`, 204);
  // Project mode does not scope, so a frozen read stays allowed.
  await reads(handlerFor({...reports['no department'], frozen: true}, env), 'frozen by Biz, project mode', 204);
  // Frozen by the last sync (Biz does not say so).
  const {project, env: harnessEnv} = policyHarness(t);
  project.writeState({connected: true, frozen: true});
  const synced = {...harnessEnv, FYSO_BIZ_ACCESS_PROJECT: undefined};
  for (const [label, report] of Object.entries(reports)) await reads(handlerFor(report, synced), `frozen by sync, ${label}`, 403, synced.FYSO_WEB_DOMAIN);
  for (const [label, report] of Object.entries(unscoped)) await reads(handlerFor(report, synced), `frozen by sync, ${label}`, 204, synced.FYSO_WEB_DOMAIN);
  // Writes stay refused while frozen.
  assert.equal(await check(handlerFor({...unscoped.administrator, frozen: true}), '/api/dagu/dags/ext-biz-context/start', {method: 'POST'}), 403);
});
