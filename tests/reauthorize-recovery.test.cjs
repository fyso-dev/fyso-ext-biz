// Biz answers an agent grant with `reauthorize_required` (401/403): the error says how to authorize again, and the
// reauthorization can be completed with no manual step in the installed project. docs/biz-67-reauthorize-recovery.md.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fakeBiz} = require('./helpers/index.cjs');
const {expired, cli, gateway, panel, snapshot, changed, recovered} = require('./helpers/reauthorize.cjs');
const {projectAccess} = require('../extensions/biz/project-access.cjs');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {failureOf} = require('../extensions/biz/biz.cjs');

const LOGIN = 'https://biz.demo.test/login';
const BACK = encodeURIComponent(LOGIN);
// What the policy answers for a person with no panel session / with one Biz asks to authorize again: the panel's sign-in, coming back to the agent login.
const SIGN_IN = `https://panel.demo.test/api/ext/biz/profile/login?return_to=${BACK}`;
const SIGN_IN_REAUTHORIZE = `https://panel.demo.test/api/ext/biz/profile/sign-in?error=reauthorize_required&return_to=${BACK}`;

/** The policy decision for the agent login (`biz.<domain>/login`), for a person whose panel session is `session()`. */
function loginPolicy(project, biz, session) {
  const handler = projectPolicy({env: project.env, root: project.root, profiles: {forUser: () => session()},
    access: projectAccess({env: project.env, transport: biz.fetch, root: project.root})});
  return async (pathname = '/login', method = 'GET') => {
    const answer = {};
    await handler({headers: {'remote-user': 'person-1', 'remote-groups': project.env.FYSO_BIZ_ACCESS_ORGANIZATION, 'x-fyso-policy-host': `biz.${project.env.FYSO_WEB_DOMAIN}`, 'x-fyso-policy-path': pathname, 'x-forwarded-method': method}},
      {writeHead(status, headers) { Object.assign(answer, {status, location: headers?.Location}); return {end() {}}; }});
    return answer;
  };
}

test('regression: a person with no panel session reaches the agent login through the sign-in, and the grant is replaced with no manual step', async t => {
  const state = await expired(t);
  const {biz, project} = state;
  biz.scenario('admin');
  const web = panel(project, biz);
  const installed = snapshot(project.root);

  // (a) The command fails and says where to authorize again.
  const before = await cli(project, 'check');
  assert.equal(before.status, 1);
  assert.equal(before.lines[0], 'Fyso Biz: access_denied (reauthorize_required)');
  assert.ok(before.lines.slice(1).join('\n').includes(LOGIN), before.stderr);

  // (b) That address, with a gateway user and no panel session, goes to the sign-in and asks to come back to itself. The callback does not.
  const sent = await web.policy('/login');
  assert.deepEqual(sent, {status: 303, location: SIGN_IN}, 'base: 403, no way to sign in');
  assert.equal((await web.policy('/callback')).status, 403);
  assert.equal((await web.policy('/login', 'POST')).status, 403);

  // (c) The sign-in goes to Biz, the consent comes back to the panel, and the person is sent on to the agent login.
  const back = await web.signIn(new URL(sent.location).pathname + new URL(sent.location).search);
  assert.deepEqual([back.status, back.headers.Location], [303, LOGIN], 'base: the panel overview, never the agent login');

  // (d) Now the policy opens the agent login, for an administrator.
  assert.equal((await web.policy('/login')).status, 204);

  // (e), (f) The gateway's login and callback replace the grant; the commands work again.
  await recovered(t, state, installed);
});

test('regression: a panel session Biz asks to reauthorize is renewed by the manual sign-in, which returns to the agent login', async t => {
  const state = await expired(t);
  const {biz, project} = state;
  // The person's panel session was opened while Biz already asked to authorize again; their next one is a fresh administrator's.
  biz.scenario('reauthorize');
  const web = panel(project, biz);
  const opened = await web.signIn('/api/ext/biz/profile/login');
  assert.equal(opened.status, 303);
  assert.equal(opened.headers.Location, '/#/extensions/biz/overview');
  const installed = snapshot(project.root);

  // (b) The policy sends this session to the manual sign-in with the reason and the return target.
  const sent = await web.policy('/login');
  assert.deepEqual(sent, {status: 303, location: SIGN_IN_REAUTHORIZE});
  assert.equal((await web.policy('/login', 'POST')).status, 403, 'only a navigation to /login');
  assert.equal((await web.policy('/callback')).status, 403, 'the callback is never opened to an expired session');
  assert.equal((await web.policy('/')).status, 403);

  // The page shows the reason and does not go on by itself; its button keeps the return target.
  const page = await web.request(new URL(sent.location).pathname + new URL(sent.location).search);
  assert.equal(page.status, 200);
  assert.match(page.body, /authorization expired|autorización de Fyso Biz venció/);
  const action = /<form method="post" action="([^"]+)">/.exec(page.body)?.[1];
  // The reauthorization asks Biz for consent again (`consent=1`) and keeps the return target.
  assert.equal(action, `/api/ext/biz/profile/login?consent=1&return_to=${BACK}`);
  assert.match(page.headers['Content-Security-Policy'], /form-action 'self' http:\/\/127\.0\.0\.1:\d+ https:\/\/biz\.demo\.test;/, 'Biz and the agent login origin: Chrome applies form-action to every redirect of the form');

  // (c) The button, Biz's consent (the person is now seen as an administrator) and the callback end on the agent login.
  biz.scenario('admin');
  const back = await web.signIn(action, 'POST');
  assert.deepEqual([back.status, back.headers.Location], [303, LOGIN], 'base: the panel overview');

  // (d) The agent login opens; (e), (f) the grant is replaced and the commands work.
  assert.equal((await web.policy('/login')).status, 204);
  await recovered(t, state, installed);
});

test('the sign-in returns to the agent login but a person who is not an administrator still cannot open it', async t => {
  const {biz, project} = await expired(t);
  biz.scenario('member');
  const web = panel(project, biz);
  const sent = await web.policy('/login');
  assert.deepEqual(sent, {status: 303, location: SIGN_IN});
  const back = await web.signIn(new URL(sent.location).pathname + new URL(sent.location).search);
  assert.deepEqual([back.status, back.headers.Location], [303, LOGIN]);
  assert.equal((await web.policy('/login')).status, 403, 'the sign-in is not the agent connection: only an administrator has it');
  assert.equal((await web.policy('/callback')).status, 403);
  assert.equal(project.readAgentGrant().accessToken, 'agent-old');
});

test('the agent login only offers the panel sign-in to a session Biz asks to reauthorize, and opens nothing else', async t => {
  const {biz, project} = await expired(t);
  biz.person('profile-old', {scenario: 'reauthorize'}).person('frozen', {scenario: 'frozen'}).person('member', {scenario: 'member'});
  let token = 'profile-old';
  const policy = loginPolicy(project, biz, () => ({accessToken: token}));
  assert.deepEqual(await policy('/login'), {status: 303, location: SIGN_IN_REAUTHORIZE});
  assert.equal((await policy('/login', 'POST')).status, 403, 'only a navigation to /login');
  assert.equal((await policy('/callback')).status, 403, 'the callback is never opened to an expired session');
  assert.equal((await policy('/')).status, 403);
  // Neither a frozen person nor a member without the agent connection is sent to sign in again: they are refused as before.
  token = 'frozen';
  assert.equal((await policy('/login')).status, 403);
  token = 'member';
  assert.equal((await policy('/login')).status, 403);
  // Without any session the login (never the callback) goes to the sign-in.
  const none = loginPolicy(project, biz, () => null);
  assert.deepEqual(await none('/login'), {status: 303, location: SIGN_IN});
  assert.equal((await none('/callback')).status, 403);
  assert.equal((await none('/login', 'POST')).status, 403);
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
