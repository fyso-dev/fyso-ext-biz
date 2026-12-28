const {test} = require('node:test');
const assert = require('node:assert/strict');
const {PassThrough} = require('node:stream');
const proxy = require('../extensions/biz/mcp-proxy.cjs');

test('the standalone proxy extends only short address-family connection attempts', () => {
  for (const [initial, expected] of [[500, [3000]], [3000, []], [5000, []]]) {
    const calls = [];
    proxy.configureNetwork({
      getDefaultAutoSelectFamilyAttemptTimeout: () => initial,
      setDefaultAutoSelectFamilyAttemptTimeout: value => calls.push(value),
    });
    assert.deepEqual(calls, expected);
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
  for (const name of ['solicitudes_disponibles', 'tomar_solicitud', 'soltar_solicitud', 'registrar_avance', 'subir_evidencia', 'cerrar_solicitud', 'crear_nota', 'reemplazar_nota', 'buscar_contexto', 'ver_nota', 'listar_propuestas_contexto', 'crear_solicitud', 'guardar_plan_objetivo', 'ver_solicitud', 'contexto']) assert.ok(proxy.ALLOWED.has(name), name);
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

test('a bot reads its own person\'s proposals and never the ones waiting for that person\'s decision, however it asks', async () => {
  const call = (r, args) => proxy.handle({jsonrpc: '2.0', id: 50, method: 'tools/call', params: {name: 'listar_propuestas_contexto', ...(args !== undefined && {arguments: args})}}, r);
  const r = relay();
  for (const args of [{de: 'por_decidir'}, {de: 'por_decidir', departamento_id: 'd1', estado: 'pendiente'}, {de: ' por_decidir '}, {de: 'POR_DECIDIR'}, {de: ['por_decidir']}, {de: {valor: 'por_decidir'}},
    {de: null}, {de: ''}, {de: 1}, {de: ['mias']}, '{"de":"por_decidir"}', [{de: 'por_decidir'}], ['por_decidir'], null, 7]) {
    const refused = await call(r, args);
    assert.equal(refused.error?.code, -32602, JSON.stringify(args));
    assert.equal(refused.error.data.code, 'own_proposals_only');
    assert.match(refused.error.message, /^Fyso Biz: own_proposals_only\. .*"mias"/);
  }
  assert.equal(r.calls.length, 0);
  for (const args of [undefined, {}, {de: 'mias'}, {de: 'mias', estado: 'rechazada', pagina: 2}]) assert.ok((await call(r, args)).result, JSON.stringify(args));
  assert.deepEqual(r.calls.map(c => c.params.arguments), [{}, {}, {de: 'mias'}, {de: 'mias', estado: 'rechazada', pagina: 2}]);
});

const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
test('the bot is pinned from the core\'s turn origin; an older framework or a bad answer is no bot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-root-'));
  assert.equal(proxy.pinnedOrigin({env: {}, pid: 1, root}), null);
  fs.mkdirSync(path.join(root, 'framework/scripts'), {recursive: true});
  const write = body => { fs.writeFileSync(path.join(root, 'framework/scripts/turn-origin.cjs'), body); delete require.cache[path.join(root, 'framework/scripts/turn-origin.cjs')]; };
  write('module.exports = {origin: ({pid}) => ({bot: "bot-" + pid, task: "t1", extra: "x"})};');
  assert.deepEqual(proxy.pinnedOrigin({env: {}, pid: 7, root}), {bot: 'bot-7', task: 't1'});
  // A bot with a task that cannot be named is still a bot.
  write('module.exports = {origin: () => ({bot: "b1", task: "../x"})};');
  assert.deepEqual(proxy.pinnedOrigin({env: {}, pid: 7, root}), {bot: 'b1'});
  write('module.exports = {origin: () => ({bot: "../../x", task: "t1"})};');
  assert.equal(proxy.pinnedOrigin({env: {}, pid: 7, root}), null);
  write('module.exports = {origin: () => { throw Error("boom"); }};');
  assert.equal(proxy.pinnedOrigin({env: {}, pid: 7, root}), null);
  write('module.exports = {origin: () => null};');
  assert.equal(proxy.pinnedOrigin({env: {}, pid: 7, root}), null);
});

test('preparing something for a teammate is offered only while the gateway knows of the collaboration, and never reaches Biz', async () => {
  const {store, folder} = require('../extensions/biz/collaboration-store.cjs');
  const env = {FYSO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'biz-offer-')), FYSO_BIZ_URL: 'https://example.invalid', CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: '5000'};
  const sizes = [], calls = [], name = 'preparar_para_companero';
  const connect = () => ({initialize: async () => {}, call: async (_name, args) => { sizes.push(args.maximo_caracteres); return {texto: 'x'.repeat(args.maximo_caracteres), generadoEn: '2026-01-01T00:00:00Z'}; },
    request: async (method, params) => { calls.push(params?.name ?? method); return {tools: TOOLS, ...(params?.cursor ? {} : {nextCursor: 'p2'})}; }});
  const r = proxy.upstream({env, credential: async () => ({token: 'A', oauth: true}), connect, origin: {bot: 'b1', task: 't1'}});
  const ask = (method, params) => proxy.handle({jsonrpc: '2.0', id: 1, method, params}, r);
  const names = async params => (await ask('tools/list', params)).result.tools.map(tool => tool.name);
  const args = {tipo: 'consulta', para: 'Ana', titulo: 'T', texto: 'q', resumen: 'r'};

  assert.doesNotMatch((await ask('initialize')).result.instructions, /preparar_para_companero/);
  assert.ok(!(await names()).includes(name));
  assert.equal((await ask('tools/call', {name, arguments: args})).error.code, -32602);

  store(env).setAvailable('ana');
  const {instructions} = (await ask('initialize')).result;
  assert.match(instructions, /^Colleagues are people, not bots.*preparar_para_companero/);
  // The hint takes room from the context, never from its end.
  assert.ok(sizes[1] < sizes[0]); assert.ok(instructions.length <= 5000);
  assert.deepEqual((await names()).slice(-2), [name, 'leer_colaboracion']);
  assert.ok(!(await names({cursor: 'p2'})).includes(name));
  const saved = (await ask('tools/call', {name, arguments: args})).result;
  assert.match(saved.content[0].text, /Draft saved, not sent/);
  const [draft] = store(env).drafts();
  assert.deepEqual([draft.para, draft.origen], ['Ana', {bot: 'b1', task: 't1'}]);
  for (const bad of [undefined, {}, {...args, tipo: 'otro'}, {...args, resumen: undefined}, {...args, texto: ' '}, {...args, titulo: 'x'.repeat(121)}, {...args, para: 7}]) {
    const refused = (await ask('tools/call', {name, arguments: bad})).result;
    assert.equal(refused.isError, true); assert.match(refused.content[0].text, /^invalid_input: /);
  }
  fs.rmSync(path.join(folder(env), 'borradores'), {recursive: true}); fs.writeFileSync(path.join(folder(env), 'borradores'), '');
  assert.match((await ask('tools/call', {name, arguments: args})).result.content[0].text, /^draft_not_saved: /);
  assert.ok(!calls.includes(name));
  store(env).setAvailable(null);
  assert.ok(!(await names()).includes(name));
});
