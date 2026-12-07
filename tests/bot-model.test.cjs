const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {botModel, canSelectModel} = require('../extensions/biz/bot-model.cjs');

const bot = {id: 'agent-1', name: 'Mesa', section: 'Soporte'};
const report = {capabilities: ['app:panel'], departments: [
  {name: 'Soporte', role: {levels: {agentes: 1}}, teams: [{id: 'team-1'}]},
]};
const state = {departments: {Soporte: {equipoId: 'team-1', bots: ['Mesa']}}};

test('requires the agent and team to belong to the current department access', () => {
  assert.equal(canSelectModel(report, state, bot), true);
  assert.equal(canSelectModel(report, {departments: {}}, bot), true);
  assert.equal(canSelectModel(null, state, bot), false);
  assert.equal(canSelectModel({...report, capabilities: []}, state, bot), false);
  assert.equal(canSelectModel({...report, reauthorizeRequired: true}, state, bot), false);
  assert.equal(canSelectModel(report, state, {...bot, section: ''}), false);
  assert.equal(canSelectModel(report, {departments: {Soporte: {...state.departments.Soporte, pending: true}}}, bot), false);
  assert.equal(canSelectModel(report, state, {...bot, name: 'Otro'}), false);
  assert.equal(canSelectModel(report, state, {...bot, section: 'Ventas'}), false);
  assert.equal(canSelectModel({...report, frozen: true}, state, bot), false);
  assert.equal(canSelectModel({...report, departments: [{...report.departments[0], teams: []}]}, state, bot), false);
});

test('the scoped endpoint sends only a native model patch and rejects extra fields', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fyso-agent-model-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'caddy'));
  fs.mkdirSync(path.join(root, 'project'));
  fs.writeFileSync(path.join(root, 'caddy/omb-session'), 'fixture');
  fs.writeFileSync(path.join(root, 'project/biz-teams.json'), JSON.stringify(state));
  const patches = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'PATCH') {
      patches.push({url, body: JSON.parse(options.body)});
      return Response.json({ok: true});
    }
    return Response.json({bots: [bot]});
  });
  const send = async (data, {method = 'POST', id = 'agent-1', port = '48442'} = {}) => {
    const req = {method, async *[Symbol.asyncIterator]() { yield JSON.stringify(data); }};
    const res = {writeHead(status) { this.status = status; return this; }, end() {}};
    await botModel(req, res, new URL('/profile/bot-model?' + new URLSearchParams({bot: id}), 'http://localhost'), {
      env: {FYSO_ROOT: root, FYSO_DATA: root, FYSO_OMB_PORT: port}, report,
    });
    return res.status;
  };
  assert.equal(await send(null, {method: 'GET'}), 200);
  assert.equal(await send(null, {id: 'agent-2'}), 403);
  assert.equal(await send(null, {id: '../agent-1'}), 400);
  assert.equal(await send(null, {port: '0'}), 503);
  assert.equal(await send({instanceId: 'codex', model: 'example', name: 'changed'}), 400);
  assert.deepEqual(patches, []);
  assert.equal(await send({instanceId: 'codex', model: 'example'}), 200);
  assert.deepEqual(patches, [{url: 'http://127.0.0.1:48442/api/bots/agent-1', body: {
    modelSelection: {instanceId: 'codex', model: 'example'}, requireAvailableModel: true, keepThreadModels: true,
  }}]);
});
