const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {writeState} = require('../extensions/biz/managed-setup.cjs');
const {harness} = require('./helpers/index.cjs');
const {expandCapabilities, inventoryOf} = require('../extensions/biz/department-capabilities.cjs');

const env = {
  FYSO_WEB_DOMAIN: 'project.test',
  FYSO_BIZ_ACCESS_ORGANIZATION: 'acme',
  FYSO_BIZ_ACCESS_PROJECT: 'project-id',
};

// A Biz web login by default (the organization as `Remote-Groups`); `groups` '' is a local Tinyauth user.
function check(handler, path, {host = 'panel.project.test', method = 'GET', user = 'ana', groups = 'acme', cookie} = {}) {
  const req = {headers: {
    'remote-user': user, 'remote-groups': groups, 'x-fyso-policy-host': host, 'x-fyso-policy-path': path, 'x-forwarded-method': method,
    ...(cookie ? {cookie} : {}),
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

test('the collaboration needs the Biz page, and a frozen project only reads it', async () => {
  let report = {capabilities: ['app:panel', 'page:extension:biz']};
  const handler = projectPolicy({env, profiles: {current: () => ({accessToken: 'person'})}, access: {report: async () => report}});
  const all = () => Promise.all([['/api/ext/biz/colaboracion'], ['/api/ext/biz/colaboracion/estado'], ['/api/ext/biz/colaboracion/eventos'], ['/api/ext/biz/colaboracion', 'POST']]
    .map(([route, method]) => check(handler, route, {method})));
  assert.deepEqual(await all(), [204, 204, 204, 204]);
  assert.equal(await check(handler, '/api/ext/biz/colaboracion/otra'), 403);
  assert.equal(await check(handler, '/api/ext/biz/colaboracion', {method: 'DELETE'}), 403);
  report = {capabilities: ['app:panel']};
  assert.deepEqual(await all(), [403, 403, 403, 403]);
  report = {capabilities: [], frozen: true};
  assert.deepEqual(await all(), [204, 204, 204, 403]);
});

test('a panel session that cannot be read is a retryable 503: not a sign-in redirect, a 403 nor a logout', async () => {
  const unreadable = () => { throw Object.assign(Error('EIO'), {code: 'EIO'}); };
  const handler = projectPolicy({env, profiles: {current: unreadable, revoke: unreadable}});
  assert.equal(await check(handler, '/'), 503);
  assert.equal(await check(handler, '/api/omb/bots'), 503);
  assert.equal(await check(handler, '/api/session/logout', {method: 'POST'}), 503);
});

test('an app host whose kept grant cannot be read is a retryable 503, not a sign-in redirect nor a 403', async () => {
  const unreadable = () => { throw Object.assign(Error('state_unavailable'), {cause: Object.assign(Error('EIO'), {code: 'EIO'})}); };
  const handler = projectPolicy({env, profiles: {current: unreadable, forUser: unreadable}});
  assert.equal(await check(handler, '/login', {host: 'biz.project.test'}), 503);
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
    await handler({headers: {'remote-user': 'ana', 'remote-groups': 'acme', 'x-fyso-policy-host': host, 'x-fyso-policy-path': '/', 'x-forwarded-method': 'GET'}},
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

test('an authenticated panel with an expired Biz grant offers manual reauthorization without opening protected routes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-reauthorization-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const report = {capabilities: ['app:panel', 'action:bots:list'], reauthorizeRequired: true};
  const handler = projectPolicy({
    env, root, profiles: {current: () => ({accessToken: 'person'})},
    access: {report: async () => report},
  });
  const redirect = async () => {
    const response = [];
    await handler({headers: {
      'remote-user': 'ana', 'remote-groups': 'acme', 'x-fyso-policy-host': 'panel.project.test',
      'x-fyso-policy-path': '/', 'x-forwarded-method': 'GET',
    }}, {writeHead: (status, headers) => ({end: () => response.push(status, headers)})});
    return response;
  };
  assert.deepEqual(await redirect(), [303, {
    'Cache-Control': 'no-store', Location: '/api/ext/biz/profile/sign-in?error=reauthorize_required',
  }]);
  fs.mkdirSync(path.join(root, 'framework/panel'), {recursive: true});
  fs.writeFileSync(path.join(root, 'framework/panel/access-api.json'), '{"version":2}\n');
  assert.deepEqual(await redirect(), [303, {
    'Cache-Control': 'no-store', Location: '/extensions/biz/sign-in?error=reauthorize_required',
  }]);
  assert.equal(await check(handler, '/api/omb/bots'), 403, 'reauthorization does not grant reads');
  assert.equal(await check(handler, '/', {method: 'POST'}), 403, 'reauthorization does not allow writes');
  assert.equal(await check(handler, '/extensions/biz/sign-in'), 204, 'the explicit reconnect screen remains reachable');
});

test('the publish preview is a profile-session route: POST only, nothing else is opened', async () => {
  const handler = projectPolicy({env, profiles: {current: () => null}});
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-preview', {method: 'POST'}), 204);
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-preview'), 403);
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-preview', {method: 'POST', host: 'dagu.project.test'}), 403);
  assert.equal(await check(handler, '/api/ext/biz/profile/setup/publish-previews', {method: 'POST'}), 403);
  // The Caddy snippet strips the profile cookie from every setup route, this one included.
  const caddy = fs.readFileSync(path.join(__dirname, '../extensions/biz/{{ \'authorize.caddy\' if biz_access_organization else \'\' }}.slotjinja'), 'utf8');
  assert.match(caddy, /\/api\/ext\/biz\/profile\/setup\/\*/);
});

test('returns an unavailable decision without granting access', async () => {
  const handler = projectPolicy({
    env: {...env, FYSO_HTTP_PORT: '8080'}, profiles: {current: () => ({accessToken: 'person'}), forUser: () => ({accessToken: 'person'})},
    access: {capabilities: async () => { throw Error('unavailable'); }},
  });
  assert.equal(await check(handler, '/api/omb/bots'), 503);
  // A navigation shows the state with its retry instead of an empty 503; an API caller keeps the bare status.
  assert.deepEqual(await redirectOf(handler), [303, {'Cache-Control': 'no-store', Location: '/api/ext/biz/profile/sign-in?error=biz_unavailable'}]);
  const appHost = await redirectOf(handler, {host: 'omb.project.test'});
  assert.deepEqual(appHost, [303, {'Cache-Control': 'no-store', Location: 'http://panel.project.test:8080/api/ext/biz/profile/sign-in?error=biz_unavailable'}]);
});

test('a session Biz denies the panel is sent to the sign-in page that offers to sign in again, never an empty 403', async () => {
  const handler = projectPolicy({
    env: {...env, FYSO_HTTP_PORT: '8080'}, profiles: {current: () => ({accessToken: 'person'}), forUser: () => ({accessToken: 'person'})},
    access: {capabilities: async () => ['action:bots:list']},
  });
  assert.deepEqual(await redirectOf(handler), [303, {'Cache-Control': 'no-store', Location: '/api/ext/biz/profile/sign-in?error=panel_access_denied'}]);
  assert.equal(await check(handler, '/api/omb/bots'), 403, 'an API caller keeps the bare status');
  assert.equal(await check(handler, '/', {method: 'POST'}), 403);
  // The page it goes to is reachable for that very session (both framework paths), and shows no loop.
  assert.equal(await check(handler, '/api/ext/biz/profile/sign-in'), 204);
  assert.equal(await check(handler, '/extensions/biz/sign-in'), 204);
  // An app host sends the same person to the panel's page; a member who only lacks that app is not asked to sign in again.
  assert.deepEqual(await redirectOf(handler, {host: 'omb.project.test'}), [303, {'Cache-Control': 'no-store', Location: 'http://panel.project.test:8080/api/ext/biz/profile/sign-in?error=panel_access_denied'}]);
  const member = projectPolicy({env, profiles: {current: () => ({accessToken: 'person'})}, access: {capabilities: async () => ['app:panel']}});
  assert.equal(await check(member, '/', {host: 'omb.project.test'}), 403);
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
  assert.equal(await check(handler, '/'), 303, 'the person is shown the state, not an empty 403');
  assert.equal(await check(handler, '/api/dagu/dags/invoice'), 403);
});

test('panel pin metadata is read-only and saving still needs the workflow grant', async () => {
  const metadata = '/config/panel-menu.json';
  const save = '/api/dagu/dags/fyso-app-pins/enqueue';
  const permissions = new Set(['app:panel']);
  const handler = projectPolicy({
    env, profiles: {current: () => ({accessToken: 'person'})},
    access: {capabilities: async () => [...permissions]},
  });
  assert.equal(await check(handler, metadata), 204);
  assert.equal(await check(handler, metadata, {method: 'HEAD'}), 204);
  assert.equal(await check(handler, '/config/unlisted.json'), 403);
  assert.equal(await check(handler, save, {method: 'POST'}), 403);

  permissions.add('workflow:fyso-app-pins:run');
  assert.equal(await check(handler, save, {method: 'POST'}), 204);
  assert.equal(await check(handler, metadata, {method: 'POST'}), 403);
  permissions.delete('app:panel');
  assert.equal(await check(handler, metadata), 403);
  assert.equal(await check(handler, metadata, {method: 'HEAD'}), 403);
  assert.equal(await check(handler, save, {method: 'POST'}), 403);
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

// Other hosts of the project (omb., dagu., docs., biz.): in a Biz-managed environment the profile cookie covers every host
// and the session is the one the request's cookie opens; the gateway's Remote-User only finds it where the cookie is host-only.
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
    profiles: {current: req => { lookups.push(req.headers.cookie); return session; },
      forUser: () => { throw Error('a managed environment resolves the session by the request\'s cookie, not by subject'); }},
    access: {report: async () => (typeof report === 'function' ? report() : report)},
  });
  return {handler, lookups};
}

// What the policy answers for a navigation to `/` (status and headers), for a handler of a session in some state.
async function redirectOf(handler, {host = 'panel.project.test'} = {}) {
  const out = [];
  await handler({headers: {'remote-user': 'ana', 'remote-groups': 'acme', 'x-fyso-policy-host': host, 'x-fyso-policy-path': '/', 'x-forwarded-method': 'GET'}},
    {writeHead: (status, headers) => ({end: () => out.push(status, headers)})});
  return out;
}

const departmentReport = levels => expandCapabilities({
  capabilities: ['app:panel'], admin: levels === 'admin',
  departments: levels === 'admin' ? [] : [{id: 'd', name: 'D', role: {id: 'r', name: 'R', levels}, teams: []}],
  policy: null,
}, {inventory: inventoryOf(projectRoot())});

test('omb. and dagu.: an admin is allowed, a member without the app capability is not', async () => {
  const admin = hostPolicy({report: departmentReport('admin')});
  assert.equal(await check(admin.handler, '/', {host: 'omb.project.test', cookie: 'cookie-ana'}), 204);
  assert.equal(await check(admin.handler, '/api/chat', {host: 'omb.project.test', method: 'POST'}), 204);
  assert.equal(await check(admin.handler, '/', {host: 'dagu.project.test'}), 204);
  assert.deepEqual(admin.lookups.slice(0, 1), ['cookie-ana'], 'the session is the request\'s cookie');

  const member = hostPolicy({report: departmentReport({objetivos: 0, agentes: 1, fuentes: 0})});
  assert.equal(await check(member.handler, '/', {host: 'omb.project.test'}), 403);
  assert.equal(await check(member.handler, '/', {host: 'dagu.project.test'}), 403);
});

test('app hosts need app:panel as well as the app capability, and wildcard grants count', async () => {
  const noPanel = hostPolicy({report: {capabilities: ['app:omb'], admin: false, departments: [], policy: null}});
  assert.equal(await check(noPanel.handler, '/', {host: 'omb.project.test'}), 303, 'denied the panel: the state page, signing in again may help');
  assert.equal(await check(noPanel.handler, '/api/chat', {host: 'omb.project.test', method: 'POST'}), 403);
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
  const handler = projectPolicy({env: {...env, FYSO_HTTP_PORT: '8080'}, root: projectRoot(), profiles: {current: () => null}});
  await handler({headers: {'remote-user': 'ana', 'remote-groups': 'acme', 'x-fyso-policy-host': 'omb.project.test', 'x-fyso-policy-path': '/', 'x-forwarded-method': 'GET'}},
    {writeHead: (status, headers) => { redirects.push([status, headers.Location]); return {end() {}}; }});
  assert.deepEqual(redirects, [[303, `http://panel.project.test:8080/api/ext/biz/profile/login?return_to=${encodeURIComponent('http://omb.project.test:8080/')}`]]);
});

test('biz. without a live profile session sends the agent login (not the callback) to the sign-in and back to itself', async () => {
  const root = projectRoot();
  const answers = async (path, method = 'GET') => {
    const out = [];
    const handler = projectPolicy({env: {...env, FYSO_HTTP_PORT: '8080'}, root, profiles: {current: () => null}});
    await handler({headers: {'remote-user': 'ana', 'remote-groups': 'acme', 'x-fyso-policy-host': 'biz.project.test', 'x-fyso-policy-path': path, 'x-forwarded-method': method}},
      {writeHead: (status, headers) => { out.push(status, headers.Location); return {end() {}}; }});
    return out;
  };
  const back = encodeURIComponent('http://biz.project.test:8080/login');
  assert.deepEqual(await answers('/login'), [303, `http://panel.project.test:8080/api/ext/biz/profile/login?return_to=${back}`]);
  fs.mkdirSync(path.join(root, 'framework/panel'), {recursive: true});
  fs.writeFileSync(path.join(root, 'framework/panel/access-api.json'), '{"version":2}\n');
  assert.deepEqual(await answers('/login'), [303, `http://panel.project.test:8080/extensions/biz/sign-in?auto=1&return_to=${back}`]);
  assert.deepEqual(await answers('/callback'), [403, undefined]);
  assert.deepEqual(await answers('/login', 'POST'), [403, undefined]);
  assert.deepEqual(await answers('/'), [403, undefined]);
});

test('a frozen project allows reads on app hosts and refuses writes', async () => {
  const frozen = hostPolicy({report: {capabilities: [], frozen: true, admin: false, departments: [], policy: null}});
  assert.equal(await check(frozen.handler, '/', {host: 'omb.project.test'}), 204);
  assert.equal(await check(frozen.handler, '/api/chat', {host: 'omb.project.test', method: 'POST'}), 403);
  assert.equal(await check(frozen.handler, '/login', {host: 'biz.project.test'}), 403);
});

test('a request refused only because the project is frozen says why; other refusals stay bare', async () => {
  const seen = [];
  const ask = (handler, path, {host = 'omb.project.test', method = 'GET'} = {}) => handler(
    {headers: {'remote-user': 'ana', 'remote-groups': 'acme', 'x-fyso-policy-host': host, 'x-fyso-policy-path': path, 'x-forwarded-method': method}},
    {writeHead: (status, headers) => ({end: body => { seen.push({status, headers, body}); return status; }})});
  const frozen = hostPolicy({report: {capabilities: ['app:panel', 'app:omb'], frozen: true, admin: false, departments: [], policy: null}});
  assert.equal(await ask(frozen.handler, '/api/chat', {method: 'POST'}), 403);
  assert.equal(seen.at(-1).headers['X-Fyso-Denied-Reason'], 'project_frozen');
  assert.equal(seen.at(-1).headers['Cache-Control'], 'no-store');
  assert.match(seen.at(-1).body, /read-only.*Disconnect and Connect/);
  // The local freeze flag does too, whatever the person's own report grants; reads still pass.
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'frozen-policy-'));
  try {
    const localEnv = {...env, FYSO_DATA: data, FYSO_HTTP_PORT: '8080'};
    writeState(localEnv, {connected: true, frozen: true});
    const local = projectPolicy({env: localEnv, root: projectRoot(),
      profiles: {current: () => ({accessToken: 'person'})},
      access: {report: async () => ({capabilities: ['app:panel', 'app:omb'], admin: false, departments: [], policy: null})}});
    assert.equal(await ask(local, '/api/chat', {method: 'POST'}), 403);
    assert.equal(seen.at(-1).headers['X-Fyso-Denied-Reason'], 'project_frozen');
    assert.equal(await ask(local, '/'), 204);
  } finally { fs.rmSync(data, {recursive: true, force: true}); }
  // The panel host, and a refusal that has nothing to do with the freeze, stays a bare 403.
  const open = hostPolicy({report: {capabilities: ['app:panel'], admin: false, departments: [], policy: null}});
  assert.equal(await ask(open.handler, '/api/chat', {method: 'POST'}), 403);
  assert.equal(seen.at(-1).headers['X-Fyso-Denied-Reason'], undefined);
  assert.equal(seen.at(-1).body, undefined);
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
  assert.equal(await check(unavailable.handler, '/', {host: 'omb.project.test'}), 303);
  assert.equal(await check(unavailable.handler, '/api/chat', {host: 'omb.project.test', method: 'POST'}), 503);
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
    ['panel', 'GET', '/',                               [204, 204, 204, 204, 204, 303]],
    ['panel', 'GET', '/api/omb/bots',                    [204, 204, 403, 204, 204, 403]],
    ['panel', 'POST', '/api/dagu/dags/invoice/start',     [204, 403, 403, 403, 403, 403]],
    ['omb', 'GET', '/',                                 [204, 403, 403, 204, 204, 303]],
    ['omb', 'POST', '/api/chat',                        [204, 403, 403, 403, 403, 403]],
    ['dagu', 'GET', '/',                                [204, 403, 403, 204, 204, 303]],
    ['docs', 'HEAD', '/guide',                          [204, 204, 403, 204, 204, 403]],
    // The agent's connection is the administrator's: members reach the Biz page but not the agent login.
    // A session Biz asks to authorize again is sent to the panel's sign-in, the only way to the agent login.
    ['biz', 'GET', '/login',                            [204, 403, 403, 403, 403, 303]],
    ['biz', 'GET', '/callback',                         [204, 403, 403, 403, 403, 403]],
    ['biz', 'GET', '/',                                 [403, 403, 403, 403, 403, 403]],
    ['biz', 'GET', '/health',                           [403, 403, 403, 403, 403, 403]],
    ['biz', 'POST', '/login',                           [403, 403, 403, 403, 403, 403]],
  ];
  for (const [sub, method, route, statuses] of routes) {
    for (const [index, [user]] of principals.entries()) {
      const expected = statuses[index];
      const host = `${sub}.${env.FYSO_WEB_DOMAIN}`;
      await t.test(`${user} · ${method} ${host}${route} → ${expected === 204 ? 'allow' : expected === 303 ? 'redirect' : 'deny'} ${expected}`, async () => {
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
