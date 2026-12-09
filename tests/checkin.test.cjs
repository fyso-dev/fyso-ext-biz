const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {checkin, dueCheckin} = require('../extensions/biz/checkin.cjs');
const {config: targets} = require('../extensions/biz/dispatch.cjs');
const proxy = require('../extensions/biz/mcp-proxy.cjs');

const NOW = () => new Date('2026-12-08T09:00:00Z');
function fixture(config = {enabled: true, kind: 'bot', target: 'bot-default'}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-checkin-')); fs.mkdirSync(path.join(root, 'project'));
  if (config) fs.writeFileSync(path.join(root, 'project/biz-dispatch.json'), JSON.stringify(config));
  return {root, env: {FYSO_ROOT: root, FYSO_DATA: path.join(root, '.data'), FYSO_OMB_PORT: '12345', FYSO_BIZ_URL: 'https://biz.example'}};
}
// Biz: departments with objectives, and each objective's check-ins.
function remote({departments = [{id: 'd1', nombre: 'Ventas'}, {id: 'd2', nombre: 'Soporte'}], objectives = {}, checkins = {}} = {}) {
  const calls = [];
  return {calls, initialize: async () => {}, call: async (name, args = {}) => {
    calls.push([name, args]);
    if (name === 'contexto') return {departamentos_disponibles: departments.filter(d => !args.departamento_id || d.id === args.departamento_id)};
    if (name === 'listar_objetivos') return (objectives[args.departamento_id] || []).map(id => ({id, departamento_id: args.departamento_id, estado: 'activo'}));
    if (name === 'listar_checkins') return checkins[args.objetivo_id] || [];
    throw Error(`unexpected ${name}`);
  }};
}
const due = (id, extra = {}) => ({id, estado: 'pendiente', esperado_en: '2026-12-08', plazo_hasta: '2026-12-12', ...extra});

test('only due check-ins are chosen: overdue first, then pending on or before today', () => {
  assert.equal(dueCheckin([due('later', {esperado_en: '2026-12-09'}), {...due('done'), estado: 'registrado'}, {...due('late'), estado: 'tardio'}], '2026-12-08'), null);
  assert.equal(dueCheckin([due('today'), due('over', {estado: 'vencido', esperado_en: '2026-12-01'})], '2026-12-08').id, 'over');
  assert.equal(dueCheckin([due('b', {esperado_en: '2026-12-07'}), due('a', {esperado_en: '2026-12-02'})], '2026-12-08').id, 'a');
  assert.equal(dueCheckin([due('bad id!')], '2026-12-08'), null);
});

test('asks the department bot once per due check-in, with the link, and never twice', async () => {
  const {env} = fixture({enabled: true, default: 'bot-default', departments: {d2: 'bot-support'}});
  const mcp = remote({objectives: {d1: ['o1', 'o2'], d2: ['o3']}, checkins: {o1: [due('c1')], o2: [due('c2', {esperado_en: '2026-12-20'})], o3: [due('c3', {estado: 'vencido', esperado_en: '2026-11-30'})]}});
  const sent = [], deliver = async (target, port, id, options) => { sent.push({target, port, id, options}); return {threadId: 't'}; };
  const first = await checkin({env, mcp, deliver, now: NOW});
  assert.deepEqual([first.due, first.sent, first.uncertain], [2, 2, 0]);
  assert.deepEqual(sent.map(s => [s.id, s.target.target]), [['c1', 'bot-default'], ['c3', 'bot-support']]);
  assert.equal(sent[0].port, '12345');
  assert.match(sent[0].options.message, /check-in c1.*department d1/);
  assert.match(sent[0].options.message, /guardar_plan_objetivo/);
  assert.match(sent[0].options.message, /Do not complete the check-in and do not call completar_checkin/);
  assert.match(sent[0].options.message, /https:\/\/biz\.example\/objetivos\/o1/);
  // A rerun asks for nothing: the handled ids are recorded locally.
  const again = await checkin({env, mcp, deliver, now: NOW});
  assert.deepEqual([again.due, again.sent], [2, 0]);
  assert.equal(sent.length, 2);
  // Only reads are used: the check-in is never completed from here.
  assert.deepEqual([...new Set(mcp.calls.map(c => c[0]))].sort(), ['contexto', 'listar_checkins', 'listar_objetivos']);
});

test('an objective with several due check-ins is asked one per run, in priority order, each exactly once', async () => {
  const {env} = fixture();
  const mcp = remote({objectives: {d1: ['o1']}, checkins: {o1: [due('second', {esperado_en: '2026-12-05'}), due('first', {estado: 'vencido', esperado_en: '2026-12-01'})]}});
  const sent = [], deliver = async (target, port, id) => { sent.push(id); return {}; };
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await checkin({env, mcp, deliver, now: NOW}));
  assert.deepEqual(sent, ['first', 'second']);
  assert.deepEqual(runs.map(r => [r.due, r.sent]), [[1, 1], [1, 1], [1, 0]]);
});

test('an ambiguous handoff is recorded and not retried', async () => {
  const {env} = fixture(); let count = 0;
  const mcp = remote({objectives: {d1: ['o1']}, checkins: {o1: [due('c1')]}});
  const deliver = async () => { count++; throw Error('lost'); };
  assert.equal((await checkin({env, mcp, deliver, now: NOW})).uncertain, 1);
  await checkin({env, mcp, deliver, now: NOW});
  assert.equal(count, 1);
});

test('a department without a bot is skipped with its reason; no dispatch config skips everything', async () => {
  const {env} = fixture({enabled: true, departments: {d1: 'bot-sales'}});
  const mcp = remote({objectives: {d1: ['o1'], d2: ['o3']}, checkins: {o1: [due('c1')], o3: [due('c3')]}});
  const sent = [], result = await checkin({env, mcp, deliver: async (_t, _p, id) => sent.push(id), now: NOW});
  assert.deepEqual(sent, ['c1']);
  assert.deepEqual(result.skipped, [{department: 'd2', reason: 'no_bot'}]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.FYSO_DATA, 'ext/biz/checkin/last-run.json'), 'utf8')).skipped, result.skipped);
  assert.equal((await checkin({env: fixture(null).env, mcp, deliver: async () => assert.fail('sent'), now: NOW})).enabled, false);
  assert.equal((await checkin({env: fixture({enabled: false}).env, mcp, deliver: async () => assert.fail('sent'), now: NOW})).enabled, false);
});

test('a room destination is never used: no record, no delivery, skipped as no_bot', async () => {
  const configs = [{enabled: true, kind: 'room', target: 'room-1'}, {enabled: true, default: {kind: 'room', target: 'room-1'}}];
  for (const config of configs) {
    let resolved;
    try { resolved = targets(fixture(config).root); } catch { continue; } // the reader may refuse this shape
    if (resolved?.default?.kind === 'bot') continue;
    const {env} = fixture(config), mcp = remote({departments: [{id: 'd1', nombre: 'V'}], objectives: {d1: ['o1']}, checkins: {o1: [due('c1')]}});
    const result = await checkin({env, mcp, deliver: async () => assert.fail('sent'), now: NOW});
    assert.equal(result.sent, 0);
    assert.deepEqual(result.skipped, [{department: 'd1', reason: 'no_bot'}]);
    assert.deepEqual(fs.readdirSync(path.join(env.FYSO_DATA, 'ext/biz/checkin')).filter(f => f !== 'last-run.json'), []);
  }
});

test('FYSO_BIZ_DEPARTMENT limits the run to one department; the run is bounded', async () => {
  const {env} = fixture();
  const mcp = remote({objectives: {d1: ['o1'], d2: ['o3']}, checkins: {o1: [due('c1')], o3: [due('c3')]}});
  const sent = []; await checkin({env: {...env, FYSO_BIZ_DEPARTMENT: 'd2'}, mcp, deliver: async (_t, _p, id) => sent.push(id), now: NOW});
  assert.deepEqual(sent, ['c3']);
  const ids = Array.from({length: 30}, (_, i) => `o${i}`), checkins = Object.fromEntries(ids.map(id => [id, [due(`c-${id}`)]]));
  const many = fixture(), result = await checkin({env: many.env, mcp: remote({departments: [{id: 'd1', nombre: 'V'}], objectives: {d1: ids}, checkins}), deliver: async () => ({}), now: NOW});
  assert.equal(result.sent, 20);
  assert.deepEqual(result.skipped, [{department: 'd1', reason: 'run_limit'}]);
});

test('config and environment fail closed', async () => {
  assert.equal(targets(fixture(null).root), null);
  assert.throws(() => targets((() => { const f = fixture(); fs.writeFileSync(path.join(f.root, 'project/biz-dispatch.json'), '{'); return f.root; })()), /invalid_dispatch_config/);
  // One reader (dispatch.cjs): a malformed entry fails closed, and the legacy single target is the default.
  assert.throws(() => targets(fixture({enabled: true, departments: {d1: '-bad'}}).root), /invalid_dispatch_config/);
  assert.deepEqual(targets(fixture({enabled: true, departments: {d2: {kind: 'room', target: 'room-1'}}}).root).departments, {d2: {kind: 'room', target: 'room-1'}});
  assert.deepEqual(targets(fixture({enabled: true, kind: 'bot', target: 'old'}).root), {default: {kind: 'bot', target: 'old'}, departments: {}});
  const {env} = fixture();
  await assert.rejects(checkin({env: {...env, FYSO_OMB_PORT: ''}, mcp: remote(), now: NOW}), /missing_project_port/);
  await assert.rejects(checkin({env: {...env, FYSO_BIZ_DEPARTMENT: 'bad id'}, mcp: remote(), now: NOW}), /invalid_department/);
});

test('the proxy never lets a bot complete a check-in or list departments', async () => {
  const calls = [], relay = async (method, params) => { calls.push([method, params]); return {content: []}; };
  for (const name of ['completar_checkin', 'crear_checkin', 'departamentos_framework']) {
    const denied = await proxy.handle({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: {checkin_id: 'c1', resumen: 'x'}}}, relay);
    assert.equal(denied.error.code, -32602, name);
  }
  assert.equal(calls.length, 0);
  assert.ok(proxy.ALLOWED.has('guardar_plan_objetivo') && proxy.ALLOWED.has('listar_checkins') && proxy.ALLOWED.has('vision_objetivo'));
});

test('a department without its own bot falls back to the default, then to the legacy target, through the dispatch reader', async () => {
  for (const config of [{enabled: true, default: 'bot-default', departments: {d2: 'bot-support'}}, {enabled: true, kind: 'bot', target: 'bot-default'}]) {
    const {env} = fixture(config);
    const sent = [];
    await checkin({env, mcp: remote({objectives: {d1: ['o1']}, checkins: {o1: [due('c1')]}}), deliver: async target => { sent.push(target.target); return {}; }, now: NOW});
    assert.deepEqual(sent, ['bot-default']);
  }
});
