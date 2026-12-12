const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const proxy = require('../extensions/biz/mcp-proxy.cjs');

test('only the standalone proxy extends short address-family connection attempts', () => {
  const entry = require.resolve('../extensions/biz/mcp-proxy.cjs');
  for (const [standalone, initial, expected] of [[true, 500, 3000], [true, 5000, 5000], [false, 500, 500]]) {
    const preload = `import net from 'node:net';
      net.setDefaultAutoSelectFamilyAttemptTimeout(${initial});
      process.on('exit', () => console.error(net.getDefaultAutoSelectFamilyAttemptTimeout()));`;
    const result = require('node:child_process').spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(preload),
      ...(standalone ? [entry] : ['-e', 'require(process.argv[1])', entry]),
    ], {input:'', encoding:'utf8', timeout:5000});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim(), String(expected));
  }
});

const TOOLS = [{name: 'contexto'}, {name: 'tomar_solicitud'}, {name: 'aprobar_palanca'}, {name: 'aceptar_entrega'}, {name: 'crear_solicitud'}];
function relay() {
  const calls = [];
  const fn = async (method, params) => {
    calls.push({method, params});
    if (method === 'tools/list') return {tools: TOOLS};
    if (method === 'tools/call') return {content: [{type: 'text', text: '{"ok":true}'}], isError: false};
    throw Error('unexpected');
  };
  return Object.assign(fn, {calls});
}

test('the allow-list holds reads and the work cycle, never person-side decisions', () => {
  for (const name of ['solicitudes_disponibles', 'tomar_solicitud', 'soltar_solicitud', 'registrar_avance', 'subir_evidencia', 'cerrar_solicitud', 'crear_nota', 'reemplazar_nota', 'buscar_contexto', 'ver_nota', 'crear_solicitud', 'guardar_plan_objetivo', 'ver_solicitud', 'contexto']) assert.ok(proxy.ALLOWED.has(name), name);
  // Department discovery and check-in completion are not for bots: Biz assigns the first, a person does the second.
  for (const name of ['departamentos_framework', 'completar_checkin', 'crear_checkin']) assert.ok(!proxy.ALLOWED.has(name), name);
  for (const name of ['aprobar_palanca', 'aceptar_entrega', 'autorizar_ejecucion', 'responder_decision', 'pedir_cambios', 'cancelar_solicitud', 'ejecutar_accion', 'eliminar_kpi', 'archivar_nota']) assert.ok(!proxy.ALLOWED.has(name), name);
});

test('answers initialize locally and lists only allowed tools', async () => {
  const r = relay();
  const init = await proxy.handle({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}, r);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, {tools: {}});
  assert.equal(r.calls.length, 0);
  const cloud = await proxy.handle({jsonrpc: '2.0', id: 31, method: 'tools/call', params: {name: 'crear_solicitud', arguments: {ejecutor: 'fyso_cloud'}}}, r);
  assert.equal(cloud.error.code, -32602);
  assert.equal(r.calls.length, 0);
  assert.equal(await proxy.handle({jsonrpc: '2.0', method: 'notifications/initialized'}, r), null);
  const list = await proxy.handle({jsonrpc: '2.0', id: 2, method: 'tools/list'}, r);
  assert.deepEqual(list.result.tools.map(t => t.name), ['contexto', 'tomar_solicitud', 'crear_solicitud']);
});

test('refuses hidden tools without contacting Biz and relays allowed calls unchanged', async () => {
  const r = relay();
  const denied = await proxy.handle({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'aprobar_palanca', arguments: {}}}, r);
  assert.equal(denied.error.code, -32602);
  assert.match(denied.error.message, /aprobar_palanca/);
  assert.equal(r.calls.length, 0);
  const ok = await proxy.handle({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'tomar_solicitud', arguments: {solicitud_id: 's1'}}}, r);
  assert.deepEqual(ok, {jsonrpc: '2.0', id: 4, result: {content: [{type: 'text', text: '{"ok":true}'}], isError: false}});
  assert.deepEqual(r.calls, [{method: 'tools/call', params: {name: 'tomar_solicitud', arguments: {solicitud_id: 's1'}}}]);
  const unknown = await proxy.handle({jsonrpc: '2.0', id: 5, method: 'resources/list'}, r);
  assert.equal(unknown.error.code, -32601);
});

test('relays a Biz JSON-RPC error and maps local failures to a code, never a token', async () => {
  const rpc = await proxy.handle({jsonrpc: '2.0', id: 6, method: 'tools/list'}, async () => { throw Object.assign(Error('remote_error'), {rpc: {code: -32000, message: 'busy'}}); });
  assert.deepEqual(rpc.error, {code: -32000, message: 'busy'});
  const local = await proxy.handle({jsonrpc: '2.0', id: 7, method: 'tools/list'}, async () => { throw Error('not_connected'); });
  assert.equal(local.error.message, 'Fyso Biz: not_connected');
});

test('upstream follows the current credential and retries once after a rejected token', async () => {
  let token = 'A', opened = [];
  const connect = (origin, c) => {
    opened.push(c.token);
    return {initialize: async () => {}, request: async () => {
      if (c.token === 'A' && token === 'B') throw Error('access_denied');
      return {token: c.token};
    }};
  };
  const relay = proxy.upstream({env: {FYSO_BIZ_URL: 'https://example.invalid'}, credential: async () => ({token, oauth: true}), connect});
  assert.deepEqual(await relay('tools/list', {}), {token: 'A'});
  assert.deepEqual(await relay('tools/list', {}), {token: 'A'});
  assert.deepEqual(opened, ['A']);
  // A refreshed credential opens a new session.
  token = 'B';
  assert.deepEqual(await relay('tools/list', {}), {token: 'B'});
  assert.deepEqual(opened, ['A', 'B']);
  // Rejected even after reconnecting: the error surfaces once, no loop.
  const failing = proxy.upstream({env: {}, credential: async () => ({token: 'C'}), connect: () => ({initialize: async () => {}, request: async () => { throw Error('access_denied'); }})});
  await assert.rejects(failing('tools/list', {}), {message: 'access_denied'});
});

test('serves newline-delimited JSON-RPC over stdio', async () => {
  const input = new PassThrough(), output = new PassThrough();
  proxy.serve({input, output, relay: relay()});
  const lines = [];
  output.setEncoding('utf8');
  const done = new Promise(resolve => output.on('data', chunk => { lines.push(...chunk.trim().split('\n')); if (lines.length >= 3) resolve(); }));
  input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\nnot json\n');
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"aceptar_entrega"}}\n');
  await done;
  const messages = lines.map(line => JSON.parse(line));
  assert.ok(messages.some(m => m.id === 1 && m.result));
  assert.ok(messages.some(m => m.id === null && m.error.code === -32700));
  assert.ok(messages.some(m => m.id === 2 && m.error.code === -32602));
});

test('a bot may correct its own note but never archive one, and the refusal never reaches Biz', async () => {
  const r = relay();
  const replace = await proxy.handle({jsonrpc: '2.0', id: 40, method: 'tools/call', params: {name: 'reemplazar_nota', arguments: {reemplaza_a: 'n1', tipo: 'contexto', titulo: 'T', cuerpo: 'C'}}}, r);
  assert.ok(replace.result);
  assert.deepEqual(r.calls.map(c => c.params.name), ['reemplazar_nota']);
  const archive = await proxy.handle({jsonrpc: '2.0', id: 41, method: 'tools/call', params: {name: 'archivar_nota', arguments: {nota_id: 'n1'}}}, r);
  assert.equal(archive.error.code, -32602);
  assert.match(archive.error.message, /archivar_nota/);
  assert.equal(r.calls.length, 1);
  const list = await proxy.handle({jsonrpc: '2.0', id: 42, method: 'tools/list'}, Object.assign(async () => ({tools: [{name: 'reemplazar_nota'}, {name: 'archivar_nota'}]}), {}));
  assert.deepEqual(list.result.tools.map(t => t.name), ['reemplazar_nota']);
});
