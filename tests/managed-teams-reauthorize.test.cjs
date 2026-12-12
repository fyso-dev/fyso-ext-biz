// An installed extension update must not fail because Biz asks the person to authorize again: the
// connection hook (managed-teams.cjs) tries the OAuth refresh once, and when consent is needed it keeps
// the project untouched, records a pending marker, exits 0 and resumes by itself after the new consent.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {spawn} = require('node:child_process');

const ORG = 'acme';
const HOOK = path.join(__dirname, '../extensions/biz/managed-teams.cjs');
const DATA_FILES = ['project/biz-teams.json', 'project/bots/managed.json', 'project/bots/team.yaml'];

/** The Biz team's export: its package (one agent named after the team) at version 3. */
const exported = ({equipo_id: id, nombre}) => ({equipo: {id, version: 3}, paquete: {formato: 'omb-team/1', departamento: nombre, firma: `${nombre}-v3`, team: `bots:\n  - name: ${nombre}Bot\n`, skills: []}});

/**
 * A local Fyso Biz: the OAuth metadata and token endpoints, the MCP route (`/mcp`) and the access report.
 * `accepted` holds the agent access tokens Biz still honours and `acceptedProfile` the profile ones; every
 * other bearer is answered 401. `refresh` decides how the token endpoint answers a refresh_token grant.
 */
async function fakeBiz({accepted = [], acceptedProfile = [], refresh = 'ok', trustRenewed = true, unauthorized = 'reauthorize_required', initialize = null, organization = ORG, flagged = [], teams = false, refuseExport = [], refuseTeams = [], packages = false, dropExport = [], refuseInitializeAfter = null} = {}) {
  // `dropExport` cuts the connection on the first export of those teams; `refuseInitializeAfter: n` answers every `initialize` after the n-th with the 401.
  // `teams` lists the departments' teams (`true`: just e2); `refuseTeams` narrows `refuseExport` to those teams; `packages` makes every export carry a package.
  const state = {refuseExport: new Set(refuseExport), refuseTeams: new Set(refuseTeams), dropExport: new Set(dropExport), refuseInitializeAfter, teams: teams === true ? [{equipo_id: 'e2', nombre: 'Ventas'}] : teams, accepted: new Set(accepted), acceptedProfile: new Set(acceptedProfile), refresh, trustRenewed, unauthorized, initialize, organization, flagged: new Set(flagged), log: [], issued: 0};
  const count = what => state.log.filter(entry => entry.what === what).length;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      const send = (status, body) => {
        res.writeHead(status, {'Content-Type': 'application/json'});
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      const url = new URL(req.url, state.url);
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return send(200, {authorization_endpoint: `${state.url}/authorize`, token_endpoint: `${state.url}/token`,
          registration_endpoint: `${state.url}/register`, code_challenge_methods_supported: ['S256']});
      }
      if (url.pathname === '/token') {
        const params = new URLSearchParams(raw);
        state.log.push({what: 'refresh', refreshToken: params.get('refresh_token'), clientId: params.get('client_id')});
        if (state.refresh === 'refused') return send(400, {error: 'invalid_grant'});
        if (state.refresh === 'down') return send(503, {error: 'temporarily_unavailable'});
        const token = `renewed-${++state.issued}`;
        // The agent and the profile grants are told apart by their client.
        if (state.trustRenewed) (params.get('client_id') === 'profile-client' ? state.acceptedProfile : state.accepted).add(token);
        return send(200, {access_token: token, token_type: 'Bearer', refresh_token: `next-${state.issued}`, expires_in: 3600});
      }
      if (url.pathname === '/oauth/framework-access') {
        state.log.push({what: 'report', bearer});
        if (!state.acceptedProfile.has(bearer)) return send(401, {error: state.unauthorized});
        // Biz can also answer 200 and ask to authorize again: an old grant whose identity it cannot recover.
        if (state.flagged.has(bearer)) return send(200, {capabilities: [], reauthorize_required: true});
        return send(200, {capabilities: ['app:panel'], admin: true, departments: [], policy: null});
      }
      if (url.pathname === '/mcp' || url.pathname === '/api/mcp') {
        const message = JSON.parse(raw || '{}');
        state.log.push({what: message.method, bearer});
        if (!state.accepted.has(bearer)) return send(401, {error: state.unauthorized});
        if (message.method === 'initialize' && state.refuseInitializeAfter !== null && count('initialize') > state.refuseInitializeAfter) return send(401, {error: state.unauthorized});
        if (message.method === 'initialize' && state.initialize) return send(state.initialize.status, state.initialize.body);
        if (message.method === 'notifications/initialized') return send(202);
        // A team's own request can be refused after `initialize` went through.
        const team = message.params?.arguments?.equipo_id;
        if (message.params?.name === 'exportar_equipo' && state.dropExport.delete(team)) return req.socket.destroy();
        if (message.params?.name === 'exportar_equipo' && state.refuseExport.has(bearer) && (!state.refuseTeams.size || state.refuseTeams.has(team))) return send(401, {error: state.unauthorized});
        const result = {
          initialize: {protocolVersion: '2025-03-26', capabilities: {}},
          'tools/list': {tools: [{name: 'departamentos_framework'}, {name: 'listar_equipos'}]},
          'tools/call': {structuredContent: message.params?.name === 'listar_equipos' ? {equipos: []}
            : message.params?.name === 'exportar_equipo' ? (packages ? exported(state.teams.find(t => t.equipo_id === team)) : {})
              : {organizacion: state.organization, departamentos: state.teams ? [{departamento_id: 'd1', nombre: 'Ventas', equipos: state.teams}] : []}},
        }[message.method];
        return result ? send(200, {jsonrpc: '2.0', id: message.id, result}) : send(404);
      }
      send(404);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${server.address().port}`;
  return {...state, state, count, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })};
}

/** A project folder with both grants saved against `biz`, the framework helpers the hook needs and local team files. */
function workspace(t, biz, {agent = {accessToken: 'stale', refreshToken: 'r1'}, profile = {accessToken: 'profile-stale', refreshToken: 'p1'}} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-reauth-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const dir = path.join(root, 'ext', 'biz');
  fs.mkdirSync(dir, {recursive: true});
  const grant = (file, clientId, fields) => fields && fs.writeFileSync(path.join(dir, file), JSON.stringify({
    origin: biz.url, clientId, expiresAt: Date.now() + 3600 * 1000, connectedAt: new Date().toISOString(), ...fields}));
  grant('oauth.json', 'agent-client', agent);
  grant('profile-oauth.json', 'profile-client', profile);
  for (const [file, content] of Object.entries({
    'framework/scripts/managed-bots.cjs': "exports.record = ({root, owner, departments, bots}) => require('node:fs').writeFileSync(require('node:path').join(root, 'project/bots/managed.json'), JSON.stringify({[owner]: {departments, bots, delivered: true}}));\n",
    'framework/scripts/team-template.cjs': 'module.exports = {};\n',
    'project/bots/team.yaml': JSON.stringify({teams: [{name: 'Ventas'}], bots: [{name: 'Vendedor', team: 'Ventas'}]}),
    'project/bots/managed.json': JSON.stringify({biz: {departments: ['Ventas'], bots: ['Vendedor']}}),
    'project/biz-teams.json': JSON.stringify({departments: {Ventas: {equipoId: 'e1', version: 2, managed: true, bots: ['Vendedor']}}}),
  })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    fs.writeFileSync(path.join(root, file), content);
  }
  const env = {PATH: process.env.PATH, TMPDIR: os.tmpdir(), FYSO_DATA: root, FYSO_BIZ_URL: biz.url, FYSO_BIZ_ACCESS_ORGANIZATION: ORG,
    FYSO_WEB_DOMAIN: 'project.test', FYSO_HTTP_PORT: '8080'};
  const digest = () => Object.fromEntries(DATA_FILES.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]));
  const marker = path.join(dir, 'managed-teams-pending.json');
  return {root, dir, env, digest, marker, pending: () => { try { return JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { return null; } },
    saved: file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))};
}

/** Run a Node script as the connection hook does (a child process; the fake Biz answers from this one). */
function node(script, args, {cwd, env}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {cwd, env, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({status, stdout, stderr}));
  });
}
const hook = work => node(HOOK, [], {cwd: work.root, env: work.env});
// The connection hook (connect.cjs) with only its managed-teams step, as `mise run up` and an update run it.
const connectHook = work => node(path.join(__dirname, 'helpers/connect-hook.cjs'), [], {cwd: work.root, env: work.env});
const resultOf = output => JSON.parse(output.stdout.trim().split('\n').at(-1));

test('regression: an update followed by 401 reauthorize_required on the first MCP request is not a failure', async t => {
  // The agent's refresh is refused too: only a new consent can recover it.
  const biz = await fakeBiz({refresh: 'refused', acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const before = work.digest();
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.doesNotMatch(output.stderr, /managed teams failed|biz_http_error/);
  assert.match(output.stderr, /extension installed; team sync pending reauthorization.*agent grant/i);
  assert.deepEqual(resultOf(output).pending, {reason: 'reauthorize_required', grant: 'agent', action: 'reauthorize-agent', since: work.pending().since});
  assert.deepEqual(work.digest(), before, 'teams, agents and ownership stay as they were');
});

test('regression: the connection hook (connect.cjs) succeeds when the team sync waits for authorization', async t => {
  const biz = await fakeBiz({refresh: 'refused', acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const output = await connectHook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stderr, /extension installed; team sync pending reauthorization/);
  assert.equal(work.pending().grant, 'agent');
});

test('refresh recovers: a 401 on initialize renews the agent grant once and the sync delivers', async t => {
  const biz = await fakeBiz({acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.doesNotMatch(output.stderr, /pending reauthorization/);
  const result = resultOf(output);
  assert.equal(result.managed, true);
  assert.equal(result.pending, undefined);
  assert.equal(work.pending(), null);
  // One renewal with the agent's refresh token; the retry (a new client) used the renewed token for the whole delivery.
  assert.deepEqual(biz.log.filter(entry => entry.what === 'refresh'), [{what: 'refresh', refreshToken: 'r1', clientId: 'agent-client'}]);
  assert.deepEqual(biz.log.filter(entry => entry.what === 'initialize').map(entry => entry.bearer), ['stale', 'renewed-1']);
  assert.equal(biz.count('tools/call'), 2);
  assert.equal(work.saved('oauth.json').accessToken, 'renewed-1');
  assert.equal(work.saved('oauth.json').refreshToken, 'next-1');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(work.root, 'project/bots/managed.json'), 'utf8')), {biz: {departments: ['Ventas'], bots: ['Vendedor'], delivered: true}},
    'the delivery reached its ownership record');
});

test('the profile grant Biz refuses is renewed before delivering; the sync goes on', async t => {
  const biz = await fakeBiz({accepted: ['stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.equal(work.pending(), null);
  assert.deepEqual(biz.log.filter(entry => entry.what === 'refresh').map(entry => [entry.clientId, entry.refreshToken]), [['profile-client', 'p1']]);
  assert.deepEqual(biz.log.filter(entry => entry.what === 'report').map(entry => entry.bearer), ['profile-stale', 'renewed-1']);
  assert.equal(work.saved('profile-oauth.json').accessToken, 'renewed-1');
  assert.equal(resultOf(output).managed, true);
});

test('consent is required when the agent grant has no refresh token or Biz keeps refusing the renewed one', async t => {
  for (const [label, biz, grants] of [
    ['no refresh token', await fakeBiz({acceptedProfile: ['profile-stale']}), {agent: {accessToken: 'stale', refreshToken: null}}],
    ['renewed token refused again', await fakeBiz({acceptedProfile: ['profile-stale'], trustRenewed: false}), {}],
  ]) {
    t.after(() => biz.close());
    const work = workspace(t, biz, grants);
    const before = work.digest();
    const output = await hook(work);
    assert.equal(output.status, 0, `${label}: ${output.stderr}`);
    assert.match(output.stderr, /reauthorize the agent grant \(http:\/\/biz\.project\.test:8080\/login\)/, label);
    assert.equal(work.pending().grant, 'agent', label);
    assert.deepEqual(resultOf(output), {managed: true, installed: true, pending: {reason: 'reauthorize_required', grant: 'agent', action: 'reauthorize-agent', since: work.pending().since}});
    assert.deepEqual(work.digest(), before, label);
  }
});

test('consent is required for the profile grant: Biz refuses its renewal; nothing changes and the action names the profile', async t => {
  const biz = await fakeBiz({accepted: ['stale'], refresh: 'refused'});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const before = work.digest();
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stderr, /extension installed; team sync pending reauthorization: reauthorize the profile grant/);
  assert.deepEqual(work.pending(), {reason: 'reauthorize_required', grant: 'profile', since: work.pending().since});
  assert.equal(resultOf(output).pending.action, 'reauthorize-profile');
  assert.deepEqual(work.digest(), before, 'teams, agents and ownership stay as they were');
  assert.equal(biz.count('initialize'), 0, 'the agent connection was not even opened');
});

test('a profile token that cannot be renewed any more waits for consent', async t => {
  const biz = await fakeBiz({accepted: ['stale'], refresh: 'refused'});
  t.after(() => biz.close());
  // The saved profile grant expired and Biz refuses its renewal.
  const work = workspace(t, biz, {profile: {accessToken: 'profile-old', refreshToken: 'p1', expiresAt: Date.now() - 1000}});
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.equal(work.pending().grant, 'profile');
});

test('Biz answering the report with reauthorize_required: the profile grant is renewed once; if it is still asked, consent is required', async t => {
  const recovers = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], flagged: ['profile-stale']});
  t.after(() => recovers.close());
  const renewable = workspace(t, recovers);
  const ok = await hook(renewable);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(renewable.pending(), null);
  assert.equal(resultOf(ok).managed, true);
  const stuck = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], flagged: ['profile-stale', 'renewed-1']});
  t.after(() => stuck.close());
  const work = workspace(t, stuck);
  const before = work.digest();
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.equal(work.pending().grant, 'profile');
  assert.deepEqual(work.digest(), before);
});

test('a profile grant that is saved but expired with no refresh token waits for consent; a project that never connected does not', async t => {
  const biz = await fakeBiz({accepted: ['stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz, {profile: {accessToken: 'profile-old', refreshToken: null, expiresAt: Date.now() - 1000}});
  const before = work.digest();
  const output = await hook(work);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stderr, /reauthorize the profile grant/);
  assert.deepEqual(work.pending(), {reason: 'reauthorize_required', grant: 'profile', since: work.pending().since});
  assert.equal(resultOf(output).pending.action, 'reauthorize-profile');
  assert.deepEqual(work.digest(), before);
  assert.equal(biz.count('initialize'), 0);
  // Never connected: no profile grant on disk, so nothing is recorded and the delivery keeps its current behavior.
  const never = await fakeBiz({accepted: ['stale']});
  t.after(() => never.close());
  const fresh = workspace(t, never, {profile: null});
  const kept = await hook(fresh);
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(fresh.pending(), null);
  assert.doesNotMatch(kept.stderr, /pending reauthorization/);
  assert.equal(resultOf(kept).managed, true);
});

// A team pull reads the project's git state; the isolation preload blocks real git, so a clean one is stubbed.
const cleanGit = () => '';
const runWithTeams = work => runHook(work, {deliverTeams: options => require('../extensions/biz/managed-teams.cjs').deliver({...options, git: cleanGit})});

test('a 401 reauthorize_required on exportar_equipo after initialize renews the agent grant and, when consent is needed, waits', async t => {
  // Renewal works and the renewed grant is accepted for the team export: the delivery goes through.
  const recovers = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: true, refuseExport: ['stale']});
  t.after(() => recovers.close());
  const renewable = workspace(t, recovers);
  const ok = await runWithTeams(renewable);
  assert.equal(ok.code, 0, ok.lines.join('\n'));
  assert.doesNotMatch(ok.lines.join('\n'), /managed teams failed/);
  assert.equal(renewable.pending(), null);
  assert.deepEqual(recovers.log.filter(entry => entry.what === 'refresh').map(entry => entry.clientId), ['agent-client']);
  assert.equal(renewable.saved('oauth.json').accessToken, 'renewed-1');

  // The renewal is refused: only the person can recover it, and the wait is recorded.
  const refused = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: true, refuseExport: ['stale'], refresh: 'refused'});
  t.after(() => refused.close());
  const work = workspace(t, refused);
  const before = work.digest();
  const output = await runWithTeams(work);
  assert.equal(output.code, 0, output.lines.join('\n'));
  assert.doesNotMatch(output.lines.join('\n'), /managed teams failed|biz_http_error/);
  assert.match(output.lines.join('\n'), /extension installed; team sync pending reauthorization.*agent grant/i);
  assert.equal(work.pending().grant, 'agent');
  assert.deepEqual(work.digest(), before);

  // The renewed grant is refused again on the export: still a wait, not a failure.
  const again = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: true, refuseExport: ['stale', 'renewed-1']});
  t.after(() => again.close());
  const stuck = workspace(t, again);
  const second = await runWithTeams(stuck);
  assert.equal(second.code, 0, second.lines.join('\n'));
  assert.equal(stuck.pending().grant, 'agent');
});

// The framework side of a real pull and apply, reduced: a download writes the team's agent file and proposes the team file; apply writes it.
const AGENTS = root => path.join(root, 'project/agents');
const teamsTpl = root => {
  const declared = () => JSON.parse(fs.readFileSync(path.join(root, 'project/bots/team.yaml'), 'utf8'));
  return {
    departments: () => declared().teams.map(t => t.name),
    exportDepartment: async name => ({package: {}, digest: declared().teams.find(t => t.name === name)?.firma}),
    validate: () => {},
    digest: pkg => pkg.firma,
    importPackage: async pkg => {
      const current = fs.readFileSync(path.join(root, 'project/bots/team.yaml'), 'utf8'), {teams, bots} = declared(), name = pkg.departamento;
      fs.mkdirSync(AGENTS(root), {recursive: true});
      fs.writeFileSync(path.join(AGENTS(root), `${name}.md`), pkg.team);
      return {currentTeamYaml: current, commit: 'files', proposedTeamYaml: JSON.stringify({
        teams: [...teams.filter(t => t.name !== name), {name, firma: pkg.firma}], bots: [...bots.filter(b => b.team !== name), {name: `${name}Bot`, team: name}]})};
    },
  };
};
const teamsActions = root => async (op, params) => {
  if (op === 'plan') return {removalRevision: ''};
  fs.writeFileSync(path.join(root, 'project/bots/team.yaml'), Buffer.from(params.TEAM_B64, 'base64'));
  return {commit: 'applied'};
};
const runTwoTeams = work => runHook(work, {deliverTeams: options => require('../extensions/biz/managed-teams.cjs').deliver({...options, git: cleanGit,
  tpl: teamsTpl(work.root), actions: teamsActions(work.root)})});
const TWO = [{equipo_id: 'e1', nombre: 'Ventas'}, {equipo_id: 'e2', nombre: 'Soporte'}];

test('two teams: Biz refusing the grant on the second one leaves the first one, its agents and its ownership untouched', async t => {
  // The agent grant is refused on the second team's export only; its renewal is refused too, so only a new consent recovers it.
  const refused = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: TWO, packages: true, refuseExport: ['stale'], refuseTeams: ['e2'], refresh: 'refused'});
  t.after(() => refused.close());
  const work = workspace(t, refused);
  const before = work.digest();
  const output = await runTwoTeams(work);
  assert.equal(output.code, 0, output.lines.join('\n'));
  assert.doesNotMatch(output.lines.join('\n'), /managed teams failed|apply_failed/);
  assert.equal(work.pending().grant, 'agent');
  assert.equal(output.result.pending.grant, 'agent');
  assert.deepEqual(work.digest(), before, 'the first team did not change the agents, the team file, the ownership or the pulled versions');
  assert.equal(fs.existsSync(AGENTS(work.root)), false, 'no agent file of either team was written');
  assert.equal(refused.log.filter(entry => entry.what === 'tools/call').length, 4, 'departments, versions and both exports were asked before anything was applied');

  // Renewal works: the same delivery goes through with both teams, once the grant is renewed.
  const renewed = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: TWO, packages: true, refuseExport: ['stale'], refuseTeams: ['e2']});
  t.after(() => renewed.close());
  const ok = workspace(t, renewed);
  const done = await runTwoTeams(ok);
  assert.equal(done.code, 0, done.lines.join('\n'));
  assert.equal(ok.pending(), null);
  assert.deepEqual(done.result.teams.map(team => [team.equipoId, team.department, team.applied]), [['e1', 'Ventas', true], ['e2', 'Soporte', true]]);
  assert.deepEqual(fs.readdirSync(AGENTS(ok.root)).sort(), ['Soporte.md', 'Ventas.md']);
});

test('two teams: nothing reaches Biz once the first team is written (no second initialize, no live retry of a prefetched failure)', async t => {
  const {retryUnreachable} = require('../extensions/biz/managed-teams.cjs');
  const runWithoutWait = work => runHook(work, {deliverTeams: options => require('../extensions/biz/managed-teams.cjs').deliver({...options, git: cleanGit,
    tpl: teamsTpl(work.root), actions: teamsActions(work.root), retryPull: run => retryUnreachable(run, {wait: 0, sleep: async () => {}})})});

  // (a) Biz would refuse a second `initialize`: the pull of each team no longer asks for one, so both teams are delivered.
  const second = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: TWO, packages: true, refuseInitializeAfter: 1});
  t.after(() => second.close());
  const first = workspace(t, second);
  const done = await runWithoutWait(first);
  assert.equal(done.code, 0, done.lines.join('\n'));
  assert.equal(first.pending(), null);
  assert.equal(second.count('initialize'), 1, 'one initialize for the whole delivery');
  assert.deepEqual(done.result.teams.map(team => [team.equipoId, team.applied]), [['e1', true], ['e2', true]]);

  // (b) The second team's export fails to connect and its retry is refused: still one wait, and the first team was never written.
  const refused = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], teams: TWO, packages: true, dropExport: ['e2'], refuseExport: ['stale'], refuseTeams: ['e2'], refresh: 'refused'});
  t.after(() => refused.close());
  const work = workspace(t, refused);
  const before = work.digest();
  const output = await runWithoutWait(work);
  assert.equal(output.code, 0, output.lines.join('\n'));
  assert.doesNotMatch(output.lines.join('\n'), /managed teams failed|apply_failed|connection_failed/);
  assert.equal(output.result.pending.grant, 'agent');
  assert.equal(work.pending().grant, 'agent');
  assert.deepEqual(work.digest(), before, 'the first team did not change the team file, the ownership or the pulled versions');
  assert.equal(fs.existsSync(AGENTS(work.root)), false, 'no agent file of either team was written');
  assert.equal(refused.count('initialize'), 1, 'no initialize after the first request');
  assert.equal(refused.log.filter(entry => entry.what === 'tools/call').length, 5, 'departments, versions, e1, e2 and the retry of e2: all before anything was applied');
});

test('failures that are not a refused grant still fail the hook', async t => {
  const cases = [
    ['an HTTP 500 on initialize', {initialize: {status: 500, body: {error: 'boom'}}}, /managed teams failed: biz_http_error \(HTTP 500/],
    ['another organization', {organization: 'other'}, /managed teams failed: organization_mismatch/],
    ['the renewal cannot reach the token endpoint', {refresh: 'down'}, /managed teams failed: remote_unavailable/],
  ];
  for (const [label, options, message] of cases) {
    const biz = await fakeBiz({accepted: label === 'the renewal cannot reach the token endpoint' ? [] : ['stale', 'renewed-1'], acceptedProfile: ['profile-stale'], ...options});
    t.after(() => biz.close());
    const work = workspace(t, biz);
    const output = await hook(work);
    assert.notEqual(output.status, 0, label);
    assert.match(output.stderr, message, label);
    assert.equal(work.pending(), null, `${label}: nothing waits for authorization`);
    assert.equal((await connectHook(work)).status, 1, `${label}: through connect()`);
  }
});

test('a delivery that goes through clears what waited for authorization', async t => {
  const biz = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  fs.writeFileSync(work.marker, JSON.stringify({reason: 'reauthorize_required', grant: 'agent', since: '2026-01-01T00:00:00.000Z'}));
  assert.equal((await hook(work)).status, 0);
  assert.equal(work.pending(), null);
});

test('resume: after the new consent the pending sync runs once, however many triggers arrive; the update is not run again', async t => {
  const pending = require('../extensions/biz/managed-teams-pending.cjs');
  const biz = await fakeBiz({refresh: 'refused', acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  assert.equal((await hook(work)).status, 0);
  assert.equal(work.pending().grant, 'agent');
  const before = work.digest(), renewals = biz.count('refresh');
  // The person authorizes again: the gateway's callback keeps the new grant, then asks to resume.
  biz.accepted.add('consented');
  fs.writeFileSync(path.join(work.dir, 'oauth.json'), JSON.stringify({origin: biz.url, clientId: 'agent-client', accessToken: 'consented',
    refreshToken: 'r2', expiresAt: Date.now() + 3600 * 1000, connectedAt: new Date().toISOString()}));
  const first = pending.resume({env: work.env, root: work.root, stdio: 'ignore'});
  const second = pending.resume({env: work.env, root: work.root, stdio: 'ignore'});
  assert.deepEqual([first.status, second.status], ['started', 'running']);
  assert.equal(await first.done, 0);
  assert.equal(work.pending(), null, 'the marker is cleared by the delivery');
  assert.equal(biz.log.filter(entry => entry.what === 'initialize' && entry.bearer === 'consented').length, 1, 'the sync ran exactly once');
  assert.deepEqual(pending.resume({env: work.env, root: work.root}), {status: 'none'}, 'a later trigger finds nothing pending');
  assert.equal(fs.existsSync(path.join(work.dir, pending.LOCK)), false);
  assert.notDeepEqual(work.digest(), before, 'the delivery reached the ownership record');
  assert.equal(biz.count('refresh'), renewals, 'no renewal was needed with the new grant');
});

test('panel path: the update confirmed from the panel waits for consent, the teams stay, and the consent resumes the sync once without repeating the update', async t => {
  const pending = require('../extensions/biz/managed-teams-pending.cjs');
  const {setup} = require('../extensions/biz/managed-setup.cjs');
  const {server} = require('../extensions/biz/gateway.cjs');
  const {addresses} = require('../extensions/biz/auth.cjs');
  const biz = await fakeBiz({refresh: 'refused', acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  fs.writeFileSync(path.join(work.root, '.copier-answers.dist.yml'), '_src_path: gh:acme/setup\n');
  const before = work.digest();

  // The panel's setup: what its "Confirm" calls (profile-session.cjs: POST /profile/setup/confirm -> apply()).
  // `dist:update` is counted; in a project it runs the extensions' connection hook, which runs here as that child process.
  const commands = [];
  const plan = {mode: 'update', current: 'v1', version: 'v2', up_to_date: false, files: {added: [], replaced: [], removed: []},
    secrets: {names: [], decryptable: true}, extensions: {added: []}, bots: {added: []}, mcp_servers: {added: []}};
  const run = (command, args) => {
    commands.push([command, ...args].join(' '));
    if (command === 'mise' && args.includes('dist:plan')) return `log\n${JSON.stringify(plan)}`;
    return command === 'git' && args[0] === 'rev-parse' ? 'tree1\n' : '';
  };
  const access = {report: async () => ({capabilities: ['app:panel'], admin: true, departments: [], policy: null, reauthorizeRequired: false,
    setup: {version: 'v2', etag: 's2'}, etag: 'e1'}), registerRecipient: async () => {}, recipients: async () => ({recipients: [], etag: 'r1'})};
  const store = {profileAccessToken: async () => 'profile-token', profileStatus: () => ({connected: true}), profileLogout: () => {}};
  const hookRuns = [];
  const panel = setup({env: work.env, root: work.root, access, store, run, now: () => 1000, sleep: () => {},
    deliverTeams: async () => { const hooked = await connectHook(work); hookRuns.push(hooked); return {managed: true, teams: []}; }});
  const updates = () => commands.filter(command => command.includes('dist:update')).length;

  const preview = await panel.preview({register: false});
  const result = await panel.apply({digest: preview.digest});
  assert.equal(result.installed, true, 'the update ran');
  assert.equal(updates(), 1);
  assert.equal(hookRuns[0].status, 0, hookRuns[0].stderr);
  assert.match(hookRuns[0].stderr, /extension installed; team sync pending reauthorization.*agent grant/i);
  assert.equal(work.pending().grant, 'agent', 'the sync waits for the person');
  assert.deepEqual(work.digest(), before, 'the existing teams, agents and ownership are as the update found them');
  assert.equal(biz.log.filter(entry => entry.what === 'initialize' && entry.bearer === 'consented').length, 0);

  // The person authorizes again: the gateway's real callback keeps the new grant and resumes the sync.
  const resumed = [];
  const auth = {
    begin: async () => ({state: String(resumed.length + 1), verifier: 'pkce', url: `${biz.url}/authorize`}),
    finish: async () => {
      biz.accepted.add('consented');
      fs.writeFileSync(path.join(work.dir, 'oauth.json'), JSON.stringify({origin: biz.url, clientId: 'agent-client', accessToken: 'consented',
        refreshToken: 'r2', expiresAt: Date.now() + 3600 * 1000, connectedAt: new Date().toISOString()}));
    },
  };
  const gateway = server({env: work.env, auth, resume: () => { const started = pending.resume({env: work.env, root: work.root, stdio: 'ignore'}); resumed.push(started); return started; }}).listeners('request')[0];
  const call = (url, cookie) => new Promise(resolve => {
    const out = {};
    const response = {writeHead(status, headers) { Object.assign(out, {status, headers}); return this; }, end() { resolve(out); }};
    gateway({method: 'GET', url, headers: {cookie}}, response);
  });
  const consent = async () => {
    const login = await call('/login');
    assert.equal(login.status, 302);
    const done = await call(`/callback?state=${resumed.length + 1}&code=grant`, login.headers['Set-Cookie'].split(';')[0]);
    assert.equal(done.status, 302);
    assert.equal(done.headers.Location, addresses(work.env).page);
  };
  await consent();
  assert.deepEqual(resumed.map(started => started.status), ['started']);
  assert.equal(await resumed[0].done, 0);
  assert.equal(work.pending(), null, 'the delivery cleared the marker');
  assert.equal(biz.log.filter(entry => entry.what === 'initialize' && entry.bearer === 'consented').length, 1, 'the sync ran exactly once, with the new bearer');
  assert.equal(updates(), 1, 'the update was not run again');
  assert.notDeepEqual(work.digest(), before, 'the delivery reached the ownership record');

  // Another consent finds nothing pending: no second sync, no second update.
  await consent();
  assert.deepEqual(resumed.map(started => started.status), ['started', 'none']);
  assert.equal(biz.log.filter(entry => entry.what === 'initialize' && entry.bearer === 'consented').length, 1);
  assert.equal(updates(), 1);
  assert.equal(fs.existsSync(path.join(work.dir, pending.LOCK)), false);
});

test('resume that is still pending keeps the marker and its first time', async t => {
  const pending = require('../extensions/biz/managed-teams-pending.cjs');
  const biz = await fakeBiz({refresh: 'refused', acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  assert.equal((await hook(work)).status, 0);
  const since = work.pending().since;
  const resumed = pending.resume({env: work.env, root: work.root, stdio: 'ignore'});
  assert.equal(await resumed.done, 0);
  assert.deepEqual(work.pending(), {reason: 'reauthorize_required', grant: 'agent', since});
});

// ---- in-process: the hook's run(), the marker module and the forced renewal --------------------------------

/** `run()` of the hook against the fake Biz, capturing what it tells the operator and prints. */
async function runHook(work, options = {}) {
  const lines = [], printed = [];
  const code = await require('../extensions/biz/managed-teams.cjs').run({env: work.env, root: work.root, log: line => lines.push(line), out: line => printed.push(line), ...options});
  return {code, lines, printed, result: printed.length ? JSON.parse(printed.at(-1)) : null};
}

test('run(): consent paths exit 0 and print the pending result; unrelated failures return 1', async t => {
  const refused = await fakeBiz({refresh: 'refused', acceptedProfile: ['profile-stale']});
  t.after(() => refused.close());
  const agent = workspace(t, refused);
  const waiting = await runHook(agent);
  assert.equal(waiting.code, 0);
  assert.equal(waiting.result.pending.grant, 'agent');
  assert.match(waiting.lines[0], /extension installed; team sync pending reauthorization: reauthorize the agent grant/);
  // The saved grant itself is refused at renewal (expired, rejected): the same wait, before any MCP request.
  const expired = workspace(t, refused, {agent: {accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() - 1000}});
  assert.equal((await runHook(expired)).result.pending.grant, 'agent');
  assert.equal(refused.count('initialize'), 1, 'only the first project reached the MCP route');
  // Biz sends an unrelated failure first: it is the hook's failure.
  const broken = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], initialize: {status: 500, body: {}}});
  t.after(() => broken.close());
  const failed = await runHook(workspace(t, broken));
  assert.equal(failed.code, 1);
  assert.match(failed.lines.at(-1), /biz_http_error \(HTTP 500\)/);
  // A project that never connected, and a grant whose renewal cannot be tried (no refresh token) are told apart.
  const empty = workspace(t, refused, {agent: null});
  const never = await runHook(empty);
  assert.deepEqual([never.code, never.printed, never.lines], [0, [], ['Fyso Biz: managed teams skipped: not connected yet (connect from the panel)']]);
  assert.equal(empty.pending(), null);
  const stuck = workspace(t, refused, {agent: {accessToken: 'old', refreshToken: null, expiresAt: Date.now() - 1000}});
  assert.equal((await runHook(stuck)).result.pending.grant, 'agent');
  // Without managed access nothing runs at all.
  assert.deepEqual(await runHook({...agent, env: {...agent.env, FYSO_BIZ_ACCESS_ORGANIZATION: ''}}), {code: 0, lines: [], printed: [], result: null});
});

test('run(): a personal token is never renewed or reauthorized; Biz refusing an agent with no department is a notice', async t => {
  const biz = await fakeBiz({});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const personal = await runHook({...work, env: {...work.env, BOT_FYSO_BIZ_TOKEN: 'fyb_personal'}});
  assert.equal(personal.code, 1);
  assert.match(personal.lines.at(-1), /biz_http_error \(HTTP 401, reauthorize_required\)/);
  assert.equal(work.pending(), null);
  const denied = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale'], initialize: {status: 200, body: {jsonrpc: '2.0', id: 1, error: {code: -32000, message: 'acceso_denegado: no department'}}}});
  t.after(() => denied.close());
  const noTeam = await runHook(workspace(t, denied));
  assert.equal(noTeam.code, 0);
  assert.match(noTeam.lines[0], /assigns this agent no team now/);
});

test('run(): a team failure fails the hook and keeps the marker; a withdrawn team is a notice', async t => {
  const biz = await fakeBiz({accepted: ['stale'], acceptedProfile: ['profile-stale']});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  fs.writeFileSync(work.marker, JSON.stringify({reason: 'reauthorize_required', grant: 'agent', since: '2026-01-01T00:00:00.000Z'}));
  const team = error => ({managed: true, teams: [{equipoId: 'e1', department: 'Ventas', error: 'apply_failed', ...error}]});
  const failed = await runHook(work, {deliverTeams: async () => team({httpStatus: 500})});
  assert.equal(failed.code, 1);
  assert.match(failed.lines[0], /managed teams failed: apply_failed \(HTTP 500, Ventas\)/);
  assert.equal(work.pending().since, '2026-01-01T00:00:00.000Z', 'a failed delivery keeps what waited');
  const withdrawn = await runHook(work, {deliverTeams: async () => ({...team({bizCode: 'acceso_denegado'}), teams: [{equipoId: 'e1', department: 'Ventas', error: 'tool_denied', bizCode: 'acceso_denegado'},
    {equipoId: 'e2', skipped: 'no_package'}]})});
  assert.equal(withdrawn.code, 0);
  assert.deepEqual(withdrawn.lines, [
    'Fyso Biz: managed teams: team e2 has no package in Fyso Biz yet; skipped',
    'Fyso Biz: managed teams: Fyso Biz no longer assigns this agent team Ventas; the next setup sync withdraws it']);
  assert.equal(work.pending(), null);
  const frozen = await runHook(work, {deliverTeams: async () => ({managed: true, skipped: 'frozen', teams: []})});
  assert.deepEqual([frozen.code, frozen.lines], [0, ['Fyso Biz: managed teams skipped: access revoked']]);
  const unreadable = await runHook(work, {deliverTeams: async () => ({managed: true, unreadable: true, teams: []})});
  assert.match(unreadable.lines[0], /could not be read; nothing was removed/);
  const asked = await runHook(work, {deliverTeams: async () => ({managed: true, skipped: 'reauthorize_required', teams: []})});
  assert.equal(asked.result.pending.grant, 'profile');
});

test('marker: only what this version writes is read; the first time is kept; clear removes it', t => {
  const pending = require('../extensions/biz/managed-teams-pending.cjs');
  const env = {FYSO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'biz-pending-'))};
  t.after(() => fs.rmSync(env.FYSO_DATA, {recursive: true, force: true}));
  const file = path.join(env.FYSO_DATA, 'ext', 'biz', pending.FILE);
  assert.equal(pending.read(env), null);
  const marker = pending.record('profile', {env, now: () => Date.parse('2026-02-03T04:05:06Z')});
  assert.deepEqual(marker, {reason: 'reauthorize_required', grant: 'profile', since: '2026-02-03T04:05:06.000Z', action: 'reauthorize-profile'});
  assert.equal(fs.statSync(file).mode & 0o777, process.platform === 'win32' ? fs.statSync(file).mode & 0o777 : 0o600);
  assert.deepEqual(pending.record('agent', {env, now: () => 0}), {...marker, grant: 'agent', action: 'reauthorize-agent'});
  assert.throws(() => pending.record('other', {env}), /invalid_grant/);
  for (const wrong of ['{', '{"reason":"other","grant":"agent","since":"x"}', '{"reason":"reauthorize_required","grant":"x","since":"x"}', '{"reason":"reauthorize_required","grant":"agent"}']) {
    fs.writeFileSync(file, wrong);
    assert.equal(pending.read(env), null, wrong);
  }
  pending.clear(env);
  assert.equal(fs.existsSync(file), false);
});

test('resume: one delivery at a time, only the delivery script runs, and the lock is always given back', async t => {
  const {EventEmitter} = require('node:events');
  const pending = require('../extensions/biz/managed-teams-pending.cjs');
  const env = {FYSO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'biz-pending-'))};
  t.after(() => fs.rmSync(env.FYSO_DATA, {recursive: true, force: true}));
  const lock = path.join(env.FYSO_DATA, 'ext', 'biz', pending.LOCK);
  const spawned = [];
  const fakeSpawn = (command, args, options) => {
    const child = Object.assign(new EventEmitter(), {unref() { this.unrefed = true; }});
    spawned.push({command, args, options, child});
    return child;
  };
  const resume = (options = {}) => pending.resume({env, root: '/project', spawn: fakeSpawn, ...options});
  assert.deepEqual(resume(), {status: 'none'});
  assert.equal(spawned.length, 0, 'nothing pending: nothing runs');
  pending.record('agent', {env});

  const first = resume(), second = resume();
  assert.deepEqual([first.status, second.status], ['started', 'running']);
  assert.equal(spawned.length, 1);
  const [{command, args, options, child}] = spawned;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [path.join(__dirname, '../extensions/biz/managed-teams.cjs')], 'the update is not run again: only the delivery script');
  assert.deepEqual([options.cwd, options.detached, child.unrefed], ['/project', true, true]);
  assert.equal(fs.existsSync(lock), true);
  child.emit('exit', 0);
  // The second trigger's consent arrived during the run and the marker is still pending: one more delivery, with the new grant.
  assert.equal(spawned.length, 2, 'the consent that arrived during the run is not lost');
  assert.equal(fs.existsSync(lock), true);
  spawned[1].child.emit('exit', 0);
  assert.equal(await first.done, 0);
  child.emit('error', Error('late'));
  assert.equal(spawned.length, 2, 'once per consent: no further run');
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(path.join(env.FYSO_DATA, 'ext', 'biz', pending.AGAIN)), false);

  // Whoever held the lock before may have just delivered: under the lock the marker is looked at again.
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const raced = resume({spawn: () => assert.fail('nothing is pending'), now: () => { pending.clear(env); return Date.now(); }});
  assert.deepEqual(raced, {status: 'none'});
  assert.equal(fs.existsSync(lock), false);
  spawned.length = 0;

  // A spawn that throws gives the lock back; an error event too.
  pending.record('agent', {env});
  assert.throws(() => resume({spawn: () => { throw Error('EAGAIN'); }}), /EAGAIN/);
  assert.equal(fs.existsSync(lock), false);
  const errored = resume();
  spawned.at(-1).child.emit('error', Error('spawn failed'));
  assert.equal(await errored.done, null);
  assert.equal(fs.existsSync(lock), false);

  // A lock nobody released (a gateway that died) is reclaimed after half an hour, and not before.
  fs.mkdirSync(lock);
  assert.equal(resume().status, 'running');
  const later = () => Date.now() + 31 * 60 * 1000;
  const reclaimed = resume({now: later});
  assert.equal(reclaimed.status, 'started');
  spawned.at(-1).child.emit('exit', 0);
  await reclaimed.done;
  assert.equal(fs.existsSync(path.join(env.FYSO_DATA, 'ext', 'biz', pending.AGAIN)), false);

  // A consent during a run whose delivery succeeds (the marker is gone) needs no second run, and the flag is dropped.
  const runs = spawned.length;
  const busy = resume(), late = resume();
  assert.deepEqual([busy.status, late.status], ['started', 'running']);
  pending.clear(env);
  spawned.at(-1).child.emit('exit', 0);
  assert.equal(await busy.done, 0);
  assert.equal(spawned.length, runs + 1);
  assert.equal(fs.existsSync(path.join(env.FYSO_DATA, 'ext', 'biz', pending.AGAIN)), false);
  assert.equal(fs.existsSync(lock), false);
});

test('forced renewal: a refused token is renewed once under the lock; a renewal that already happened is reused', async t => {
  const biz = await fakeBiz({});
  t.after(() => biz.close());
  const work = workspace(t, biz);
  const store = require('../extensions/biz/auth.cjs').store({env: work.env});
  // Not due: the plain call keeps the saved token, the forced one renews it.
  assert.equal(await store.accessToken(), 'stale');
  assert.equal(biz.count('refresh'), 0);
  const [one, two] = await Promise.all([store.refreshAccessToken('stale'), store.refreshAccessToken('stale')]);
  assert.deepEqual([one, two], ['renewed-1', 'renewed-1'], 'two callers that saw the same refused token spend the refresh token once');
  assert.equal(biz.count('refresh'), 1);
  assert.equal(await store.accessToken(), 'renewed-1');
  assert.equal(await store.refreshProfileAccessToken('profile-stale'), 'renewed-2');
  assert.equal(work.saved('profile-oauth.json').accessToken, 'renewed-2');
  assert.equal(work.saved('profile-oauth.json').refreshToken, 'next-2');
  // Without the refused token it always renews; a renewal Biz refuses is `access_denied`, and there is nothing to renew without a token.
  assert.equal(await store.refreshAccessToken(), 'renewed-3');
  biz.state.refresh = 'refused';
  await assert.rejects(store.refreshAccessToken('renewed-3'), {message: 'access_denied'});
  fs.rmSync(path.join(work.dir, 'oauth.json'));
  await assert.rejects(store.refreshAccessToken('x'), {message: 'not_connected'});
});
