// Run inside the generated project's mise environment, against its pinned framework and OMB.
const path = require('node:path');
const fs = require('node:fs');
const root = process.cwd();
const tpl = require(path.join(root, 'framework/scripts/team-template.cjs'));
const {asApplied} = require(path.join(root, 'extensions/biz/teams-sync.cjs'));
const {panelActions} = require(path.join(root, 'extensions/biz/managed-teams.cjs'));
const department = 'Soporte E2E';
const profiles = [
  {name: 'Mesa E2E', skill: 'clasificar', soul: 'Clasificá las consultas por prioridad.', instruction: 'Asigná una prioridad y explicá el motivo.'},
  {name: 'Seguimiento E2E', skill: 'confirmar', soul: 'Confirmá la resolución con la persona.', instruction: 'Registrá la respuesta y cerrá el seguimiento.'},
];

function fixture() {
  const skills = profiles.map(({skill, instruction}) => ({path: `skills/${skill}/SKILL.md`,
    contenido: `---\nname: ${skill}\ndescription: ${instruction}\n---\n${instruction}\n`}));
  const team = {version: 1, teams: [{name: department, brief: 'Resolver las consultas y documentar su seguimiento.'}],
    bots: profiles.map(({name, soul}, i) => ({name, soul, team: department, model: 'claude/claude-sonnet-5',
      approval: 'ask', computer: 'off', skills: [{file: skills[i].path}]})),
    rooms: [{name: 'Guardia E2E', team: department, members: profiles.map(p => p.name), responder: profiles[0].name}]};
  return {formato: 'omb-team/1', departamento: department, team: JSON.stringify(team), skills};
}

async function main(op) {
  if (op === 'seed') {
    const draft = await tpl.importPackage(fixture(), {root});
    const actions = panelActions(root);
    const params = {TEAM_B64: Buffer.from(draft.proposedTeamYaml).toString('base64'),
      TEAM_BASE_B64: Buffer.from(draft.currentTeamYaml).toString('base64')};
    const plan = await actions('plan', params);
    const applied = await actions('apply', {...params, REMOVAL_REVISION: plan.removalRevision ?? ''});
    if (typeof applied.commit !== 'string') throw Error('team apply failed');
  }
  if (op === 'canonical' || op === 'as-applied') {
    const remote = JSON.parse(fs.readFileSync(0, 'utf8'));
    const pkg = tpl.canonicalize(op === 'as-applied' ? asApplied(remote) : remote);
    return {digest: tpl.digest(pkg), package: pkg};
  }
  const local = await tpl.exportDepartment(department, {root});
  // Check individual fields against the seed as well as comparing the exported packages.
  const expected = tpl.validate(fixture()), actual = tpl.validate(local.package);
  const assert = require('node:assert/strict');
  assert.deepEqual(actual.teams, expected.teams);
  assert.deepEqual(actual.rooms, expected.rooms);
  assert.equal(actual.bots.length, expected.bots.length);
  for (const [i, bot] of expected.bots.entries()) {
    for (const key of Object.keys(bot)) assert.deepEqual(actual.bots[i][key], bot[key], `${bot.name}.${key}`);
  }
  assert.deepEqual(local.package.skills, tpl.canonicalize(fixture()).skills);
  return local;
}

main(process.argv[2]).then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error.message); process.exitCode = 1;
});
