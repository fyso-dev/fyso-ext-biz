'use strict';
// Shared by the reauthorize-recovery tests (node and browser): a project whose agent grant Biz refuses with `reauthorize_required`,
// the person's panel as the project runs it, and the check that the recovery replaced the grant. docs/biz-67-reauthorize-recovery.md.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs'), path = require('node:path');
const {execFile} = require('node:child_process');
const {serveBiz, tempProject} = require('./index.cjs');
const {server} = require('../../extensions/biz/gateway.cjs');
const {store, addresses} = require('../../extensions/biz/auth.cjs');
const {projectAccess} = require('../../extensions/biz/project-access.cjs');
const {projectPolicy} = require('../../extensions/biz/project-policy.cjs');
const {profileSessions} = require('../../extensions/biz/profile-session.cjs');

const BIZ_CLI = path.join(__dirname, '../../extensions/biz/biz.cjs');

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

/**
 * The person's panel as the project runs it: the real profile sessions (their sign-in, Biz's consent, their callback), and the real
 * forward-auth policy reading them through the browser's cookie, as it does for `biz.<domain>`. `browser` plays what the person's browser does.
 */
function panel(project, biz, user = 'person-1') {
  const access = projectAccess({env: project.env, transport: biz.fetch, root: project.root});
  const profiles = profileSessions({env: project.env, auth: store({env: project.env}), access, managedSetup: {reauthorized: () => false}, log() {}});
  const handler = projectPolicy({env: project.env, root: project.root, profiles, access});
  const jar = new Map();
  // A Biz web login: the subject as `Remote-User` and the organization among `Remote-Groups`.
  const groups = project.env.FYSO_BIZ_ACCESS_ORGANIZATION;
  const policy = async (pathname = '/login', method = 'GET', who = user) => {
    const answer = {};
    // The browser's cookies reach the policy check too: the managed session's cookie covers every host of the environment.
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    await handler({headers: {'remote-user': who, 'remote-groups': groups, cookie, 'x-fyso-policy-host': `biz.${project.env.FYSO_WEB_DOMAIN}`, 'x-fyso-policy-path': pathname, 'x-forwarded-method': method}},
      {writeHead(status, headers) { Object.assign(answer, {status, location: headers?.Location}); return {end() {}}; }});
    return answer;
  };
  /** A request to the panel's own routes (`/api/ext/biz/profile/...` is `/profile/...` for the extension), with the browser's cookies. */
  const request = async (address, method = 'GET') => {
    const url = new URL(address, 'https://panel.demo.test');
    const answer = {};
    const res = {writeHead(status, headers) { Object.assign(answer, {status, headers}); return this; }, end(body) { answer.body = body; }};
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    assert.ok(await profiles.handle({url: url.pathname.replace('/api/ext/biz', '') + url.search, method, headers: {'remote-user': user, 'remote-groups': groups, cookie}}, res), address);
    for (const line of [answer.headers?.['Set-Cookie']].flat().filter(Boolean)) {
      const [pair] = line.split(';'), [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (/Max-Age=0\b/.test(line)) jar.delete(name); else jar.set(name, value);
    }
    return answer;
  };
  /** Biz's consent for the authorization page the person was sent to, then the callback it returns to: the answer of the callback. */
  const consent = async started => {
    assert.equal(started.status, 303);
    const back = new URL(biz.consent(started.headers.Location));
    return request(`/api/ext/biz/profile/callback${back.search}`);
  };
  return {policy, request, consent, profiles,
    /** Signs in with whatever the sign-in page's form posts (or the automatic login's address) and returns where the callback sends the person. */
    async signIn(action, method) { return consent(await request(action, method)); }};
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

// The project's own files after a recovery: only the agent grant and the client the login registers, apart from the panel's sessions.
const changed = (before, after) => Object.keys(after).filter(file => after[file] !== before[file] && !file.startsWith('.data/ext/biz/profile')).sort();

/** The agent grant is replaced through the gateway and the same commands work again. */
async function recovered(t, {biz, project}, installed) {
  const callback = await (await gateway(t, project)).reauthorize(biz);
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), addresses(project.env).page);
  const grant = project.readAgentGrant();
  assert.match(grant.accessToken, /^access-\d+$/);
  assert.match(grant.refreshToken, /^refresh-\d+$/);
  assert.notEqual(grant.accessToken, 'agent-old');
  assert.equal(JSON.stringify(grant).includes('agent-old') || JSON.stringify(grant).includes('refresh-old'), false, 'nothing of the old grant is kept');

  const check = await cli(project, 'check');
  assert.deepEqual([check.status, JSON.parse(check.stdout), check.stderr], [0, {ok: true, toolCount: 2}, '']);
  const context = await cli(project);
  assert.equal(context.status, 0, context.stderr);
  assert.equal(JSON.parse(context.stdout).organization, 'acme');
  assert.deepEqual(changed(installed, snapshot(project.root)), ['.data/ext/biz/client.json', '.data/ext/biz/oauth.json']);
}

module.exports = {expired, cli, gateway, panel, snapshot, changed, recovered};
