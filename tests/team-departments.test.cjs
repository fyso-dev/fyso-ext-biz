const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), {execFileSync} = require('node:child_process');
const sync = require('../extensions/biz/teams-sync.cjs');
const departments = require('../extensions/biz/team-departments.cjs');
const yaml = require('../extensions/biz/team.cjs').yamlModule();

const BIZ_BRIEF = 'Answer customers with care.';
const pkgOf = brief => ({formato: 'omb-team/1', departamento: 'Ventas', skills: [],
  team: yaml.stringify({version: 1, teams: [{name: 'Ventas', ...(brief !== undefined && {brief})}], bots: [{name: 'Vendedor', team: 'Ventas'}]})});

// A project whose framework module keeps what was imported, as OpenMausBot would read it back:
// the team brief is returned as it was written, trailing newlines trimmed, as the real digest does.
function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-departments-'));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'});
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  fs.mkdirSync(path.join(root, 'project'));
  fs.mkdirSync(path.join(root, 'framework/scripts'), {recursive: true});
  fs.writeFileSync(path.join(root, 'framework/scripts/team-template.cjs'), `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const yaml = require(${JSON.stringify(path.resolve(__dirname, '../extensions/biz/team.cjs'))}).yamlModule();
const store = ${JSON.stringify(path.join(root, 'store.json'))};
const read = () => { try { return JSON.parse(fs.readFileSync(store, 'utf8')); } catch { return {}; } };
const digest = pkg => { const team = yaml.parse(pkg.team); for (const t of team.teams) if (typeof t.brief === 'string') t.brief = t.brief.replace(/\\s+$/, ''); return crypto.createHash('sha256').update(JSON.stringify(team)).digest('hex'); };
module.exports = {digest, departments: () => Object.keys(read()), validate() {},
  async importPackage(pkg) { fs.writeFileSync(store, JSON.stringify({...read(), [pkg.departamento]: pkg})); return {proposedTeamYaml: 'p', currentTeamYaml: 'c', commit: 'x'}; },
  async exportDepartment(name) { const pkg = read()[name]; if (!pkg) throw Error('unknown'); return {package: pkg, digest: digest(pkg), legacyDigest: digest(pkg)}; }};
`);
  fs.writeFileSync(path.join(root, 'README'), 'x'); git('add', '.'); git('commit', '-qm', 'init');
  return {root, git, imported: () => JSON.parse(fs.readFileSync(path.join(root, 'store.json'), 'utf8')).Ventas};
}
function biz(pkg, {tools = ['listar_equipos', 'exportar_equipo', 'departamentos_framework', 'proponer_cambio_equipo'], deps} = {}) {
  const published = [], dep = deps ?? [{departamento_id: 'd2', nombre: 'Zeta', equipos: [{equipo_id: 'e1'}]}, {departamento_id: 'd1', nombre: 'Alfa', equipos: [{equipo_id: 'e1'}, {equipo_id: 'e9'}]}, {departamento_id: 'd3', nombre: 'Other', equipos: [{equipo_id: 'e9'}]}];
  return {published, initialize: async () => {}, tools: async () => tools.map(name => ({name})),
    call: async (name, args = {}) => {
      if (name === 'exportar_equipo') return {equipo: {id: 'e1', version: 1}, paquete: pkg};
      if (name === 'listar_equipos') return {equipos: [{id: 'e1', version: 1, nombre: 'Ventas'}]};
      if (name === 'departamentos_framework') return {organizacion: 'acme', departamentos: dep};
      if (name === 'proponer_cambio_equipo') { published.push(args.paquete); return {propuesta: {id: 'p1', creado_en: '2026-12-07T00:00:00Z'}}; }
      throw Error(`unexpected ${name}`);
    }};
}

test('the generated section is sorted, sanitized and the same every time', () => {
  const list = [{id: 'd2', name: 'Zeta'}, {id: 'd1', name: 'Alfa `injected`\n## Heading'}, {id: '', name: 'no id'}];
  const section = departments.section(list);
  assert.equal(section, departments.section([...list].reverse()));
  assert.ok(section.startsWith(departments.START) && section.endsWith(departments.END));
  assert.ok(section.indexOf('(id: d1)') < section.indexOf('(id: d2)'));
  assert.doesNotMatch(section, /`injected`|\n## Heading/);
  assert.match(section, /Anchor every Fyso Biz read and write to one of these departments explicitly/);
  assert.match(section, /use the department of the request you are working on/);
  assert.equal(departments.section([...list, {id: 'd1', name: 'duplicate'}]), section);
  assert.equal(departments.section([]), '');
  assert.doesNotMatch(departments.section([{id: 'd1', name: 'Solo'}]), /several/);
});

test('apply keeps the Biz brief intact, is idempotent, and strip restores exactly the Biz package', () => {
  const original = pkgOf(BIZ_BRIEF), list = [{id: 'd1', name: 'Alfa'}, {id: 'd2', name: 'Zeta'}];
  const applied = departments.apply(original, list, yaml);
  const brief = yaml.parse(applied.team).teams[0].brief;
  assert.ok(brief.startsWith(`${BIZ_BRIEF}\n\n${departments.START}`));
  assert.deepEqual(departments.apply(applied, list, yaml), applied);
  assert.equal(yaml.parse(departments.strip(applied, yaml).team).teams[0].brief, BIZ_BRIEF);
  assert.equal(departments.strip(original, yaml), original);
  // A team with no brief gets only the section, and strip takes the brief away again.
  const bare = departments.apply(pkgOf(undefined), list, yaml);
  assert.equal(yaml.parse(bare.team).teams[0].brief, departments.section(list));
  assert.equal('brief' in yaml.parse(departments.strip(bare, yaml).team).teams[0], false);
  // No departments, or a package without a team entry: unchanged.
  assert.equal(departments.apply(original, [], yaml), original);
  const noTeam = {...original, team: 'bots:\n  - name: A\n'};
  assert.equal(departments.apply(noTeam, list, yaml), noTeam);
});

test('a pulled team carries its departments and is not seen as changed locally', async () => {
  const p = project(), mcp = biz(pkgOf(BIZ_BRIEF));
  const pulled = await sync.pull({mcp, root: p.root, equipoId: 'e1', git: (...a) => p.git(...a)});
  const brief = yaml.parse(p.imported().team).teams[0].brief;
  assert.match(brief, /- Alfa \(id: d1\)\n- Zeta \(id: d2\)/);
  assert.doesNotMatch(brief, /Other/);
  assert.deepEqual(sync.readState(p.root).departments.Ventas.departments, [{id: 'd1', name: 'Alfa'}, {id: 'd2', name: 'Zeta'}]);
  assert.equal(pulled.department, 'Ventas');
  // The department as OpenMausBot now holds it is the package Biz sent: synchronized, nothing to propose.
  const rows = (await sync.status({mcp, root: p.root, git: (...a) => p.git(...a)})).departments;
  assert.deepEqual(rows.map(r => [r.department, r.state]), [['Ventas', 'synced']]);
  assert.equal(p.git('status', '--porcelain', '--', 'project').trim(), '');
  // The Biz-authored part still counts: editing it is a local change, and the proposal never carries the section.
  const edited = pkgOf(`${BIZ_BRIEF} Edited.`), store = path.join(p.root, 'store.json');
  const current = JSON.parse(fs.readFileSync(store, 'utf8'));
  current.Ventas = departments.apply(edited, [{id: 'd1', name: 'Alfa'}], yaml);
  fs.writeFileSync(store, JSON.stringify(current));
  assert.equal((await sync.status({mcp, root: p.root, git: (...a) => p.git(...a)})).departments[0].state, 'propose');
  await sync.propose({mcp, root: p.root, department: 'Ventas', git: (...a) => p.git(...a)});
  assert.equal(yaml.parse(mcp.published[0].team).teams[0].brief, `${BIZ_BRIEF} Edited.`);
});

test('without departments in Biz the brief is left exactly as Biz wrote it', async () => {
  const p = project();
  await sync.pull({mcp: biz(pkgOf(BIZ_BRIEF), {tools: ['listar_equipos', 'exportar_equipo']}), root: p.root, equipoId: 'e1', git: (...a) => p.git(...a)});
  assert.equal(yaml.parse(p.imported().team).teams[0].brief, BIZ_BRIEF);
  assert.equal(sync.readState(p.root).departments.Ventas.departments, undefined);
  const q = project();
  await sync.pull({mcp: biz(pkgOf(BIZ_BRIEF), {deps: []}), root: q.root, equipoId: 'e1', git: (...a) => q.git(...a)});
  assert.equal(yaml.parse(q.imported().team).teams[0].brief, BIZ_BRIEF);
});
