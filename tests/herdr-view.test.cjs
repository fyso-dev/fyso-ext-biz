const {test} = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const view = path.join(__dirname, '../extensions/biz/herdr/overview');
const load = () => import(path.join(view, 'model.js'));

test('mod manifest, pages declaration and locales are consistent', () => {
  assert.equal(JSON.parse(fs.readFileSync(path.join(view, 'mod.json'), 'utf8')).place, 'none');
  assert.match(fs.readFileSync(path.join(__dirname, '../extensions/biz/pages/overview.yaml'), 'utf8'), /^herdr: herdr\/overview$/m);
  const es = JSON.parse(fs.readFileSync(path.join(view, 'locales/es.json'), 'utf8')), en = JSON.parse(fs.readFileSync(path.join(view, 'locales/en.json'), 'utf8'));
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort());
  // Neutral tu: no voseo left in the Spanish strings.
  for (const [key, text] of Object.entries(es)) assert.doesNotMatch(text, /\b(Conectá|Tenés|Podés|Volvé|Probá|Elegí|Traé|Revisá|Actualizá|Sos|acá)\b/, key);
});

test('the view never reaches the project except through the host CLI', () => {
  const source = fs.readFileSync(path.join(view, 'main.js'), 'utf8');
  assert.doesNotMatch(source, /fetch\(|cookies|\.sock|BOT_FYSO_BIZ_TOKEN|Array\.prototype\.at|\.at\(|Intl\./);
});

test('capabilities fail closed and unmanaged allows everything', async () => {
  const m = await load();
  assert.equal(m.allowed(undefined, 'x'), false);
  assert.equal(m.allowed({state: 'unmanaged'}, 'x'), true);
  assert.equal(m.allowed({state: 'signed-in', capabilities: ['x']}, 'x'), true);
  assert.equal(m.allowed({state: 'signed-in', capabilities: ['x']}, 'y'), false);
  for (const state of ['signed-out', 'unreachable', 'no-access']) assert.equal(m.viewAllowed({state, capabilities: [m.PAGE]}), false);
  assert.equal(m.viewAllowed({state: 'signed-in', capabilities: [m.PAGE]}), true);
});

test('tabs follow the web page rules', async () => {
  const {tabs, activeTab} = await load();
  const signed = {state: 'signed-in'};
  assert.deepEqual(tabs({connected: true, managed: false}), ['teams', 'business', 'work']);
  assert.deepEqual(tabs({connected: true, managed: true, profileConnected: true, access: signed}), ['teams', 'business', 'work', 'access', 'setup']);
  assert.deepEqual(tabs({connected: false, managed: true}), ['setup']);
  assert.equal(activeTab('teams', ['setup'], false), 'setup');
  assert.equal(activeTab('access', ['teams'], true), 'teams');
});

test('team and sync states, KPI progress and policy lines', async () => {
  const m = await load();
  assert.equal(m.teamState({localVersion: null, version: 1}), 'new');
  assert.equal(m.teamState({localVersion: 3, version: 4}), 'update');
  assert.equal(m.teamState({localVersion: 4, version: 4}), 'current');
  assert.deepEqual(m.syncActions({state: 'conflict', equipoId: 't'}, {mayCheck: true, mayPrepare: false}).map(a => [a.id, a.enabled]), [['keepBiz', false], ['keepMine', true]]);
  assert.deepEqual(m.syncActions({state: 'unpublished', managed: true}, {mayCheck: true}), []);
  assert.equal(m.progress(48200, 60000), 80);
  assert.equal(m.progress(null, 5), null);
  assert.deepEqual(m.policyLines({preset: 'x', bots: 9, shell: -1, ai: 2}).slice(2, 6), [['bots', 1], ['read', 0], ['write', 0], ['shell', 0]]);
  assert.equal(m.roleKey({role: {id: 'lider'}}), 'lider');
  assert.equal(m.roleKey({role: {id: 'z'}}), 'custom');
});

test('numbers and relative times work without Intl', async () => {
  const m = await load();
  assert.equal(m.formatNumber(48200, 'es'), '48.200');
  assert.equal(m.formatNumber(48200, 'en'), '48,200');
  assert.equal(m.formatNumber(3.4, 'es'), '3,4');
  assert.equal(m.formatNumber(null), '—');
  assert.deepEqual(m.ago('2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:05:00Z')), ['minutes', 5]);
  assert.equal(m.translate({'k_one': '{{count}} uno', 'k_other': '{{count}} otros'}, 'k', {count: 2}), '2 otros');
});

test('host answers map to errors and views', async () => {
  const m = await load();
  assert.deepEqual(m.runResult(null), {error: 'workflow_not_started'});
  assert.deepEqual(m.runResult({status: 'denied'}), {error: 'denied'});
  assert.deepEqual(m.runResult({status: 'succeeded', output: {a: 1}}), {output: {a: 1}});
  assert.equal(m.apiResult({status: 200, json: {}}).ok, true);
  assert.equal(m.apiResult(null).ok, false);
  assert.equal(m.connectionKind({connection: {connected: false}}), 'connect');
  assert.equal(m.connectionKind({connection: {connected: true}, error: 'access_denied'}), 'revoked');
  assert.equal(m.connectionKind({connection: {connected: true}, teams: []}), 'connected');
  assert.equal(m.connectionKind({error: 'x'}), 'error');
  assert.equal(m.workflowParams({A: 1, B: null}), '{"A":"1","B":""}');
  assert.equal(m.planTotal({created: 1, changed: 2, deleted: 0}), 3);
});
