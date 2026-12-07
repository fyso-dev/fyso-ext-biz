const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), {execFileSync} = require('node:child_process');
const managed = require('../extensions/biz/managed-teams.cjs');
const sync = require('../extensions/biz/teams-sync.cjs');

const ORG = 'acme', PROJECT = '11111111-2222-3333-4444-555555555555';
const ENV = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG, FYSO_BIZ_ACCESS_PROJECT: PROJECT};

// A git project with a team declaration and the framework's usual commit boundary.
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-managed-'));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'});
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  fs.mkdirSync(path.join(root, 'project/bots'), {recursive: true});
  fs.writeFileSync(path.join(root, 'project/bots/team.yaml'), JSON.stringify({teams: [], bots: []}));
  git('add', '.'); git('commit', '-qm', 'init');
  return {root, git, head: () => git('rev-parse', 'HEAD').trim()};
}
const teamFile = root => fs.readFileSync(path.join(root, 'project/bots/team.yaml'), 'utf8');
const declaration = root => JSON.parse(teamFile(root));
const signatures = text => JSON.parse(text).teams.map(t => t.firma);

// Use native team and bot entries. Extra fixture fields carry the simulated OMB read-back.
function imported(root, pkg) {
  const currentTeamYaml = teamFile(root), {teams, bots} = JSON.parse(currentTeamYaml);
  const name = pkg.departamento, parsed = require('../extensions/biz/team.cjs').yamlModule().parse(pkg.team);
  return {currentTeamYaml, proposedTeamYaml: JSON.stringify({
    teams: [...teams.filter(t => t.name !== name), {name, firma: pkg.firma, source: pkg.team}],
    bots: [...bots.filter(b => b.team !== name), ...parsed.bots.map(b => ({...b, team: name}))],
  }), commit: 'files'};
}

function templates(root) {
  return {
    departments: () => declaration(root).teams.map(t => t.name),
    exportDepartment: async name => {
      const team = declaration(root).teams.find(t => t.name === name);
      if (!team) throw Error('unknown');
      return {package: {}, digest: team.firma};
    },
    validate: pkg => { if (pkg.formato !== 'omb-team/1') throw Error('invalid_package'); },
    digest: pkg => pkg.firma,
    importPackage: async pkg => imported(root, pkg),
  };
}

// The panel's plan/apply: refuses a stale base, writes the team file and commits it.
function panel(root, git, {failOn} = {}) {
  const calls = [];
  const actions = async (op, params) => {
    calls.push([op, params]);
    const base = Buffer.from(params.TEAM_BASE_B64, 'base64').toString('utf8');
    if (base !== teamFile(root)) throw Error('team declaration changed');
    if (op === 'plan') return {plan: [], created: 1, changed: 0, deleted: 0, removalRevision: ''};
    const proposed = Buffer.from(params.TEAM_B64, 'base64').toString('utf8');
    if (failOn && proposed.includes(failOn)) throw Error('omb failed');
    fs.writeFileSync(path.join(root, 'project/bots/team.yaml'), proposed);
    git('add', '--', 'project/bots/team.yaml');
    try { git('diff', '--cached', '--quiet'); } catch { git('commit', '-qm', 'bots: update from panel'); }
    return {created: 1, changed: 0, deleted: 0, commit: git('rev-parse', 'HEAD').trim()};
  };
  return {calls, actions};
}

// The framework helper: replaces the owner's record and commits only on a change.
function helper(root, git) {
  const calls = [];
  return {calls, record: ({root: r, owner, teamYaml, departments, bots}) => {
    calls.push({owner, teamYaml, departments, bots});
    const file = path.join(r, 'project/bots/managed.json');
    let data = {};
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
    data[owner] = {departments, bots};
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
    git('add', '--', 'project/bots/managed.json');
    try { git('diff', '--cached', '--quiet'); } catch { git('commit', '-qm', 'bots: managed'); }
  }};
}

// Fyso Biz: the project's assignment and its teams' packages.
function biz({organizacion = ORG, proyectos, departamentos, teams, tools = ['proyectos_framework', 'listar_equipos', 'exportar_equipo']}) {
  const calls = [], this_ = {};
  return Object.assign(this_, {calls, teams,
    initialize: async () => {},
    tools: async () => tools.map(name => ({name})),
    call: async (name, args = {}) => {
      calls.push([name, args]);
      if (name === 'proyectos_framework') return {organizacion, proyectos: proyectos ?? [{proyecto_id: PROJECT, nombre: 'Ops', nivel: {id: 'n1', nombre: 'Base'},
        equipos: Object.entries(teams).map(([equipo_id, t]) => ({equipo_id, nombre: t.nombre}))}]};
      if (name === 'departamentos_framework') return {organizacion, departamentos: departamentos ?? this_.departamentos ?? [
        {departamento_id: 'd1', nombre: 'Ventas', rol: {id: 'lider'}, equipos: [{equipo_id: 'e1', nombre: 'Ventas'}, {equipo_id: 'e2', nombre: 'Soporte'}]},
        {departamento_id: 'd2', nombre: 'Soporte', rol: {id: 'miembro'}, equipos: [{equipo_id: 'e2', nombre: 'Soporte'}]}]};
      if (name === 'listar_equipos') return {equipos: Object.entries(teams).map(([id, t]) => ({id, nombre: t.nombre, version: t.version}))};
      if (name === 'exportar_equipo') {
        const t = teams[args.equipo_id];
        if (t.noPackage) return {equipo: {id: args.equipo_id, nombre: t.nombre, version: t.version}};
        return {equipo: {id: args.equipo_id, nombre: t.nombre, version: t.version},
          paquete: {formato: 'omb-team/1', departamento: t.nombre, firma: `${t.nombre}-v${t.version}`, team: t.team ?? `bots:\n${t.bots.map(b => `  - name: ${b}\n`).join('')}`, skills: []}};
      }
      throw Error(`unexpected ${name}`);
    }});
}
const twoTeams = () => ({e1: {nombre: 'Ventas', version: 2, bots: ['Vendedor']}, e2: {nombre: 'Soporte', version: 5, bots: ['Agente', 'Triage']}});

function setup(opts = {}) {
  const p = project(), mcp = biz({teams: twoTeams(), ...opts}), ui = panel(p.root, p.git, opts), h = helper(p.root, p.git);
  const run = (extra = {}) => managed.deliver({mcp, root: p.root, env: ENV, tpl: templates(p.root), helper: h, actions: ui.actions, ...extra});
  return {...p, mcp, ui, h, run};
}

test('two teams: each is pulled, recorded as managed and applied in turn', async () => {
  const s = setup();
  const result = await s.run();
  assert.equal(result.managed, true);
  assert.deepEqual(result.project, {id: PROJECT, name: 'Ops', level: {id: 'n1', nombre: 'Base'}});
  assert.deepEqual(result.teams.map(t => [t.equipoId, t.department, t.version, t.applied]), [['e1', 'Ventas', 2, true], ['e2', 'Soporte', 5, true]]);
  assert.deepEqual(s.mcp.calls[0], ['proyectos_framework', {proyecto_id: PROJECT}]);
  // The helper got the cumulative set and the proposed team file of each apply.
  assert.deepEqual(s.h.calls.map(c => [c.owner, c.departments, c.bots]), [
    ['biz', ['Ventas'], ['Vendedor']],
    ['biz', ['Ventas', 'Soporte'], ['Vendedor', 'Agente', 'Triage']],
  ]);
  assert.deepEqual(signatures(s.h.calls[1].teamYaml), ['Ventas-v2', 'Soporte-v5']);
  // Plan then apply per team, each on the team file the previous one left.
  assert.deepEqual(s.ui.calls.map(c => c[0]), ['plan', 'apply', 'plan', 'apply']);
  assert.deepEqual(signatures(teamFile(s.root)), ['Ventas-v2', 'Soporte-v5']);
  // Applied (no pull waiting) and flagged as managed, with everything committed.
  const state = sync.readState(s.root);
  assert.deepEqual(Object.entries(state.departments).map(([n, r]) => [n, r.equipoId, r.version, r.pending, r.managed]).sort(),
    [['Soporte', 'e2', 5, undefined, true], ['Ventas', 'e1', 2, undefined, true]]);
  assert.equal(s.git('status', '--porcelain').trim(), '');
  // The panel's status reads them as synchronized and managed.
  const rows = (await sync.status({mcp: s.mcp, root: s.root, tpl: templates(s.root)})).departments;
  assert.deepEqual(rows.map(r => [r.department, r.state, r.managed]).sort(), [['Soporte', 'synced', true], ['Ventas', 'synced', true]]);
});

test('a team Biz has no package for is skipped: the others are delivered and the hook succeeds', async () => {
  const teams = {...twoTeams(), e1: {nombre: 'Ventas', version: 2, bots: [], noPackage: true}};
  const s = setup({teams});
  const result = await s.run();
  assert.equal(result.managed, true);
  assert.deepEqual(result.teams.map(t => [t.equipoId, t.skipped ?? t.applied]), [['e1', 'no_package'], ['e2', true]]);
  assert.deepEqual(signatures(teamFile(s.root)), ['Soporte-v5']);
  assert.deepEqual(Object.keys(sync.readState(s.root).departments), ['Soporte']);
  assert.equal(s.git('status', '--porcelain').trim(), '');
  // The next run asks again (a package may have been published since) and still succeeds.
  const again = await s.run();
  assert.deepEqual(again.teams.map(t => [t.equipoId, t.skipped ?? t.applied]), [['e2', false], ['e1', 'no_package']]);
});

test('running the hook again changes nothing; a new Biz version is delivered on the next run', async () => {
  const s = setup();
  await s.run();
  const head = s.head(), exports = s.mcp.calls.filter(c => c[0] === 'exportar_equipo').length;
  const again = await s.run();
  assert.deepEqual(again.teams.map(t => t.applied), [false, false]);
  assert.equal(s.mcp.calls.filter(c => c[0] === 'exportar_equipo').length, exports);
  assert.equal(s.ui.calls.length, 4);
  assert.equal(s.head(), head);
  assert.deepEqual(s.h.calls.at(-1).departments, ['Ventas', 'Soporte']);
  // Biz publishes a new version of one team: only that one comes down.
  s.mcp.teams.e2.version = 6;
  const next = await s.run();
  assert.deepEqual(next.teams.map(t => [t.equipoId, t.applied]), [['e1', false], ['e2', true]]);
  assert.deepEqual(signatures(teamFile(s.root)), ['Ventas-v2', 'Soporte-v6']);
  assert.deepEqual(s.h.calls.at(-1).bots, ['Vendedor', 'Agente', 'Triage']);
});

test('a setup re-sync can replace the declaration while OMB still exports both applied packages', async () => {
  const s = setup();
  await s.run();
  const applied = teamFile(s.root), file = path.join(s.root, 'project/bots/team.yaml');
  const tpl = {...templates(s.root), exportDepartment: async name => ({
    digest: JSON.parse(applied).teams.find(t => t.name === name).firma,
  })};
  // The setup omits Ventas entirely and one bot of Soporte. Both runtime digests still match.
  const declared = JSON.parse(applied);
  declared.teams = declared.teams.filter(t => t.name === 'Soporte');
  declared.bots = declared.bots.filter(b => b.name === 'Agente');
  declared.bots.push({name: 'Local'});
  fs.writeFileSync(file, JSON.stringify(declared));
  assert.deepEqual((await s.run({tpl})).teams.map(t => t.applied), [true, true]);
  assert.deepEqual(declaration(s.root).bots.map(b => b.name).sort(), ['Agente', 'Local', 'Triage', 'Vendedor']);
  assert.deepEqual(s.h.calls.at(-1).departments, ['Ventas', 'Soporte']);
  const head = s.head();
  assert.deepEqual((await s.run({tpl})).teams.map(t => t.applied), [false, false]);
  assert.equal(s.head(), head);
});

// The template module over real team YAML, with OpenMausBot's read-back: the applied team
// file holds the package for each department, and an export names a room's first
// member as its responder when the file named none, as OpenMausBot 0.1.141 does.
function runtimeTemplates(root) {
  const yaml = require('../extensions/biz/team.cjs').yamlModule();
  const {createHash} = require('node:crypto');
  const digest = pkg => createHash('sha256').update(JSON.stringify(yaml.parse(pkg.team))).digest('hex');
  const applied = name => declaration(root).teams.find(t => t.name === name)?.source;
  return {
    ...templates(root),
    exportDepartment: async name => {
      const text = applied(name);
      if (!text) throw Error('unknown');
      const team = yaml.parse(text);
      for (const room of team.rooms || []) if (room.responder === undefined && room.members?.length) room.responder = room.members[0];
      const pkg = {formato: 'omb-team/1', departamento: name, team: yaml.stringify(team), skills: []};
      return {package: pkg, digest: digest(pkg)};
    },
    validate: () => {},
    digest,
  };
}

test('a team applied without a room responder stays applied: the next run changes nothing, a real edit still shows', async () => {
  const team = 'bots:\n  - name: Agente\n  - name: Triage\nrooms:\n  - name: Soporte\n    members: [Agente, Triage]\n';
  const s = setup({teams: {e2: {nombre: 'Soporte', version: 5, bots: ['Agente', 'Triage'], team}}});
  const first = await s.run({tpl: runtimeTemplates(s.root)});
  assert.deepEqual(first.teams.map(t => t.applied), [true]);
  assert.equal(sync.readState(s.root).departments.Soporte.pending, undefined, 'the applied team must not stay pending');
  const head = s.head(), exports = s.mcp.calls.filter(c => c[0] === 'exportar_equipo').length, applies = s.ui.calls.length;
  const again = await s.run({tpl: runtimeTemplates(s.root)});
  assert.deepEqual(again.teams.map(t => t.applied), [false], 'a second run must not apply the team again');
  assert.equal(s.mcp.calls.filter(c => c[0] === 'exportar_equipo').length, exports);
  assert.equal(s.ui.calls.length, applies);
  assert.equal(s.head(), head);
  const status = async () => (await sync.status({mcp: s.mcp, root: s.root, tpl: runtimeTemplates(s.root)})).departments.map(r => r.state);
  assert.deepEqual(await status(), ['synced']);
  // A person makes the second member answer the room: that is a local change.
  const edited = team.replace('members: [Agente, Triage]', 'members: [Agente, Triage]\n    responder: Triage');
  fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), imported(s.root, {departamento: 'Soporte', team: edited}).proposedTeamYaml);
  assert.deepEqual(await status(), ['propose']);
});

test('a team recorded pending by an earlier release settles on the next run', async () => {
  const team = 'bots:\n  - name: Agente\nrooms:\n  - name: Soporte\n    members: [Agente]\n';
  const s = setup({teams: {e2: {nombre: 'Soporte', version: 5, bots: ['Agente'], team}}});
  // The team is applied, but the record holds the digest of the package as Biz sent it.
  const tpl = runtimeTemplates(s.root);
  fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), imported(s.root, {departamento: 'Soporte', team: team}).proposedTeamYaml);
  fs.writeFileSync(path.join(s.root, sync.STATE), JSON.stringify({departments: {Soporte: {equipoId: 'e2', version: 5,
    digest: tpl.digest({team}), pending: true, bots: ['Agente'], managed: true}}}, null, 2) + '\n');
  s.git('add', '.'); s.git('commit', '-qm', 'earlier release');
  assert.deepEqual((await s.run({tpl})).teams.map(t => t.applied), [true]);
  assert.equal(sync.readState(s.root).departments.Soporte.pending, undefined);
  const head = s.head();
  assert.deepEqual((await s.run({tpl})).teams.map(t => t.applied), [false]);
  assert.equal(s.head(), head);
});

test('a failed apply is retried by the next run (the Mac app reruns the hook once)', async () => {
  const s = setup({failOn: 'Soporte'});
  assert.deepEqual((await s.run()).teams.at(-1), {equipoId: 'e2', department: 'Soporte', error: 'apply_failed'});
  assert.deepEqual(Object.keys(sync.readState(s.root).departments), ['Ventas']);
  assert.deepEqual(s.h.calls.at(-1).bots, ['Vendedor']);
  const retry = panel(s.root, s.git);
  const result = await s.run({actions: retry.actions});
  assert.deepEqual(result.teams.map(t => [t.equipoId, t.applied]), [['e1', false], ['e2', true]]);
  assert.deepEqual(signatures(teamFile(s.root)), ['Ventas-v2', 'Soporte-v5']);
  assert.equal(s.git('status', '--porcelain').trim(), '');
});

test('another organization: nothing is pulled, recorded or applied', async () => {
  const s = setup({organizacion: 'other'});
  await assert.rejects(s.run(), {message: 'organization_mismatch'});
  assert.deepEqual(s.mcp.calls.map(c => c[0]), ['proyectos_framework']);
  assert.equal(s.h.calls.length + s.ui.calls.length, 0);
});

test('a project Biz does not list for this connection: nothing is applied', async () => {
  const s = setup({proyectos: [{proyecto_id: 'another', nombre: 'X', nivel: null, equipos: [{equipo_id: 'e1', nombre: 'Ventas'}]}]});
  await assert.rejects(s.run(), {message: 'project_not_assigned'});
  assert.deepEqual(s.mcp.calls.map(c => c[0]), ['proyectos_framework']);
  assert.equal(s.h.calls.length + s.ui.calls.length, 0);
});

test('an older framework without managed-bots.cjs: refused before contacting Biz', async () => {
  const s = setup();
  await assert.rejects(s.run({helper: undefined}), {message: 'managed_bots_not_supported'});
  assert.equal(s.mcp.calls.length, 0);
  assert.equal(s.ui.calls.length, 0);
});

test('the framework helper is loaded from the project', async () => {
  const s = setup({teams: {e1: {nombre: 'Ventas', version: 1, bots: ['Vendedor']}}});
  const file = path.join(s.root, 'framework/scripts/managed-bots.cjs');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, `exports.calls = []; exports.record = args => { exports.calls.push(args); };\n`);
  await s.run({helper: undefined});
  assert.deepEqual(require(file).calls.map(c => [c.owner, c.departments, c.bots]), [['biz', ['Ventas'], ['Vendedor']]]);
});

test('a Biz without proyectos_framework is reported as such', async () => {
  const s = setup({tools: ['listar_equipos', 'exportar_equipo']});
  await assert.rejects(s.run(), {message: 'managed_teams_not_supported'});
  assert.equal(s.ui.calls.length, 0);
});

test('without managed access the delivery does nothing', async () => {
  const s = setup();
  for (const env of [{}, {FYSO_BIZ_ACCESS_ORGANIZATION: '', FYSO_BIZ_ACCESS_PROJECT: ''}, {FYSO_BIZ_ACCESS_PROJECT: PROJECT}]) {
    assert.deepEqual(await s.run({env, helper: undefined}), {managed: false});
  }
  assert.equal(s.mcp.calls.length + s.ui.calls.length + s.h.calls.length, 0);
});

test('the connection hook runs the web-login setup, people sync and managed delivery only when managed access is configured', () => {
  const {steps, connect} = require('../extensions/biz/connect.cjs');
  const scripts = env => steps(env).map(step => step.script);
  assert.deepEqual(scripts({}), ['extensions/biz/bot.cjs']);
  assert.deepEqual(scripts({FYSO_BIZ_ACCESS_ORGANIZATION: '', FYSO_BIZ_ACCESS_PROJECT: ''}), ['extensions/biz/bot.cjs']);
  const W = 'extensions/biz/web-login.cjs';
  assert.deepEqual(scripts(ENV), [W, 'extensions/biz/bot.cjs', 'extensions/biz/people-sync.cjs', 'extensions/biz/managed-teams.cjs']);
  // The organization alone is enough: no project, so no people sync.
  assert.deepEqual(scripts({FYSO_BIZ_ACCESS_ORGANIZATION: ORG}), [W, 'extensions/biz/bot.cjs', 'extensions/biz/managed-teams.cjs']);
  // A failed people sync or web-login setup does not stop the hook; a failed bot or team delivery fails it.
  const ran = [];
  const run = failing => script => (ran.push(script), script.includes(failing) ? 3 : 0);
  assert.equal(connect({env: ENV, run: run('people-sync')}), 0);
  assert.deepEqual(ran.splice(0), [W, 'extensions/biz/bot.cjs', 'extensions/biz/people-sync.cjs', 'extensions/biz/managed-teams.cjs']);
  assert.equal(connect({env: ENV, run: run('web-login')}), 0);
  ran.splice(0);
  assert.equal(connect({env: ENV, run: run('managed-teams')}), 3);
  assert.equal(connect({env: ENV, run: run('bot.cjs')}), 3);
  assert.deepEqual(ran.splice(0).at(-1), 'extensions/biz/bot.cjs');
});

test('connect.sh hands over to the Node hook for frameworks that run Bash hooks', () => {
  const repo = path.resolve(__dirname, '..');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-connect-')), log = path.join(bin, 'log');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho "$@" >> "${log}"\n`, {mode: 0o755});
  execFileSync('bash', ['extensions/biz/connect.sh'], {cwd: repo, env: {PATH: `${bin}:${process.env.PATH}`, ...ENV}});
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['extensions/biz/connect.cjs']);
});

test('without a project the teams come from the person\'s departments, each once', async () => {
  const s = setup({tools: ['departamentos_framework', 'proyectos_framework', 'listar_equipos', 'exportar_equipo']});
  const result = await s.run({env: {FYSO_BIZ_ACCESS_ORGANIZATION: ORG}});
  assert.equal(result.project, null);
  assert.deepEqual(result.departments, [{id: 'd1', name: 'Ventas'}, {id: 'd2', name: 'Soporte'}]);
  assert.deepEqual(result.teams.map(t => [t.equipoId, t.applied]), [['e1', true], ['e2', true]]);
  assert.deepEqual(s.mcp.calls[0], ['departamentos_framework', {}]);
  assert.ok(!s.mcp.calls.some(c => c[0] === 'proyectos_framework'));
});

test('a configured project keeps the legacy path even when Biz offers departments', async () => {
  const s = setup({tools: ['departamentos_framework', 'proyectos_framework', 'listar_equipos', 'exportar_equipo']});
  assert.equal((await s.run()).project.id, PROJECT);
  assert.deepEqual(s.mcp.calls[0], ['proyectos_framework', {proyecto_id: PROJECT}]);
  assert.ok(!s.mcp.calls.some(c => c[0] === 'departamentos_framework'));
  await assert.rejects(setup({organizacion: 'other'}).run(), {message: 'organization_mismatch'});
  await assert.rejects(setup({proyectos: []}).run(), {message: 'project_not_assigned'});
});

test('without a project a Biz lacking departamentos_framework is unsupported', async () => {
  await assert.rejects(setup().run({env: {FYSO_BIZ_ACCESS_ORGANIZATION: ORG}}), {message: 'managed_teams_not_supported'});
});

test('departments of another organization are refused', async () => {
  const s = setup({organizacion: 'other', tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
  await assert.rejects(s.run({env: {FYSO_BIZ_ACCESS_ORGANIZATION: ORG}}), {message: 'organization_mismatch'});
  assert.equal(s.ui.calls.length, 0);
});

test('by department, a grant Biz asks to reauthorize skips the sync without touching anything', async () => {
  const s = setup({tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
  const env = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG};
  await s.run({env});
  const before = {head: s.head(), teams: teamFile(s.root), state: JSON.stringify(sync.readState(s.root)), calls: s.mcp.calls.length, helper: s.h.calls.length, ui: s.ui.calls.length};
  const access = {report: async token => { assert.equal(token, 'grant'); return {capabilities: [], admin: false, departments: [], policy: null, reauthorizeRequired: true}; }};
  const result = await s.run({env, access, credential: 'grant'});
  assert.deepEqual(result, {managed: true, skipped: 'reauthorize_required', project: null, departments: [], teams: []});
  assert.equal(s.head(), before.head);
  assert.equal(teamFile(s.root), before.teams);
  assert.equal(JSON.stringify(sync.readState(s.root)), before.state);
  assert.equal(s.mcp.calls.length, before.calls);
  assert.equal(s.h.calls.length, before.helper);
  assert.equal(s.ui.calls.length, before.ui);
});

test('by department, an access report that does not ask to reauthorize (or cannot be read) does not block the sync', async () => {
  const env = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG};
  const tools = ['departamentos_framework', 'listar_equipos', 'exportar_equipo'];
  for (const access of [
    {report: async () => ({capabilities: ['app:panel'], admin: false, departments: [], policy: null, reauthorizeRequired: false})},
    {report: async () => { throw Error('biz_access_unavailable'); }},
  ]) {
    const s = setup({tools});
    const result = await s.run({env, access, credential: 'grant'});
    assert.equal(result.managed, true);
    assert.equal(result.skipped, undefined);
    assert.deepEqual(result.teams.map(t => t.equipoId), ['e1', 'e2']);
  }
});

test('the legacy project path never asks for the access report', async () => {
  const s = setup();
  const access = {report: async () => assert.fail('legacy path')};
  assert.equal((await s.run({access, credential: 'grant'})).managed, true);
});

test('the reauthorize guard reads the report with the credential it is given and blocks destructive steps when it cannot', async () => {
  const env = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG};
  const tools = ['departamentos_framework', 'listar_equipos', 'exportar_equipo'];
  const s = setup({tools});
  await s.run({env});
  const state = sync.readState(s.root);
  state.departments.Gone = {equipoId: 'gone', managed: true, version: 1, digest: 'x', bots: []};
  sync.saveState(s.root, state, 'flag');
  const seen = [];
  for (const credential of [undefined, 'profile']) {
    const access = {report: async token => { seen.push(token); throw Error('biz_access_unavailable'); }};
    const result = await s.run({env, access, credential});
    assert.equal(result.unreadable, true);
    assert.equal(sync.readState(s.root).departments.Gone.managed, true, 'a failed read never unflags');
  }
  assert.deepEqual(seen, ['profile']);
  // A readable report in the connection hook still leaves withdrawal to setup sync.
  await s.run({env, access: {report: async () => ({capabilities: ['app:panel'], reauthorizeRequired: false})}, credential: 'profile'});
  assert.equal(sync.readState(s.root).departments.Gone.managed, true);
});

function runHook(cwd, env = {}) {
  return require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '../extensions/biz/managed-teams.cjs')], {
    env: {PATH: process.env.PATH, TMPDIR: os.tmpdir(), FYSO_DATA: cwd, FYSO_BIZ_URL: 'http://localhost:9', FYSO_BIZ_ACCESS_ORGANIZATION: ORG, ...env},
    encoding: 'utf8', cwd,
  });
}

test('a project that never connected skips quietly: exit 0 and a clear notice', () => {
  const result = runHook(fs.mkdtempSync(path.join(os.tmpdir(), 'biz-nc-')));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /managed teams skipped: not connected yet/);
  assert.doesNotMatch(result.stderr, /connection_failed/);
});

test('the teams hook distinguishes Biz export errors from network failures and timeouts', t => {
  const {root} = project();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const scripts = path.join(root, 'framework', 'scripts');
  fs.mkdirSync(scripts, {recursive: true});
  for (const script of ['managed-bots.cjs', 'team-template.cjs']) fs.writeFileSync(path.join(scripts, script), 'exports.record = () => {};');
  const preload = path.join(root, 'fake-transport.cjs');
  fs.writeFileSync(preload, `
    Object.defineProperty(globalThis, 'fetch', {value: async (_url, options) => {
      const {id, method, params} = JSON.parse(options.body);
      const reply = result => Response.json({jsonrpc: '2.0', id, result});
      if (method === 'initialize') return reply({protocolVersion: '2025-03-26'});
      if (method === 'notifications/initialized') return new Response(null, {status: 202});
      if (method === 'tools/list') return reply({tools: [{name: 'proyectos_framework'}]});
      if (params.name === 'proyectos_framework') return reply({structuredContent: {organizacion: '${ORG}',
        proyectos: [{proyecto_id: '${PROJECT}', equipos: [{equipo_id: 'e1'}]}]}});
      if (params.name !== 'exportar_equipo') throw Error('unexpected tool');
      const token = process.env.BOT_FYSO_BIZ_TOKEN;
      if (process.env.EXPORT_FAILURE === 'network') throw new TypeError('socket closed ' + token);
      if (process.env.EXPORT_FAILURE === 'timeout') throw new DOMException(token, 'TimeoutError');
      if (process.env.EXPORT_FAILURE === 'body-timeout') return new Response(new ReadableStream({
        start(controller) { controller.error(new DOMException(token, 'TimeoutError')); },
      }));
      if (process.env.EXPORT_FAILURE === 'proxy') return new Response('Bearer ' + token, {status: 502});
      if (process.env.EXPORT_FAILURE === 'tool') return reply({isError: true,
        content: [{type: 'text', text: 'not_found: Bearer ' + token}]});
      return Response.json({error: process.env.EXPORT_FAILURE === 'unsafe' ? token : 'export_denied',
        error_description: 'Bearer ' + token}, {status: 403});
    }});
  `);
  const token = 'fyb_test_hook_credential';
  for (const [failure, diagnostic] of [
    ['http', 'biz_http_error (HTTP 403, export_denied)'],
    ['unsafe', 'biz_http_error (HTTP 403, [redacted])'],
    ['proxy', 'biz_http_error (HTTP 502)'],
    ['tool', 'tool_denied (not_found)'],
    ['network', 'connection_failed'],
    ['timeout', 'connection_failed'],
    ['body-timeout', 'connection_failed'],
  ]) {
    const result = runHook(root, {NODE_OPTIONS: `--require "${preload}"`, BOT_FYSO_BIZ_TOKEN: token,
      FYSO_BIZ_ACCESS_PROJECT: PROJECT, EXPORT_FAILURE: failure});
    assert.equal(result.status, 1, result.stderr);
    // An unreachable Biz is tried once more before the hook fails; a coded answer is not.
    const retried = diagnostic === 'connection_failed' ? 'Fyso Biz: managed teams: Fyso Biz did not answer; trying once more\n' : '';
    assert.equal(result.stderr.trim(), `${retried}Fyso Biz: managed teams failed: ${diagnostic}`, failure);
    assert.ok(!result.stdout.includes(token));
  }
});

test('an unreachable Biz gets one more attempt; a refusal or a second failure is not retried', async () => {
  const sleep = async () => {};
  let calls = 0;
  assert.equal(await managed.retryUnreachable(async () => { if (++calls === 1) throw Error('connection_failed'); return 'ok'; }, {sleep}), 'ok');
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(managed.retryUnreachable(async () => { calls++; throw Error('connection_failed'); }, {sleep}), /connection_failed/);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(managed.retryUnreachable(async () => { calls++; throw Error('access_denied'); }, {sleep}), /access_denied/);
  assert.equal(calls, 1);
});

test('a newly frozen department profile stops delivery before opening the agent connection', async () => {
  const s = setup(), before = s.head();
  const result = await s.run({env: {FYSO_BIZ_ACCESS_ORGANIZATION: ORG}, credential: 'profile',
    access: {report: async () => ({frozen: true})}, mcp: {initialize: assert.fail}});
  assert.equal(result.skipped, 'frozen');
  assert.equal(s.head(), before);
  assert.deepEqual(s.h.calls, []);
});

test('same-named unmanaged department is preserved and a later team still applies', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), JSON.stringify({
    teams: [{name: 'vEnTaS', firma: 'local'}], bots: [{name: 'Mine', team: 'vEnTaS'}],
  }));
  const result = await s.run();
  assert.deepEqual(result.teams[0], {equipoId: 'e1', department: 'Ventas', error: 'name_taken'});
  assert.equal(result.teams[1].applied, true);
  assert.deepEqual(declaration(s.root).bots.find(b => b.name === 'Mine'), {name: 'Mine', team: 'vEnTaS'});
  assert.deepEqual(Object.keys(sync.readState(s.root).departments), ['Soporte']);
});

test('an invalid package is reported and the next team still applies', async () => {
  const s = setup();
  const tpl = templates(s.root);
  tpl.validate = pkg => { if (pkg.departamento === 'Ventas') throw Error('invalid_package'); };
  const result = await s.run({tpl});
  assert.equal(result.teams[0].error, 'invalid_package');
  assert.equal(result.teams[1].applied, true);
  assert.deepEqual(signatures(teamFile(s.root)), ['Soporte-v5']);
});

test('a changed access etag pulls and applies the new version of a held team', async () => {
  const {setup: setupSync, writeState, readState} = require('../extensions/biz/managed-setup.cjs');
  const s = setup({teams: {e1: twoTeams().e1}});
  await s.run();
  const env = {...ENV, FYSO_DATA: path.join(s.root, '.data')};
  writeState(env, {connected: true, etag: 'team-v2'});
  let report = {etag: 'team-v2', capabilities: ['app:panel'], admin: false, policy: null, setup: null,
    departments: [{id: 'd1', teams: [{id: 'e1', name: 'Ventas', version: 2}]}]};
  const workflow = setupSync({env, root: s.root, access: {report: async () => report},
    store: {profileAccessToken: async () => 'profile', profileStatus: () => ({connected: true})},
    run: () => '', deliverTeams: s.run});
  assert.equal((await workflow.sync()).status, 'noop');
  s.mcp.teams.e1.version = 3;
  report = {...report, etag: 'team-v3', departments: [{id: 'd1', teams: [{id: 'e1', name: 'Ventas', version: 3}]}]};
  assert.deepEqual((await workflow.sync()).teams.teams, [{equipoId: 'e1', department: 'Ventas', version: 3, applied: true}]);
  assert.deepEqual(signatures(teamFile(s.root)), ['Ventas-v3']);
  assert.equal(readState(env).etag, 'team-v3');
  assert.equal((await workflow.sync()).status, 'noop');
});

test('setup sync preserves ownership while agent and profile assignments disagree', async () => {
  const {setup: setupSync, writeState, readState} = require('../extensions/biz/managed-setup.cjs');
  const s = setup({tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
  const env = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG, FYSO_DATA: path.join(s.root, '.data')};
  await s.run({env});
  const lost = ['Vendedor', 'Agente', 'Triage'];
  const runtime = new Map(lost.map(name => [name, name === 'Vendedor' ? 'Ventas' : 'Soporte']));
  writeState(env, {connected: true, etag: 'old-departments'});
  const report = {etag: 'new-departments', capabilities: ['app:panel', 'framework:bots:create'], admin: false, policy: {},
    setup: null, departments: [{id: 'd3', teams: [{id: 'e3', name: 'Operaciones'}]}]};
  const access = {report: async () => report};
  const calls = [];
  const workflow = setupSync({env, root: s.root, access,
    store: {profileAccessToken: async () => 'profile', profileStatus: () => ({connected: true})},
    deliverTeams: ({bearer, withdrawIds}) => s.run({env, access, credential: bearer, withdrawIds}),
    run: (command, args, options) => {
      if (command === 'git') return s.git(...args);
      if (!args[0]?.endsWith('bot-architect.cjs')) return '';
      const {OP, BOT_ID, PLAN_ID} = options.env;
      calls.push(OP);
      if (OP === 'list') return JSON.stringify({bots: [...runtime].map(([name, team]) => ({id: name, name, team}))});
      if (OP === 'plan') return JSON.stringify({planId: BOT_ID});
      assert.deepEqual(s.h.calls.at(-1).bots, [], 'withdrawal releases ownership before OMB apply');
      runtime.delete(PLAN_ID);
      const file = declaration(s.root);
      file.bots = file.bots.filter(bot => bot.name !== PLAN_ID);
      fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), JSON.stringify(file));
      return '{}';
    }});
  const result = await workflow.sync();
  assert.deepEqual(result.removed.teams, []);
  assert.deepEqual([...runtime.keys()], lost);
  assert.deepEqual(calls, []);
  assert.ok(Object.values(sync.readState(s.root).departments).every(record => record.managed));
  assert.equal(readState(env).etag, null);
});

test('setup sync preserves departments and retries when Biz refuses the agent', async () => {
  const {setup: setupSync, writeState, readState} = require('../extensions/biz/managed-setup.cjs');
  const s = setup({tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
  const env = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG, FYSO_DATA: path.join(s.root, '.data')};
  await s.run({env});
  const runtime = new Map(['Vendedor', 'Agente', 'Triage'].map(name => [name, name === 'Vendedor' ? 'Ventas' : 'Soporte']));
  writeState(env, {connected: true, etag: 'old-departments'});
  const report = {etag: 'moved', capabilities: ['app:panel', 'framework:bots:create'], admin: false, policy: {},
    setup: null, departments: [{id: 'd3', teams: [{id: 'e3', name: 'Operaciones'}]}]};
  const workflow = setupSync({env, root: s.root, access: {report: async () => report},
    store: {profileAccessToken: async () => 'profile', profileStatus: () => ({connected: true})},
    deliverTeams: async () => { throw Object.assign(Error('acceso_denegado: la credencial no tiene departamentos vigentes.'), {bizCode: 'acceso_denegado'}); },
    run: (command, args, options) => {
      if (command === 'git') return s.git(...args);
      if (!args[0]?.endsWith('bot-architect.cjs')) return '';
      const {OP, BOT_ID, PLAN_ID} = options.env;
      if (OP === 'list') return JSON.stringify({bots: [...runtime].map(([name, team]) => ({id: name, name, team}))});
      if (OP === 'plan') return JSON.stringify({planId: BOT_ID});
      runtime.delete(PLAN_ID);
      const file = declaration(s.root);
      file.bots = file.bots.filter(bot => bot.name !== PLAN_ID);
      fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), JSON.stringify(file));
      return '{}';
    }});
  const result = await workflow.sync();
  assert.deepEqual(result.removed.teams, []);
  assert.deepEqual([...runtime.keys()], ['Vendedor', 'Agente', 'Triage']);
  assert.ok(Object.values(sync.readState(s.root).departments).every(record => record.managed));
  assert.equal(readState(env).etag, null, 'the refused delivery is retried on the next sync');
});

test('a per-team acceso_denegado keeps its bizCode on the team result', async () => {
  const s = setup();
  const call = s.mcp.call;
  s.mcp.call = async (name, args) => {
    if (name === 'exportar_equipo' && args.equipo_id === 'e2') {
      throw Object.assign(Error('remote_error'), {rpc: {code: -32000}, bizCode: 'acceso_denegado'});
    }
    return call(name, args);
  };
  const result = await s.run();
  assert.equal(result.teams[0].applied, true);
  assert.deepEqual(result.teams[1], {equipoId: 'e2', department: 'Soporte', error: 'remote_error', bizCode: 'acceso_denegado'});
});

test('setup sync preserves departments on all per-team errors without independent assignment', async () => {
  const {setup: setupSync, writeState, readState} = require('../extensions/biz/managed-setup.cjs');
  for (const [bizCode, unreadable] of [['acceso_denegado', false], ['other', false], ['acceso_denegado', true]]) {
    const s = setup({tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
    const env = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG, FYSO_DATA: path.join(s.root, '.data')};
    await s.run({env});
    const runtime = new Map(['Vendedor', 'Agente', 'Triage'].map(name => [name, name === 'Vendedor' ? 'Ventas' : 'Soporte']));
    writeState(env, {connected: true, etag: 'old-departments'});
    // Moved out of Soporte: the profile report keeps Ventas only.
    const report = {etag: 'moved', capabilities: ['app:panel', 'framework:bots:create'], admin: false, policy: {},
      setup: null, departments: [{id: 'd1', teams: [{id: 'e1', name: 'Ventas'}]}]};
    const workflow = setupSync({env, root: s.root, access: {report: async () => report},
      store: {profileAccessToken: async () => 'profile', profileStatus: () => ({connected: true})},
      deliverTeams: async () => ({managed: true, project: null, departments: [], ...(unreadable && {unreadable: true}), teams: [
        {equipoId: 'e1', department: 'Ventas', version: 2, applied: false},
        {equipoId: 'e2', department: 'Soporte', error: 'remote_error', bizCode}]}),
      run: (command, args, options) => {
        if (command === 'git') return s.git(...args);
        if (!args[0]?.endsWith('bot-architect.cjs')) return '';
        const {OP, BOT_ID, PLAN_ID} = options.env;
        if (OP === 'list') return JSON.stringify({bots: [...runtime].map(([name, team]) => ({id: name, name, team}))});
        if (OP === 'plan') return JSON.stringify({planId: BOT_ID});
        runtime.delete(PLAN_ID);
        const file = declaration(s.root);
        file.bots = file.bots.filter(bot => bot.name !== PLAN_ID);
        fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), JSON.stringify(file));
        return '{}';
      }});
    const result = await workflow.sync();
    const label = `${bizCode}${unreadable ? ' unreadable' : ''}`;
    assert.deepEqual(result.removed?.teams ?? [], [], label);
    assert.deepEqual([...runtime.keys()], ['Vendedor', 'Agente', 'Triage'], label);
    assert.equal(sync.readState(s.root).departments.Ventas.managed, true, label);
    assert.equal(Boolean(sync.readState(s.root).departments.Soporte.managed), true, label);
  }
});

test('the teams hook treats an acceso_denegado from Biz as a notice, per team or on the listing; other team errors still fail', t => {
  const {root} = project();
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const scripts = path.join(root, 'framework', 'scripts');
  fs.mkdirSync(scripts, {recursive: true});
  for (const script of ['managed-bots.cjs', 'team-template.cjs']) fs.writeFileSync(path.join(scripts, script), 'exports.record = () => {};');
  const preload = path.join(root, 'fake-transport.cjs');
  fs.writeFileSync(preload, `
    Object.defineProperty(globalThis, 'fetch', {value: async (_url, options) => {
      const {id, method, params} = JSON.parse(options.body);
      const reply = result => Response.json({jsonrpc: '2.0', id, result});
      const refuse = () => Response.json({jsonrpc: '2.0', id, error: {code: -32000, message: 'acceso_denegado: la credencial no tiene departamentos vigentes.'}});
      if (method === 'initialize') return reply({protocolVersion: '2025-03-26'});
      if (method === 'notifications/initialized') return new Response(null, {status: 202});
      if (method === 'tools/list') return reply({tools: [{name: 'proyectos_framework'}]});
      if (params.name === 'proyectos_framework') {
        if (process.env.REFUSE === 'listing') return refuse();
        return reply({structuredContent: {organizacion: '${ORG}',
          proyectos: [{proyecto_id: '${PROJECT}', equipos: [{equipo_id: 'e1', nombre: 'Soporte'}, {equipo_id: 'e2', nombre: 'Ventas'}]}]}});
      }
      if (params.name !== 'exportar_equipo') throw Error('unexpected tool');
      if (params.arguments.equipo_id === 'e1') return refuse();
      if (process.env.REFUSE === 'mixed') return Response.json({error: 'export_denied'}, {status: 403});
      return refuse();
    }});
  `);
  const notice = team => `Fyso Biz: managed teams: Fyso Biz no longer assigns this agent team ${team}; the next setup sync withdraws it`;
  for (const [refuse, status, stderr] of [
    ['teams', 0, [notice('Soporte'), notice('Ventas')]],
    ['listing', 0, ['Fyso Biz: managed teams: Fyso Biz assigns this agent no team now; the next setup sync withdraws the departments it left']],
    ['mixed', 1, [notice('Soporte'), 'Fyso Biz: managed teams failed: biz_http_error (HTTP 403, export_denied, Ventas)']],
  ]) {
    const result = runHook(root, {NODE_OPTIONS: `--require "${preload}"`, BOT_FYSO_BIZ_TOKEN: 'fyb_test_hook_credential',
      FYSO_BIZ_ACCESS_PROJECT: PROJECT, REFUSE: refuse});
    assert.equal(result.status, status, `${refuse}: ${result.stderr}`);
    assert.deepEqual(result.stderr.trim().split('\n'), stderr, refuse);
  }
});

test('status cannot transfer a managed record onto an unrelated local department', async () => {
  const s = setup({teams: {e1: twoTeams().e1}});
  await s.run();
  const file = declaration(s.root);
  file.teams.push({name: 'Local', firma: 'personal'});
  file.bots.push({name: 'Mine', team: 'Local'});
  fs.writeFileSync(path.join(s.root, 'project/bots/team.yaml'), JSON.stringify(file));
  s.mcp.teams.e1.nombre = 'Local';
  s.mcp.teams.e1.version++;
  await sync.status({mcp: s.mcp, root: s.root, tpl: templates(s.root)});
  const delivered = await s.run();
  assert.equal(delivered.teams[0].error, 'name_taken');
  assert.deepEqual(declaration(s.root), file);
  assert.equal(sync.readState(s.root).departments.Ventas.equipoId, 'e1');
});

// C1: the brief the bots receive lists the team's departments (team-departments.cjs).
const BRIEF = 'Sell carefully.', BY_DEPARTMENT = {FYSO_BIZ_ACCESS_ORGANIZATION: ORG};
const yamlOf = require('../extensions/biz/team.cjs').yamlModule();
const briefTeams = () => Object.fromEntries(Object.entries(twoTeams()).map(([id, t]) => [id,
  {...t, team: yamlOf.stringify({version: 1, teams: [{name: t.nombre, brief: `${BRIEF} ${t.nombre}`}], bots: t.bots.map(name => ({name, team: t.nombre}))})}]));
function recording(root) {
  const written = [], base = templates(root);
  return {written, tpl: {...base, importPackage: async pkg => { written.push(pkg); return base.importPackage(pkg); }}};
}
const briefOf = pkg => yamlOf.parse(pkg.team).teams[0].brief;

test('the brief of a team lists its departments after the Biz-authored text; a second run changes nothing', async () => {
  const s = setup({teams: briefTeams(), tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
  const {written, tpl} = recording(s.root);
  await s.run({tpl, env: BY_DEPARTMENT});
  const ventas = briefOf(written.find(p => p.departamento === 'Ventas')), soporte = briefOf(written.find(p => p.departamento === 'Soporte'));
  assert.ok(ventas.startsWith(`${BRIEF} Ventas\n\n<!-- fyso-biz:departments -->`));
  assert.match(ventas, /- Ventas \(id: d1\)/);
  assert.doesNotMatch(ventas, /Soporte \(id/);
  // The team in two departments lists both and tells the bot to pick the request's department.
  assert.match(soporte, /- Soporte \(id: d2\)\n- Ventas \(id: d1\)/);
  assert.match(soporte, /use the department of the request you are working on/);
  assert.deepEqual(sync.readState(s.root).departments.Soporte.departments, [{id: 'd2', name: 'Soporte'}, {id: 'd1', name: 'Ventas'}]);
  written.length = 0;
  const again = await s.run({tpl, env: BY_DEPARTMENT});
  assert.deepEqual(again.teams.map(t => t.applied), [false, false]);
  assert.equal(written.length, 0);
});

test('a change in the departments of a team applies it again at the same version', async () => {
  const s = setup({teams: briefTeams(), tools: ['departamentos_framework', 'listar_equipos', 'exportar_equipo']});
  const {written, tpl} = recording(s.root);
  await s.run({tpl, env: BY_DEPARTMENT});
  written.length = 0;
  s.mcp.departamentos = [
    {departamento_id: 'd1', nombre: 'Ventas', rol: {id: 'lider'}, equipos: [{equipo_id: 'e1', nombre: 'Ventas'}, {equipo_id: 'e2', nombre: 'Soporte'}]},
    {departamento_id: 'd2', nombre: 'Soporte', rol: {id: 'miembro'}, equipos: [{equipo_id: 'e2', nombre: 'Soporte'}]},
    {departamento_id: 'd3', nombre: 'Finanzas', rol: {id: 'miembro'}, equipos: [{equipo_id: 'e1', nombre: 'Ventas'}]}];
  const result = await s.run({tpl, env: BY_DEPARTMENT});
  assert.deepEqual(result.teams.map(t => [t.equipoId, t.applied]), [['e2', false], ['e1', true]]);
  assert.match(briefOf(written[0]), /- Finanzas \(id: d3\)\n- Ventas \(id: d1\)/);
});
