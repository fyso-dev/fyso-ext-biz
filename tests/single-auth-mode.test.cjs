// One authentication mode per environment: Biz-managed (people sign in with Fyso Business) or local (Tinyauth).
// Every test goes in through the gateway's own entry points: the Caddy forward_auth `check` of the policy and the
// profile routes `profiles.handle`, with the real access client, OAuth client and sessions against a fake Biz.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {profileSessions} = require('../extensions/biz/profile-session.cjs');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');
const {bizIdentity, bizManaged} = require('../extensions/biz/web-identity.cjs');
const {fakeBiz, harness} = require('./helpers/index.cjs');

// What Tinyauth 5 hands the gateway: the Biz provider names the person by subject and puts their organization in
// Remote-Groups; a local user (Admin) has no groups. Caddy strips client-sent copies of these headers.
const biz = (subject, extra = {}) => ({'remote-user': subject, 'remote-groups': 'acme', ...extra});
const admin = {'remote-user': 'admin', 'remote-email': 'admin@demo.test', 'remote-name': 'Admin'};
const PERSON = ['app:panel', 'app:omb', 'action:bots:list'];

function environment(t, {env: extra = {}, capabilities = PERSON} = {}) {
  const h = harness(t, {grant: false, project: {env: extra}});
  const profiles = profileSessions({env: h.env, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}, log() {}});
  const policy = projectPolicy({env: h.env, profiles, access: h.access, root: h.root, now: h.clock.now});
  // Biz's token endpoint, scripted per person: each authorization code exchange hands out a token that belongs to the
  // next enrolled subject (a revocation is just answered).
  const waiting = [];
  let issued = 0;
  h.biz.always('oauth.token', call => {
    if (call.body?.grant_type !== 'authorization_code') return fakeBiz.ok({});
    const next = waiting.shift();
    if (!next) return fakeBiz.http(400, {error: 'invalid_grant'});
    const token = `tok-${++issued}`;
    h.biz.person(token, {scenario: 'member', sub: next.subject, capabilities: next.capabilities, ...next.over});
    return fakeBiz.ok({access_token: token, token_type: 'bearer', expires_in: 3600, scope: 'framework_access', refresh_token: `refresh-${issued}`});
  });
  /** The next sign-in's token belongs to `subject`, with these capabilities. */
  const enroll = (subject, granted = capabilities, over = {}) => { waiting.push({subject, capabilities: granted, over}); };
  const ask = async (headers, url, {method = 'GET', cookie, language} = {}) => {
    const out = {};
    const res = {writeHead(status, responseHeaders) { Object.assign(out, {status, headers: responseHeaders ?? {}}); return this; }, end(body) { out.body = body; }};
    out.handled = await profiles.handle({url, method, headers: {...headers, cookie, ...(language ? {'accept-language': language} : {})}}, res);
    return out;
  };
  const gate = async (host, urlPath, headers, {method = 'GET', cookie} = {}) => {
    const out = {};
    await policy({headers: {...headers, cookie, 'x-fyso-policy-host': `${host}.demo.test`, 'x-fyso-policy-path': urlPath, 'x-forwarded-method': method}},
      {writeHead(status, responseHeaders) { Object.assign(out, {status, location: responseHeaders?.Location}); return this; }, end() {}});
    return out;
  };
  /** The browser's sign-in: start (the sign-in page's button, the automatic login, ...), Biz, then the callback. */
  const signIn = async (headers, {start = ['POST', '/profile/login'], code = 'c'} = {}) => {
    const begun = await ask(headers, start[1], {method: start[0]});
    assert.equal(begun.status, 303, `${start.join(' ')} goes to Biz`);
    const state = new URL(begun.headers.Location).searchParams.get('state');
    const binding = begun.headers['Set-Cookie'].split(';')[0];
    const back = await ask(headers, `/profile/callback?state=${state}&code=${code}`, {cookie: binding});
    return {begun, back, cookie: back.headers['Set-Cookie']?.[1]?.split(';')[0]};
  };
  return {h, profiles, policy, enroll, ask, gate, signIn};
}

const stateLocation = '/api/ext/biz/profile/sign-in?error=local_session_refused';

test('local mode: an environment without Biz access keeps its local Admin working, exactly as before', async t => {
  const local = {FYSO_WEB_DOMAIN: 'demo.test', FYSO_WEB_SCHEME: 'https', FYSO_BIZ_URL: 'https://biz.test', FYSO_DATA: fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'local-'))};
  t.after(() => fs.rmSync(local.FYSO_DATA, {recursive: true, force: true}));
  assert.equal(bizManaged(local), false);
  const profiles = profileSessions({env: local, auth: {}, access: {}});
  const policy = projectPolicy({env: local, profiles, access: {}, root: local.FYSO_DATA});
  const status = async (host, urlPath, headers, method = 'GET') => {
    let result;
    await policy({headers: {...headers, 'x-fyso-policy-host': `${host}.demo.test`, 'x-fyso-policy-path': urlPath, 'x-forwarded-method': method}},
      {writeHead(code) { result = code; return {end() {}}; }});
    return result;
  };
  for (const headers of [admin, {...admin, 'remote-groups': 'anything'}]) {
    assert.equal(await status('panel', '/', headers), 204);
    assert.equal(await status('panel', '/api/session', headers), 204);
    assert.equal(await status('panel', '/api/omb/bots', headers), 204);
    assert.equal(await status('omb', '/', headers), 204);
    assert.equal(await status('dagu', '/api/dagu/dags', headers, 'POST'), 204);
  }
  // The profile routes are not there: 404 (204 for the panel's access probe), and no state page for a local session.
  const call = async (url, method = 'GET') => {
    const out = {};
    await profiles.handle({url, method, headers: admin}, {writeHead(code) { out.status = code; return {end() {}}; }, end() {}});
    return out.status;
  };
  assert.equal(await call('/profile/sign-in'), 404);
  assert.equal(await call('/profile/login', 'POST'), 404);
  assert.equal(await call('/profile/handoff', 'POST'), 404);
  assert.equal(await call('/profile/status'), 404);
  assert.equal(await call('/profile/access'), 204);
});

test('the Biz web identity is a Remote-User with this organization among Remote-Groups, and nothing else', () => {
  const env = {FYSO_BIZ_ACCESS_ORGANIZATION: 'acme'};
  assert.deepEqual(bizIdentity(env, biz('sub-1')), {subject: 'sub-1', email: undefined, name: undefined});
  assert.deepEqual(bizIdentity(env, biz('sub-1', {'remote-email': ' ana@example.com ', 'remote-name': 'Ana'})), {subject: 'sub-1', email: 'ana@example.com', name: 'Ana'});
  assert.equal(bizIdentity(env, {'remote-user': 'sub-1', 'remote-groups': 'other, acme ,third'})?.subject, 'sub-1', 'comma-separated and trimmed');
  for (const headers of [
    {'remote-user': 'admin'}, {'remote-user': 'admin', 'remote-groups': ''}, {'remote-user': 'admin', 'remote-groups': 'acme-two,xacme'},
    {'remote-user': 'admin', 'remote-groups': 'ACME'}, {'remote-user': '', 'remote-groups': 'acme'}, {'remote-groups': 'acme'},
    // The old signal (a user equal to its email) proves nothing now.
    {'remote-user': 'sub-1', 'remote-email': 'sub-1'},
  ]) assert.equal(bizIdentity(env, headers), null, JSON.stringify(headers));
  // Not Biz-managed: no organization, or panel publication (its own provider).
  assert.equal(bizIdentity({}, biz('sub-1')), null);
  assert.equal(bizIdentity({...env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}, biz('sub-1')), null);
  assert.equal(bizManaged({...env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}), false);
});

test('Biz mode: a local Tinyauth session opens no host and no path, only the state page that says why', async t => {
  const {gate, h} = environment(t);
  const refused = async (host, urlPath, method = 'GET', headers = admin) => (await gate(host, urlPath, headers, {method})).status;
  // The state page (the sign-in routes: the policy does not see the query) is the one thing reachable on the panel.
  assert.equal(await refused('panel', '/api/ext/biz/profile/sign-in'), 204);
  assert.equal(await refused('panel', '/extensions/biz/sign-in'), 204);
  assert.equal(await refused('panel', '/extensions/biz/sign-in', 'POST'), 403);
  assert.equal(await refused('omb', '/extensions/biz/sign-in'), 403, 'the state page is the panel\'s');
  // A navigation to / goes to it: relative on the panel, the panel's address on an app host.
  assert.deepEqual(await gate('panel', '/', admin), {status: 303, location: stateLocation});
  assert.deepEqual(await gate('omb', '/', admin), {status: 303, location: `https://panel.demo.test${stateLocation}`});
  assert.deepEqual(await gate('dagu', '/', admin), {status: 303, location: `https://panel.demo.test${stateLocation}`});
  fs.mkdirSync(path.join(h.root, 'framework/panel'), {recursive: true});
  fs.writeFileSync(path.join(h.root, 'framework/panel/access-api.json'), '{"version":2}\n');
  assert.equal((await gate('panel', '/', admin)).location, '/extensions/biz/sign-in?error=local_session_refused');
  // Everything else, on every host and with any method: 403. Never a local pass, never a Biz redirect.
  for (const host of ['panel', 'omb', 'dagu', 'docs', 'biz']) {
    for (const [method, urlPath] of [['GET', '/api/session'], ['GET', '/config/project.json'], ['GET', '/assets/index.js'], ['POST', '/api/session/logout'],
      ['GET', '/api/omb/bots'], ['POST', '/api/dagu/dags/x/start'], ['GET', '/login'], ['GET', '/callback'], ['POST', '/'], ['GET', '/index.html'],
      ['GET', '/api/ext/biz/profile/login'], ['POST', '/api/ext/biz/profile/login'], ['POST', '/api/ext/biz/profile/switch-account'], ['POST', '/api/ext/biz/profile/handoff'],
      ['POST', '/api/ext/biz/profile/handoff/claim'], ['GET', '/extensions/biz/oauth/callback'], ['GET', '/api/ext/biz/profile/status'],
      ['POST', '/api/ext/biz/profile/mcp-token'], ['POST', '/api/ext/biz/profile/logout'], ['POST', '/api/ext/biz/profile/setup/preview'],
      ['GET', '/api/ext/biz/profile/feedback'], ['GET', '/api/panel-access']]) {
      assert.equal(await refused(host, urlPath, method), 403, `${host} ${method} ${urlPath}`);
    }
  }
  // Another web login (any group but this organization's) and a forged "email equals user" are local too.
  for (const headers of [{'remote-user': 'x', 'remote-email': 'x'}, {'remote-user': 'x', 'remote-groups': 'other'}]) {
    assert.equal((await gate('omb', '/api/anything', headers)).status, 403);
    assert.equal((await gate('panel', '/', headers)).status, 303);
  }
  // A Biz web login is not affected: it is the person's own session that decides.
  assert.equal((await gate('panel', '/', biz('sub-1'))).location, '/extensions/biz/sign-in?auto=1');
});

test('Biz mode: a local Admin, even with an Admin profile cookie, reaches nothing and no profile route signs it in', async t => {
  const {h, enroll, ask, gate, signIn, profiles} = environment(t);
  // A session bound to the local user, as the earlier behaviour could open (the other mode's login, same cookie store).
  const legacy = profileSessions({env: {...h.env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}});
  const legacyCall = async (url, method, cookie) => { const out = {}; await legacy.handle({url, method, headers: {...admin, cookie}}, {writeHead(status, headers) { Object.assign(out, {status, headers}); return this; }, end() {}}); return out; };
  enroll('person-1');
  const begun = await legacyCall('/profile/login', 'POST');
  const done = await legacyCall(`/profile/callback?state=${new URL(begun.headers.Location).searchParams.get('state')}&code=c`, 'GET', begun.headers['Set-Cookie'].split(';')[0]);
  const cookie = done.headers['Set-Cookie'][1].split(';')[0];
  assert.equal((await legacy.current({headers: {...admin, cookie}}))?.user, 'admin', 'the fixture is a session bound to the local Admin');

  assert.equal(await profiles.current({headers: {...admin, cookie}}), null);
  assert.equal(await profiles.forUser('admin'), null);
  assert.deepEqual(await gate('panel', '/', admin, {cookie}), {status: 303, location: stateLocation});
  assert.equal((await gate('panel', '/api/session', admin, {cookie})).status, 403);
  assert.equal((await gate('panel', '/api/omb/bots', admin, {cookie})).status, 403);
  assert.equal((await gate('omb', '/', admin, {cookie})).status, 303);
  assert.equal((await gate('omb', '/api/omb/bots', admin, {cookie})).status, 403);
  // Not even a Biz web login that happens to be called "admin" borrows the local session: its subject is another person's.
  assert.equal(await profiles.current({headers: {...biz('admin'), cookie}}), null);
  assert.equal((await gate('omb', '/', biz('admin'), {cookie})).status, 303);

  // The profile routes tell a local session what happened and sign nobody in.
  for (const [method, url] of [['GET', '/profile/sign-in'], ['GET', '/profile/sign-in?auto=1'], ['GET', '/profile/login'], ['POST', '/profile/login'],
    ['POST', '/profile/login?consent=1'], ['POST', '/profile/switch-account'], ['GET', '/profile/callback?state=s&code=c']]) {
    const page = await ask(admin, url, {method, cookie, language: 'en'});
    assert.equal(page.status, 403, `${method} ${url}`);
    assert.equal(page.headers.Location, undefined);
    assert.equal(page.headers['Set-Cookie'], undefined);
    assert.match(page.body, /role="alert">This environment only accepts Fyso Biz sign-in/);
    assert.match(page.body, /<a class="button" href="https:\/\/auth\.demo\.test\/logout">Sign out of the local account<\/a>/);
    assert.doesNotMatch(page.body, /<form|<input|password/i);
  }
  for (const [method, url] of [['POST', '/profile/handoff?redirect_uri=http://127.0.0.1:53111/callback'], ['POST', '/profile/handoff/claim'],
    ['POST', '/profile/mcp-token'], ['GET', '/profile/feedback'], ['POST', '/profile/feedback'], ['GET', '/profile/bot-model'], ['POST', '/profile/bot-model'],
    ['GET', '/profile/setup/status'], ['POST', '/profile/setup/preview'], ['POST', '/profile/setup/publish']]) {
    const out = await ask(admin, url, {method, cookie});
    assert.equal(out.status, 403, `${method} ${url}`);
    assert.equal(out.headers.Location, undefined);
  }
  assert.deepEqual(JSON.parse((await ask(admin, '/profile/status', {cookie})).body), {connected: false});
  assert.deepEqual(JSON.parse((await ask(admin, '/profile/access', {cookie})).body).capabilities, []);
  // Signing out of a local session ends nothing of anyone's.
  assert.equal(h.biz.count('oauth.token'), 1, 'only the earlier sign-in reached Biz: nothing for the local user');
  enroll('person-1');
  const person = await signIn(biz('person-1'));
  assert.equal(person.back.status, 303);
});

test('Desktop entry: the handoff and the claimed grant open a session of the same Biz subject, which the other hosts then use', async t => {
  const {h, enroll, ask, gate, profiles} = environment(t);
  const ana = biz('sub-ana', {'remote-email': 'ana@example.com', 'remote-name': 'Ana Pérez'});
  const redirect = 'http://127.0.0.1:53111/callback';

  // POST /profile/handoff: the app opens the page in the person's browser; the code comes back to the callback.
  enroll('sub-ana');
  const started = await ask(ana, `/profile/handoff?redirect_uri=${encodeURIComponent(redirect)}`, {method: 'POST'});
  assert.equal(started.status, 200);
  const {url, state} = JSON.parse(started.body);
  assert.equal(new URL(url).origin, 'https://biz.test');
  const binding = started.headers['Set-Cookie'].split(';')[0];
  const callback = await ask(ana, `/profile/callback?state=${state}&code=app-code`, {cookie: binding});
  assert.equal(callback.status, 303);
  const cookie = callback.headers['Set-Cookie'][1].split(';')[0];
  assert.equal((await profiles.current({headers: {...ana, cookie}})).subject, 'sub-ana');
  assert.equal((await profiles.forUser('sub-ana')).subject, 'sub-ana');
  // The panel and omb. open for that subject; the identity shows with the email Biz sent for the web login.
  assert.equal((await gate('panel', '/', ana, {cookie})).status, 204);
  assert.equal((await gate('omb', '/', ana, {cookie})).status, 204);
  assert.deepEqual(JSON.parse((await ask(ana, '/profile/status', {cookie})).body),
    {connected: true, subject: 'sub-ana', email: 'ana@example.com', name: 'Ana Pérez'});
  // Without them, only the subject; never another person's address.
  assert.deepEqual(JSON.parse((await ask(biz('sub-ana'), '/profile/status', {cookie})).body), {connected: true, subject: 'sub-ana'});
  assert.deepEqual(JSON.parse((await ask(biz('sub-bob', {'remote-email': 'bob@example.com'}), '/profile/status', {cookie})).body), {connected: false});

  // POST /profile/handoff/claim: the grant the app left at creation.
  const CLAIM = 'k'.repeat(43), mine = {'x-fyso-grant-claim': CLAIM}, grantFile = h.project.path('.data/ext/biz/panel-grant.json');
  const leave = (accessToken, subject, extra = {claimSecret: CLAIM}) => {
    h.biz.person(accessToken, {scenario: 'member', sub: subject, capabilities: PERSON});
    h.project.writeFile('.data/ext/biz/panel-grant.json', {origin: 'https://biz.test', clientId: 'app-client', accessToken, refreshToken: 'app-refresh',
      expiresAt: h.clock.now() + 3_600_000, connectedAt: new Date(h.clock.now()).toISOString(), ...extra});
  };
  // Whoever lacks the window's secret gets the same 404 as "nothing to claim", and the grant stays.
  leave('grant-ana', 'sub-ana');
  assert.equal((await ask(ana, '/profile/handoff/claim', {method: 'POST'})).status, 404, 'no secret');
  assert.equal((await ask({...ana, 'x-fyso-grant-claim': 'z'.repeat(43)}, '/profile/handoff/claim', {method: 'POST'})).status, 404, 'wrong secret');
  assert.ok(fs.existsSync(grantFile), 'not consumed');
  leave('grant-ana', 'sub-ana', {});
  assert.equal((await ask({...ana, ...mine}, '/profile/handoff/claim', {method: 'POST'})).status, 404, 'a file without claimSecret');
  assert.ok(fs.existsSync(grantFile));
  leave('grant-ana', 'sub-ana');
  const claimed = await ask({...ana, ...mine}, '/profile/handoff/claim', {method: 'POST'});
  assert.equal(claimed.status, 204);
  const claimCookie = claimed.headers['Set-Cookie'][0].split(';')[0];
  assert.equal((await profiles.current({headers: {...ana, cookie: claimCookie}})).subject, 'sub-ana');
  assert.equal((await gate('omb', '/', ana, {cookie: claimCookie})).status, 204);
  assert.equal((await ask({...ana, ...mine}, '/profile/handoff/claim', {method: 'POST'})).status, 404, 'one use');
  // A grant of another subject does not open this web login's session.
  leave('grant-bob', 'sub-bob');
  assert.equal((await ask({...ana, ...mine}, '/profile/handoff/claim', {method: 'POST'})).status, 403);
});

test('Desktop entry: a local Admin gets neither the handoff nor the claim, and a grant is not consumed by it', async t => {
  const {h, ask, gate, profiles} = environment(t);
  h.project.writeFile('.data/ext/biz/panel-grant.json', {origin: 'https://biz.test', clientId: 'app-client', accessToken: 'grant-ana', refreshToken: 'r',
    expiresAt: h.clock.now() + 3_600_000, connectedAt: new Date(h.clock.now()).toISOString(), claimSecret: 'k'.repeat(43)});
  h.biz.person('grant-ana', {scenario: 'member', sub: 'admin', capabilities: PERSON}); // even a grant whose subject is called "admin"
  const handoff = await ask(admin, '/profile/handoff?redirect_uri=http://127.0.0.1:53111/callback', {method: 'POST'});
  assert.equal(handoff.status, 403);
  assert.equal(handoff.headers['Set-Cookie'], undefined);
  assert.equal(h.biz.count('oauth.metadata'), 0, 'nothing was started at Biz');
  const claim = await ask({...admin, 'x-fyso-grant-claim': 'k'.repeat(43)}, '/profile/handoff/claim', {method: 'POST'});
  assert.equal(claim.status, 403);
  assert.equal(claim.headers['Set-Cookie'], undefined);
  assert.ok(fs.existsSync(h.project.path('.data/ext/biz/panel-grant.json')), 'the grant is left for the person it belongs to');
  assert.equal(await profiles.forUser('admin'), null);
  assert.equal((await gate('omb', '/', admin)).status, 303);
});

test('Browser entry on omb.: the sign-in navigation goes to Biz and back with a session for the panel and for omb.', async t => {
  const {enroll, gate, signIn, profiles} = environment(t);
  const ana = biz('sub-ana');
  const back = 'https%3A%2F%2Fomb.demo.test%2F';
  // The page the policy sends an unsigned Biz person to (access API 2), and the automatic login: both start Biz at once.
  for (const start of [['GET', `/profile/sign-in?auto=1&return_to=${back}`], ['GET', `/profile/login?return_to=${back}`], ['GET', '/profile/sign-in']]) {
    assert.equal((await gate('omb', '/', ana)).status, 303, 'no session yet');
    enroll('sub-ana');
    const {back: callback, cookie} = await signIn(ana, {start});
    assert.equal(callback.status, 303, `${start.join(' ')} ${callback.body?.match(/role="alert">([^<]*)</)?.[1]}`);
    assert.equal(callback.headers.Location, start[1].includes('return_to') ? 'https://omb.demo.test/' : '/#/extensions/biz/overview');
    assert.equal((await gate('panel', '/', ana, {cookie})).status, 204);
    assert.equal((await gate('panel', '/api/omb/bots', ana, {cookie})).status, 204);
    assert.equal((await gate('omb', '/', ana, {cookie})).status, 204);
    assert.equal((await gate('omb', '/api/omb/bots', ana, {method: 'POST', cookie})).status, 204);
    profiles.revoke({headers: {...ana, cookie}});
    assert.equal((await gate('omb', '/', ana, {cookie})).status, 303, 'signed out again');
  }
});

test('every refusal state shows its own message and action in both languages, and none offers a local login or redirects', async t => {
  const {ask} = environment(t);
  const ana = biz('sub-ana');
  const states = {
    access_denied: {en: /Fyso Biz did not authorize the sign-in/, es: /Fyso Biz no autorizó el ingreso/, action: /action="\/api\/ext\/biz\/profile\/login">.*Sign in again|Ingresar de nuevo/},
    biz_unavailable: {en: /Fyso Biz could not be reached/, es: /No se pudo contactar a Fyso Biz/, action: /action="\/api\/ext\/biz\/profile\/login">.*(Try again|Reintentar)/},
    reauthorize_required: {en: /authorization expired/, es: /autorización de Fyso Biz venció/, action: /action="\/api\/ext\/biz\/profile\/login\?consent=1">.*(Sign in again|Ingresar de nuevo)/},
    identity_mismatch: {en: /not the person signed in/, es: /no es la persona que ingresó/, action: /action="\/api\/ext\/biz\/profile\/login">.*(Sign in again|Ingresar de nuevo)/, other: true},
    panel_access_denied: {en: /does not have access to this project's panel/, es: /no tiene acceso al panel de este proyecto/, action: /action="\/api\/ext\/biz\/profile\/login">.*(Sign in again|Ingresar de nuevo)/, other: true},
    sign_in_refused: {en: /cannot open a session here/, es: /no puede abrir una sesión acá/, action: /action="\/api\/ext\/biz\/profile\/login">.*(Sign in again|Ingresar de nuevo)/},
  };
  for (const [error, {en, es, action, other}] of Object.entries(states)) {
    for (const [language, message] of [['en', en], ['es', es]]) {
      const page = await ask(ana, `/profile/sign-in?error=${error}`, {language});
      assert.equal(page.status, 200, error);
      assert.equal(page.headers.Location, undefined, `${error} does not redirect`);
      assert.match(page.body, message, `${error} ${language}`);
      assert.match(page.body.replace(/\n/g, ''), action, `${error} ${language} action`);
      // The refusals of the account itself also offer another account, as a separate action (the one above stays).
      const switchForm = /<form method="post" action="\/api\/ext\/biz\/profile\/switch-account"><button class="secondary" type="submit">(Use another Fyso Biz account|Usar otra cuenta de Fyso Biz)<\/button><\/form>/;
      assert.equal(switchForm.test(page.body), Boolean(other), `${error} ${language} another account`);
      assert.equal((page.body.match(/<form/g) || []).length, other ? 2 : 1, `${error} ${language} forms`);
      assert.doesNotMatch(page.body, /<input|password|\/logout/i, `${error} never a local login`);
      assert.match(page.headers['Content-Security-Policy'], /default-src 'none'.*form-action 'self' https:\/\/biz\.test;/);
    }
  }
  // The other account's form comes back to where the person was sent from, like the first one.
  const back = await ask(ana, '/profile/sign-in?error=panel_access_denied&return_to=https%3A%2F%2Fomb.demo.test%2F', {language: 'en'});
  assert.match(back.body, /action="\/api\/ext\/biz\/profile\/switch-account\?return_to=https%3A%2F%2Fomb\.demo\.test%2F"/);
  assert.match(back.body, /action="\/api\/ext\/biz\/profile\/login\?return_to=https%3A%2F%2Fomb\.demo\.test%2F"/);
  // The local session's state: a link to the web login's sign-out (after which Tinyauth sends the person to Biz), no form.
  for (const [language, label] of [['en', 'Sign out of the local account'], ['es', 'Cerrar la sesión local']]) {
    const page = await ask(admin, '/profile/sign-in?error=local_session_refused', {language});
    assert.equal(page.status, 403);
    assert.match(page.body, new RegExp(`<a class="button" href="https://auth.demo.test/logout">${label}</a>`));
    assert.doesNotMatch(page.body, /<form|<input|password/i);
    assert.equal(page.headers.Location, undefined);
  }
  // Each distinct text.
  const texts = new Set();
  for (const error of [...Object.keys(states), 'local_session_refused']) texts.add((await ask(ana, `/profile/sign-in?error=${error}`, {language: 'en'})).body.match(/role="alert">([^<]*)</)?.[1]);
  assert.equal(texts.size, Object.keys(states).length + 1);
});

test('Biz unavailable while finishing a sign-in is told apart, asks to retry, and the retry works in the same environment', async t => {
  const {h, enroll, gate, signIn, profiles} = environment(t);
  const ana = biz('sub-ana');
  for (const [route, spec] of [['oauth.token', fakeBiz.http(503)], ['oauth.token', fakeBiz.networkError()], ['identity', fakeBiz.http(503)]]) {
    enroll('sub-ana');
    h.biz.queue(route, spec);
    const {back, cookie} = await signIn(ana, {start: ['POST', '/profile/login']});
    assert.equal(back.status, 502, route);
    assert.equal(back.headers.Location, undefined, 'never redirects on its own');
    assert.equal(back.headers['Set-Cookie'], undefined);
    assert.match(back.body, /No se pudo contactar a Fyso Biz/);
    assert.match(back.body, /Reintentar/);
    assert.doesNotMatch(back.body, /password|<input/i);
    assert.equal(cookie, undefined);
  }
  // Biz is back: the same button signs in, and the person comes in as themselves.
  enroll('sub-ana');
  const ok = await signIn(ana);
  assert.equal(ok.back.status, 303);
  assert.equal((await profiles.current({headers: {...ana, cookie: ok.cookie}})).subject, 'sub-ana');
  assert.equal((await gate('omb', '/', ana, {cookie: ok.cookie})).status, 204);
});

test('after a refusal the person signs in with Biz again and resumes, in the same environment', async t => {
  const {h, enroll, ask, gate, signIn, profiles} = environment(t);
  const ana = biz('sub-ana');
  // Biz denies the authorization.
  const begun = await ask(ana, '/profile/login', {method: 'POST'});
  const state = new URL(begun.headers.Location).searchParams.get('state');
  const denied = await ask(ana, `/profile/callback?state=${state}&error=access_denied`, {cookie: begun.headers['Set-Cookie'].split(';')[0], language: 'en'});
  assert.equal(denied.status, 403);
  assert.match(denied.body, /did not authorize/);
  assert.equal((await gate('omb', '/', ana)).status, 303, 'still no session, and still Biz (not local) that signs in');
  // Biz answers with another person's grant: the sign-in is refused, no session, the grant is not kept.
  enroll('sub-bob');
  const wrong = await signIn(ana);
  assert.equal(wrong.back.status, 403);
  assert.match(wrong.back.body, /not the person signed in|no es la persona que ingresó/);
  assert.equal(wrong.cookie, undefined);
  assert.equal(await profiles.forUser('sub-ana'), null);
  assert.equal(await profiles.forUser('sub-bob'), null);
  assert.equal((await gate('panel', '/', ana)).status, 303);
  // The consent form of an expired authorization starts Biz with prompt=consent; the sign-in then opens a session.
  const again = await ask(ana, '/profile/login?consent=1', {method: 'POST'});
  assert.equal(new URL(again.headers.Location).searchParams.get('prompt'), 'consent');
  enroll('sub-ana');
  const resumed = await signIn(ana);
  assert.equal(resumed.back.status, 303);
  assert.equal((await gate('panel', '/', ana, {cookie: resumed.cookie})).status, 204);
  assert.equal((await gate('omb', '/', ana, {cookie: resumed.cookie})).status, 204);
  assert.ok(h.biz.count('identity') >= 2);
});

test('account switch: a new Biz web login with another subject reuses nothing of the previous one', async t => {
  const {h, enroll, ask, gate, signIn, profiles} = environment(t);
  const ana = biz('sub-ana'), bob = biz('sub-bob');
  enroll('sub-ana', ['app:panel', 'app:omb', 'action:bots:list']);
  const first = await signIn(ana);
  assert.equal((await gate('panel', '/api/omb/bots', ana, {cookie: first.cookie})).status, 204);
  assert.equal((await gate('omb', '/', ana, {cookie: first.cookie})).status, 204);

  // The browser keeps Ana's panel cookie, but the web login is now Bob's.
  assert.equal(await profiles.current({headers: {...bob, cookie: first.cookie}}), null);
  assert.equal(await profiles.forUser('sub-bob'), null);
  assert.deepEqual(await gate('panel', '/', bob, {cookie: first.cookie}), {status: 303, location: '/api/ext/biz/profile/login'});
  assert.equal((await gate('panel', '/api/omb/bots', bob, {cookie: first.cookie})).status, 403);
  assert.equal((await gate('omb', '/', bob, {cookie: first.cookie})).status, 303);
  assert.equal((await gate('omb', '/api/omb/bots', bob, {cookie: first.cookie})).status, 403);
  assert.deepEqual(JSON.parse((await ask(bob, '/profile/status', {cookie: first.cookie})).body), {connected: false});
  assert.deepEqual(JSON.parse((await ask(bob, '/profile/access', {cookie: first.cookie})).body).capabilities, []);
  // Signing out as Bob does not end Ana's session either.
  profiles.revoke({headers: {...bob, cookie: first.cookie}});
  assert.equal((await profiles.current({headers: {...ana, cookie: first.cookie}})).subject, 'sub-ana');

  // Bob signs in fresh, and gets only Bob's capabilities (no omb.).
  enroll('sub-bob', ['app:panel', 'action:feedback:submit'], {departments: []});
  const second = await signIn(bob, {start: ['GET', '/profile/login']});
  assert.equal(second.back.status, 303);
  assert.notEqual(second.cookie, first.cookie);
  assert.equal((await profiles.current({headers: {...bob, cookie: second.cookie}})).subject, 'sub-bob');
  const granted = async (headers, cookie) => JSON.parse((await ask(headers, '/profile/access', {cookie})).body).capabilities;
  const bobs = await granted(bob, second.cookie);
  assert.ok(bobs.includes('app:panel') && bobs.includes('action:feedback:submit'));
  assert.ok(!bobs.includes('app:omb'), 'nothing of Ana\'s permissions');
  assert.equal((await gate('panel', '/', bob, {cookie: second.cookie})).status, 204);
  assert.equal((await gate('panel', '/api/omb/bots', bob, {cookie: second.cookie})).status, 403);
  assert.equal((await gate('omb', '/', bob, {cookie: second.cookie})).status, 403);
  // And Ana's cookie still does not open Bob's session, nor Bob's cookie Ana's.
  assert.equal(await profiles.current({headers: {...bob, cookie: first.cookie}}), null);
  assert.equal(await profiles.current({headers: {...ana, cookie: second.cookie}}), null);
  assert.equal((await profiles.forUser('sub-bob')).subject, 'sub-bob');
  assert.equal((await profiles.forUser('sub-ana')).subject, 'sub-ana');
  assert.ok((await granted(ana, first.cookie)).includes('app:omb'));
  });

test('switch account: a person Biz denies the panel picks another Biz account, and the denied session is gone', async t => {
  const {h, enroll, ask, gate, signIn, profiles} = environment(t);
  const ana = biz('sub-ana'), bob = biz('sub-bob');
  const back = 'https%3A%2F%2Fomb.demo.test%2F';
  // Ana signs in, and Biz grants her no panel.
  enroll('sub-ana', ['action:bots:list']);
  const first = await signIn(ana);
  assert.equal(first.back.status, 303);
  assert.deepEqual(await gate('panel', '/', ana, {cookie: first.cookie}), {status: 303, location: '/api/ext/biz/profile/sign-in?error=panel_access_denied'});
  // "Sign in again" is bound to her: Biz answering with Bob is refused, and her denied session stays (the reason for the new action).
  enroll('sub-bob');
  const again = await signIn(ana);
  assert.equal(again.back.status, 403);
  assert.match(again.back.body, /not the person signed in|no es la persona que ingresó/);
  assert.equal((await profiles.current({headers: {...ana, cookie: first.cookie}})).subject, 'sub-ana');

  // The page's other action: it is public for a person with no session (the callback arrives anonymous) and for the denied one.
  assert.equal((await gate('panel', '/api/ext/biz/profile/switch-account', ana, {method: 'POST', cookie: first.cookie})).status, 204);
  const switched = await ask(ana, `/profile/switch-account?return_to=${back}`, {method: 'POST', cookie: first.cookie});
  assert.equal(switched.status, 303);
  assert.equal(new URL(switched.headers.Location).origin, 'https://biz.test');
  // The 303 carries both cookies: the cleared session (the whole domain's) and the new binding (host-only).
  const [cleared, hostOnly, binding] = switched.headers['Set-Cookie'];
  assert.match(hostOnly, /^__Host-fyso_biz_profile=; Path=\/; .*Max-Age=0/);
  assert.match(cleared, /^__Secure-fyso_biz_profile=; Path=\/; Domain=demo\.test; .*Max-Age=0/);
  assert.match(binding, /^__Host-fyso_biz_profile_state=[^;]+; Path=\/; HttpOnly/);
  assert.doesNotMatch(binding, /Domain=/);
  // Ana's session is gone, in memory and in the store.
  assert.equal(await profiles.current({headers: {...ana, cookie: first.cookie}}), null);
  assert.equal(await profiles.forUser('sub-ana'), null);
  assert.equal((await checkSession(profiles, {cookie: first.cookie})).status, 303);
  assert.equal((await gate('panel', '/', ana, {cookie: first.cookie})).status, 303, 'the old cookie is nothing');

  // The browser has no session now: the callback reaches the extension with no Remote-User, and Biz signs in Bob.
  const state = new URL(switched.headers.Location).searchParams.get('state');
  enroll('sub-bob');
  const done = await ask({}, `/profile/callback?state=${state}&code=c`, {cookie: binding.split(';')[0]});
  assert.equal(done.status, 303, done.body?.match(/role="alert">([^<]*)</)?.[1]);
  assert.equal(done.headers.Location, 'https://omb.demo.test/', 'back to where the person was sent from');
  const cookie = done.headers['Set-Cookie'][1].split(';')[0];
  assert.notEqual(cookie, first.cookie);
  assert.equal((await profiles.current({headers: {...bob, cookie}})).subject, 'sub-bob');
  assert.equal(await profiles.current({headers: {...ana, cookie}}), null, 'the new session is Bob\'s only');
  assert.equal((await profiles.forUser('sub-bob')).subject, 'sub-bob');
  assert.equal(await profiles.forUser('sub-ana'), null);
  assert.deepEqual(JSON.parse((await ask(bob, '/profile/status', {cookie})).body), {connected: true, subject: 'sub-bob'});
  assert.equal((await gate('panel', '/', bob, {cookie})).status, 204);
  assert.equal((await gate('omb', '/', bob, {cookie})).status, 204);
});

test('switch account: the old session ends only once Biz is reachable, and a callback of another browser is not accepted', async t => {
  const {h, enroll, ask, signIn, profiles} = environment(t);
  const ana = biz('sub-ana');
  enroll('sub-ana');
  const {cookie} = await signIn(ana);
  // Biz is down when the new sign-in starts: the page with its retry, and nothing of the session is lost.
  h.biz.queue('oauth.metadata', fakeBiz.http(503));
  const down = await ask(ana, '/profile/switch-account', {method: 'POST', cookie, language: 'en'});
  assert.equal(down.status, 502);
  assert.equal(down.headers['Set-Cookie'], undefined);
  assert.match(down.body, /could not be reached/);
  assert.equal((await profiles.current({headers: {...ana, cookie}})).subject, 'sub-ana');
  // The callback of a switch started elsewhere (no binding cookie of its own) opens nothing.
  const begun = await ask(ana, '/profile/switch-account', {method: 'POST', cookie});
  assert.equal(begun.status, 303);
  enroll('sub-bob');
  const foreign = await ask({}, `/profile/callback?state=${new URL(begun.headers.Location).searchParams.get('state')}&code=c`);
  assert.equal(foreign.status, 400);
  assert.equal(foreign.headers['Set-Cookie'], undefined);
});

test('two live sessions of one subject: omb. follows the request\'s own cookie, and agrees with the panel for it', async t => {
  const {enroll, gate, signIn} = environment(t);
  const ana = biz('sub-ana');
  // Two grants of Ana (two browsers, or a desktop window and a browser) whose permissions differ.
  enroll('sub-ana', ['app:panel', 'app:omb', 'action:bots:list'], {departments: []});
  const withOmb = await signIn(ana);
  enroll('sub-ana', ['app:panel'], {departments: []});
  const without = await signIn(ana);
  assert.notEqual(withOmb.cookie, without.cookie);
  // `without` was loaded last: a lookup by subject would answer with it for both cookies.
  for (const [cookie, allowed] of [[withOmb.cookie, true], [without.cookie, false], [withOmb.cookie, true]]) {
    const panel = (await gate('panel', '/api/omb/bots', ana, {cookie})).status;
    const omb = (await gate('omb', '/', ana, {cookie})).status;
    const chat = (await gate('omb', '/api/chat', ana, {cookie, method: 'POST'})).status;
    assert.deepEqual([panel, omb, chat], allowed ? [204, 204, 204] : [403, 403, 403], `cookie of the session ${allowed ? 'with' : 'without'} app:omb`);
  }
  // A request that carries no cookie (nothing the managed gateway sends) is nobody here, however many sessions the subject holds.
  assert.equal((await gate('omb', '/', ana)).status, 303);
});

test('local mode (panel publication): the profile cookie is host-only, so omb. finds the web login\'s session by Remote-User', async t => {
  const {h, enroll} = environment(t);
  const env = {...h.env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'};
  assert.equal(bizManaged(env), false);
  const profiles = profileSessions({env, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}, log() {}});
  const policy = projectPolicy({env, profiles, access: h.access, root: h.root, now: h.clock.now});
  const gate = async (host, urlPath, headers) => {
    const out = {};
    await policy({headers: {...headers, 'x-fyso-policy-host': `${host}.demo.test`, 'x-fyso-policy-path': urlPath, 'x-forwarded-method': 'GET'}},
      {writeHead(status) { out.status = status; return {end() {}}; }});
    return out.status;
  };
  const call = async (url, method, headers, cookie) => {
    const out = {};
    await profiles.handle({url, method, headers: {...headers, cookie}}, {writeHead(status, responseHeaders) { Object.assign(out, {status, headers: responseHeaders}); return this; }, end() {}});
    return out;
  };
  const person = {'remote-user': 'admin', 'remote-email': 'admin@demo.test'};
  enroll('person-1');
  const begun = await call('/profile/login', 'POST', person);
  const done = await call(`/profile/callback?state=${new URL(begun.headers.Location).searchParams.get('state')}&code=c`, 'GET', person, begun.headers['Set-Cookie'].split(';')[0]);
  const cookie = done.headers['Set-Cookie'][1].split(';')[0];
  assert.match(done.headers['Set-Cookie'][1], /^__Host-fyso_biz_profile=/);
  assert.equal(await gate('omb', '/', person), 204, 'no cookie reaches omb.: the session is found by the web login\'s user');
  assert.equal(await gate('omb', '/', {'remote-user': 'someone-else'}), 303);
  // The same person asks for another account: no session is left to be bound to, the new one is the web login's user again.
  const switched = await call('/profile/switch-account', 'POST', person, cookie);
  assert.equal(switched.status, 303);
  assert.equal(await profiles.forUser('admin'), null);
  assert.equal(await gate('omb', '/', person), 303);
  enroll('person-2');
  const finished = await call(`/profile/callback?state=${new URL(switched.headers.Location).searchParams.get('state')}&code=c`, 'GET', person, switched.headers['Set-Cookie'][1].split(';')[0]);
  assert.equal(finished.status, 303);
  assert.equal((await profiles.forUser('admin')).subject, 'person-2');
  assert.equal(await gate('omb', '/', person), 204);
});

test('the agent grant is independent of the people\'s sign-in: nothing reads it, changes it, or opens a session with it', async t => {
  const {h, enroll, ask, gate, signIn, profiles} = environment(t);
  const file = h.project.path('.data/ext/biz/oauth.json');
  h.project.writeFile('.data/ext/biz/oauth.json', {origin: 'https://biz.test', clientId: 'agent-client', accessToken: 'agent-token', refreshToken: 'agent-refresh',
    expiresAt: h.clock.now() + 8 * 3_600_000, connectedAt: new Date(h.clock.now()).toISOString()});
  h.biz.person('agent-token', {scenario: 'admin', sub: 'sub-ana'}); // the agent token even belongs to the same person: still not a session
  const before = fs.readFileSync(file);
  const ana = biz('sub-ana');

  // Connected agent, nobody signed in: there is no person's session, and no host opens.
  assert.equal(h.store.status().connected, true);
  assert.equal(await profiles.current({headers: ana}), null);
  assert.equal(await profiles.forUser('sub-ana'), null);
  assert.equal((await gate('panel', '/', ana)).status, 303);
  assert.equal((await gate('omb', '/', ana)).status, 303);
  assert.equal((await gate('omb', '/api/omb/bots', ana)).status, 403);
  assert.equal((await ask(ana, '/profile/status')).body, JSON.stringify({connected: false}));

  // A person signs in, uses the panel and signs out.
  enroll('sub-ana');
  const {cookie} = await signIn(ana);
  assert.equal((await gate('omb', '/', ana, {cookie})).status, 204);
  assert.equal((await ask(ana, '/profile/logout', {method: 'POST', cookie})).status, 204);
  assert.equal(await profiles.forUser('sub-ana'), null);
  // The agent grant is as it was, still the agent's, and was never sent to Biz for a person's questions.
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(h.store.status().connected, true);
  assert.equal(await h.store.accessToken(), 'agent-token');
  assert.deepEqual(h.biz.callsTo().filter(call => call.token === 'agent-token'), []);
  assert.deepEqual(h.biz.callsTo('identity').map(call => call.token), ['tok-1']);
  // The agent's own login on the biz. host stays a separate permission of the person's session.
  // Without a session of their own nothing opens (the agent grant does not stand in): the login is sent to the panel's sign-in,
  // coming back to itself, and nothing else is answered at all.
  const noSession = await gate('biz', '/login', ana);
  assert.equal(noSession.status, 303, 'without a session of their own nothing opens: the agent grant does not stand in');
  assert.match(noSession.location, /\/api\/ext\/biz\/profile\/login\?return_to=/);
  assert.equal((await gate('biz', '/callback', ana)).status, 403);
  assert.equal((await gate('biz', '/login', ana, {method: 'POST'})).status, 403);
  enroll('sub-ana', ['app:panel', 'action:biz:connect-agent']);
  const admin = await signIn(ana);
  assert.equal((await gate('biz', '/login', ana, {cookie: admin.cookie})).status, 204);
  assert.equal((await gate('biz', '/callback', ana, {cookie: admin.cookie})).status, 204);
  assert.equal((await gate('biz', '/other', ana, {cookie: admin.cookie})).status, 403);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.ok(admin.cookie);
});

// ---- The extension's own session (D115, FYSO_AUTH_MODE=managed) -------------------------------------------------
// In a managed environment Tinyauth is never asked: the gateway's session.caddy forwards every browser request to
// `GET /session/check`, which names the person from the extension's own cookie.

/** `/session/check` as the gateway calls it: the original method, host and URI, and the browser's cookies. */
async function checkSession(profiles, {host = 'panel.demo.test', uri = '/', method = 'GET', cookie} = {}) {
  const out = {};
  await profiles.sessionCheck({headers: {'x-forwarded-method': method, 'x-forwarded-host': host, 'x-forwarded-uri': uri, ...(cookie ? {cookie} : {})}},
    {writeHead(status, headers) { Object.assign(out, {status, headers: headers ?? {}}); return this; }, end(body) { out.body = body; }});
  return out;
}
/** The identity the gateway copies from a 2xx answer, as the headers the policy and the profile routes then see. */
const copied = answer => Object.fromEntries(['Remote-User', 'Remote-Name', 'Remote-Email', 'Remote-Groups', 'X-Fyso-Session-Public']
  .filter(name => answer.headers[name] !== undefined).map(name => [name.toLowerCase(), answer.headers[name]]));

test('managed session: a person with no web identity signs in through the sign-in routes and is then the same person on every host', async t => {
  const {h, enroll, ask, gate, signIn, profiles} = environment(t);
  const check = (options) => checkSession(profiles, options);

  // Nobody is signed in: a page goes to the sign-in page (an app host's, to the panel's, coming back), an API gets its state.
  assert.deepEqual([(await check()).status, (await check()).headers.Location], [303, '/extensions/biz/sign-in']);
  assert.equal((await check({host: 'omb.demo.test'})).headers.Location,
    'https://panel.demo.test/extensions/biz/sign-in?return_to=https%3A%2F%2Fomb.demo.test%2F');
  assert.equal((await check({uri: '/extensions/biz/panel/page.js?v=1'})).headers.Location, '/extensions/biz/sign-in?return_to=%2Fextensions%2Fbiz%2Fpanel%2Fpage.js%3Fv%3D1');
  for (const options of [{uri: '/api/session'}, {uri: '/api/omb/bots', host: 'omb.demo.test'}, {uri: '/config/project.json'}, {method: 'POST', uri: '/'}]) {
    const out = await check(options);
    assert.equal(out.status, 401, JSON.stringify(options));
    assert.deepEqual(JSON.parse(out.body), {state: 'sign_in_required'});
  }
  // Only the sign-in routes of the panel host are let through without a person, and only those.
  const open = [['GET', '/extensions/biz/sign-in?auto=1'], ['GET', '/extensions/biz/oauth/callback?state=s&code=c'], ['GET', '/api/ext/biz/profile/sign-in?error=x'],
    ['GET', '/api/ext/biz/profile/login'], ['POST', '/api/ext/biz/profile/login'], ['POST', '/api/ext/biz/profile/switch-account?return_to=x'],
    ['POST', '/api/ext/biz/profile/handoff?redirect_uri=x'], ['POST', '/api/ext/biz/profile/handoff/claim'], ['GET', '/api/ext/biz/profile/status']];
  for (const [method, uri] of open) {
    const out = await check({method, uri});
    assert.deepEqual([out.status, out.headers['X-Fyso-Session-Public'], out.headers['Remote-User']], [204, 'biz', undefined], `${method} ${uri}`);
    assert.equal((await check({method, uri, host: 'omb.demo.test'})).headers['X-Fyso-Session-Public'], undefined, `${uri} on another host`);
  }
  for (const [method, uri] of [['POST', '/api/ext/biz/profile/mcp-token'], ['GET', '/api/ext/biz/profile/setup/status'], ['POST', '/api/ext/biz/profile/feedback'],
    ['GET', '/api/ext/biz/profile/bot-model'], ['GET', '/api/panel-access'], ['POST', '/api/ext/biz/profile/logout'], ['GET', '/api/ext/biz/profile/callback'],
    ['GET', '/api/ext/biz/profile/login/x'], ['POST', '/extensions/biz/sign-in'], ['GET', '/api/ext/other/profile/status']]) {
    assert.equal((await check({method, uri})).headers['X-Fyso-Session-Public'], undefined, `${method} ${uri}`);
  }
  // The policy that runs after it accepts the same routes with that mark, and nothing else without a person.
  const marked = {'x-fyso-session-public': 'biz'};
  assert.equal((await gate('panel', '/api/ext/biz/profile/status', marked)).status, 204);
  assert.equal((await gate('panel', '/api/ext/biz/profile/login', marked, {method: 'POST'})).status, 204);
  assert.equal((await gate('panel', '/api/ext/biz/profile/switch-account', marked, {method: 'POST'})).status, 204);
  assert.equal((await gate('panel', '/api/ext/biz/profile/switch-account', marked)).status, 401, 'a GET is no route');
  assert.equal((await gate('panel', '/api/ext/biz/profile/status', {})).status, 401, 'no mark, no person');
  assert.equal((await gate('panel', '/api/ext/biz/profile/status', {'x-fyso-session-public': 'other'})).status, 401);
  assert.equal((await gate('panel', '/api/ext/biz/profile/mcp-token', marked, {method: 'POST'})).status, 401);
  assert.equal((await gate('omb', '/api/ext/biz/profile/status', marked)).status, 401);
  assert.equal((await gate('panel', '/api/omb/bots', marked)).status, 401);

  // The sign-in itself needs no web identity: no Remote-User at all, the binding cookie is the browser's.
  assert.equal((await ask({}, '/profile/status')).body, JSON.stringify({connected: false}));
  enroll('sub-ana');
  const {begun, back, cookie} = await signIn({});
  assert.equal(begun.status, 303);
  assert.equal(back.status, 303);
  assert.match(begun.headers['Set-Cookie'], /^__Host-fyso_biz_profile_state=[^;]+; Path=\/; HttpOnly/, 'the binding stays host-only');
  assert.doesNotMatch(begun.headers['Set-Cookie'], /Domain=/);
  assert.match(back.headers['Set-Cookie'][1], /^__Secure-fyso_biz_profile=[^;]+; Path=\/; Domain=demo\.test; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);

  // The session check now names the Biz subject (the one the remote MCP token reports), in this organization.
  const named = await check({cookie, uri: '/api/session'});
  assert.equal(named.status, 204);
  assert.deepEqual(copied(named), {'remote-user': 'sub-ana', 'remote-groups': 'acme'});
  const ana = copied(named);
  assert.equal(bizIdentity(h.env, ana)?.subject, 'sub-ana', 'what the policy and the profile routes read');
  assert.equal((await check({cookie, host: 'omb.demo.test'})).headers['Remote-User'], 'sub-ana', 'the cookie covers the other hosts');
  assert.equal((await check({cookie, method: 'POST', uri: '/api/ext/biz/profile/login'})).headers['Remote-User'], 'sub-ana');
  // The policy decides by that same subject: the panel, and omb. through the session of that subject.
  assert.equal((await gate('panel', '/', ana, {cookie})).status, 204);
  assert.equal((await gate('omb', '/', ana, {cookie})).status, 204);
  assert.equal((await gate('panel', '/', {...ana, 'remote-user': 'sub-bob'}, {cookie})).status, 303, 'a session is of its own subject only');
  assert.deepEqual(JSON.parse((await ask(ana, '/profile/status', {cookie})).body), {connected: true, subject: 'sub-ana'});
  assert.equal((await ask({}, '/profile/status', {cookie})).body, JSON.stringify({connected: false}), 'a request the gateway named nobody for is nobody');
  assert.equal(JSON.parse((await ask(ana, '/profile/access', {cookie})).body).capabilities.includes('app:panel'), true);

  // A grant of another subject never merges into the live session: Ana stays, the grant is not kept.
  enroll('sub-bob');
  const other = await signIn(ana);
  assert.equal(other.back.status, 403);
  assert.match(other.back.body, /not the person signed in|no es la persona que ingresó/);
  assert.equal(other.cookie, undefined);
  assert.equal((await check({cookie})).headers['Remote-User'], 'sub-ana');

  // Switching account is signing out, then in anew. The sign-out clears the cookie of the whole domain.
  const out = await ask(ana, '/profile/logout', {method: 'POST', cookie});
  assert.equal(out.status, 204);
  assert.match(out.headers['Set-Cookie'][0], /^__Secure-fyso_biz_profile=; Path=\/; Domain=demo\.test; .*Max-Age=0/);
  assert.equal((await check({cookie})).status, 303);
  assert.equal(await profiles.forUser('sub-ana'), null);
  enroll('sub-bob');
  const bob = await signIn({});
  const bobCheck = await check({cookie: bob.cookie});
  assert.equal(bobCheck.headers['Remote-User'], 'sub-bob');
  assert.equal((await gate('omb', '/', copied(bobCheck), {cookie: bob.cookie})).status, 204);
  assert.equal((await check({cookie})).status, 303, 'the first person\'s cookie is still nothing');
});

test('managed session: a session of another user, a bound-to-local one and Biz-side ends are not people', async t => {
  const {h, enroll, ask, signIn, profiles} = environment(t);
  const ana = biz('sub-ana');
  enroll('sub-ana');
  const {cookie} = await signIn(ana);
  assert.equal((await checkSession(profiles, {cookie})).status, 204);
  // The session ends when it lasts no longer: nobody, with the sign-in page for a navigation.
  h.clock.advance(31 * 24 * 60 * 60 * 1000);
  assert.deepEqual([(await checkSession(profiles, {cookie})).status, (await checkSession(profiles, {cookie, uri: '/api/session'})).status], [303, 401]);
  // A session bound to a user that is not its subject (the other mode's, same store) is none.
  const legacy = profileSessions({env: {...h.env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}, log() {}});
  const call = async (url, method, cookie) => { const out = {}; await legacy.handle({url, method, headers: {...admin, cookie}}, {writeHead(status, headers) { Object.assign(out, {status, headers}); return this; }, end() {}}); return out; };
  enroll('person-1');
  const started = await call('/profile/login', 'POST');
  const done = await call(`/profile/callback?state=${new URL(started.headers.Location).searchParams.get('state')}&code=c`, 'GET', started.headers['Set-Cookie'].split(';')[0]);
  const bound = done.headers['Set-Cookie'][1].split(';')[0].replace('__Host-', '__Secure-');
  assert.equal((await legacy.current({headers: {...admin, cookie: done.headers['Set-Cookie'][1].split(';')[0]}}))?.user, 'admin', 'the fixture is a session bound to the local Admin');
  assert.equal((await checkSession(profiles, {cookie: bound})).status, 303);
});

test('managed session: names and emails Biz gave reach the gateway as headers, safely; the cookie is host-only without a managed mode', async t => {
  const {h, enroll, signIn, profiles} = environment(t);
  const subject = 'sub-ana';
  enroll(subject);
  h.biz.always('identity', () => fakeBiz.ok({sub: subject, scope: 'framework_access', organization: 'acme', nombre: 'José\r\nX-Evil: 1 \u0000Pérez', email: 'ana@example.com'}));
  const {cookie} = await signIn({});
  const named = await checkSession(profiles, {cookie});
  assert.equal(named.headers['Remote-Email'], 'ana@example.com');
  assert.doesNotMatch(named.headers['Remote-Name'], /[\r\n\u0000]/);
  assert.equal(Buffer.from(named.headers['Remote-Name'], 'latin1').toString('utf8'), 'JoséX-Evil: 1 Pérez');

  // Panel publication keeps the web login: the extension has no session check, and its cookie stays host-only (__Host-).
  const publication = profileSessions({env: {...h.env, FYSO_PUBLICATION_SERVICE: 'https://publish.test'}, now: h.clock.now, access: h.access, auth: h.store, managedSetup: {}, log() {}});
  assert.equal((await checkSession(publication, {cookie})).status, 404);
  const answered = {};
  await publication.handle({url: '/profile/logout', method: 'POST', headers: {'remote-user': 'someone'}}, {writeHead(status, headers) { Object.assign(answered, {status, headers}); return this; }, end() {}});
  assert.equal(answered.headers['Set-Cookie'].length, 1);
  assert.match(answered.headers['Set-Cookie'][0], /^__Host-fyso_biz_profile=; Path=\/; HttpOnly/);
  assert.doesNotMatch(answered.headers['Set-Cookie'][0], /Domain=/);
});
