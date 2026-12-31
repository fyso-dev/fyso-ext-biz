// One person's environment under Biz-managed access: every bot uses the environment's own connection, which already has that
// person's permissions, whichever bot calls.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const proxy = require('../extensions/biz/mcp-proxy.cjs');
const auth = require('../extensions/biz/auth.cjs');
const biz = require('../extensions/biz/biz.cjs');
const {doctor} = require('../extensions/biz/doctor.cjs');
const {Readable} = require('node:stream');
const {api} = require('../extensions/biz/api.cjs');
const {scopeOf} = require('../extensions/biz/viewer.cjs');

const TEXT = 'Quality department. Reminders leave 38 hours before.', DAY = 24 * 3600_000;
const STATIC = /with this environment's own connection/;

/** An environment connected as `ana`, and a Biz whose behaviour `mode` sets. `calls` are the tool calls it got. */
function environment(extra = {}) {
  const env = {FYSO_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'biz-personal-')), FYSO_BIZ_URL: 'http://localhost:8787', FYSO_BIZ_ACCESS_ORGANIZATION: 'acme', ...extra};
  const connect = (accessToken, contextGrantId) => {
    fs.mkdirSync(path.join(env.FYSO_DATA, 'ext/biz'), {recursive: true});
    fs.writeFileSync(path.join(env.FYSO_DATA, 'ext/biz/oauth.json'), JSON.stringify({origin: env.FYSO_BIZ_URL, clientId: 'c', accessToken, refreshToken: 'r',
      expiresAt: Date.now() + DAY, connectedAt: '2026-01-01T00:00:00.000Z', contextGrantId}));
  };
  connect('token-ana', 'g1');
  const remote = {mode: 'up', calls: [], tools: ['identidad', 'listar_propuestas_contexto', 'crear_nota'], organization: 'acme'};
  const transport = async (_url, options) => {
    if (remote.mode === 'down') throw Error('offline');
    if (typeof remote.mode === 'number') return new Response('{}', {status: remote.mode});
    const message = JSON.parse(options.body), reply = result => Response.json({jsonrpc: '2.0', id: message.id, result});
    if (message.method === 'notifications/initialized') return new Response(null, {status: 202});
    if (message.method === 'initialize') return reply({protocolVersion: '2025-03-26'});
    if (message.method === 'tools/list') return reply({tools: remote.tools.map(name => ({name, inputSchema: {}}))});
    remote.calls.push({token: options.headers.Authorization, ...message.params});
    const content = value => reply({content: [], structuredContent: value});
    if (message.params.name === 'identidad') {
      if (remote.mode === 'reauthorize') return Response.json({error: 'reauthorize_required'}, {status: 401});
      return content({sub: remote.sub === undefined ? 'ana' : remote.sub, organizacion: remote.organization});
    }
    if (message.params.name === 'crear_nota') return reply({content: [{type: 'text', text: JSON.stringify({id: 'n1', tipo: 'aprendizaje'})}]});
    if (message.params.name === 'ver_resumen_contexto') {
      await remote.before?.();
      if (remote.mode === 'no-tool') return Response.json({jsonrpc: '2.0', id: message.id, error: {code: -32602, message: 'Tool not found'}});
      return remote.mode === 'denied' ? reply({isError: true, content: [{type: 'text', text: 'acceso_denegado: no'}]}) : content({texto: remote.text ?? TEXT, generadoEn: '2026-01-02T03:04:05.000Z'});
    }
    return content({propuestas: [], pagina: 1, hayMas: false});
  };
  const relay = (options = {}) => proxy.upstream({env, connect: (origin, c) => biz.client(origin, c.token, transport, {oauth: c.oauth}), ...options});
  const ask = (method, params, options) => proxy.handle({jsonrpc: '2.0', id: 1, method, params}, relay(options));
  const start = async options => (await ask('initialize', {}, options)).result.instructions;
  return {env, remote, transport, connect, relay, ask, start, store: auth.store({env})};
}

/** Write one note per call, all in one conversation. */
const relayOf = (e, signed) => { const relay = e.relay({signed}); return () => proxy.handle({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'crear_nota', arguments: {}}}, relay); };

test('every bot starts with the person\'s context and reads with the environment\'s connection, on a system that cannot say which bot it is', async () => {
  const e = environment();
  assert.ok((await e.start()).includes(TEXT));
  await e.ask('tools/call', {name: 'buscar_contexto', arguments: {consulta: 'x'}});
  assert.deepEqual(e.remote.calls.map(call => [call.name, call.token]), [['ver_resumen_contexto', 'Bearer token-ana'], ['buscar_contexto', 'Bearer token-ana']]);
});

test('a note is signed with its bot where the system can tell, and is written all the same where it cannot', async () => {
  const e = environment(), note = {name: 'crear_nota', arguments: {titulo: 'x'}};
  await e.ask('tools/call', note);
  await e.ask('tools/call', note, {signed: () => ({id: 'b1', nombre: 'Mia'})});
  assert.deepEqual(e.remote.calls.map(call => call._meta), [undefined, {'fyso.biz/bot': {id: 'b1', nombre: 'Mia'}}]);
});

test('a bot lookup that fails once leaves only that note unsigned', async () => {
  const e = environment(), found = [null, {id: 'b1', nombre: 'Mia'}], call = relayOf(e, () => found.shift());
  await call(); await call(); await call();
  assert.deepEqual(e.remote.calls.map(sent => sent._meta?.['fyso.biz/bot']?.id), [undefined, 'b1', 'b1']);
});

test('while Biz does not answer the last copy serves with its date, for a day', async () => {
  const e = environment();
  await e.start();
  e.remote.mode = 'down';
  assert.match(await e.start(), /did not answer; this copy is from 2026-01-02T03:04:05\.000Z[^]*38 hours/);
  const later = () => auth.store({env: e.env, now: () => Date.now() + DAY + 1000});
  assert.match(await e.start({grants: later, credential: async () => ({token: 'token-ana', oauth: true})}), STATIC);
});

test('a refusal, a logout and a new connection each leave no copy behind', async () => {
  for (const change of [
    async e => { e.remote.mode = 'denied'; assert.match(await e.start(), STATIC); },
    async e => { e.remote.mode = 403; assert.match(await e.start(), STATIC); },
    async e => { e.remote.text = ''; assert.match(await e.start(), STATIC); },
    async e => { e.remote.mode = 'no-tool'; assert.match(await e.start(), STATIC); },
    async e => { e.store.logout(); e.connect('token-ana', 'g1'); },
    async e => { e.connect('token-ben', 'g2'); },
  ]) {
    const e = environment();
    await e.start();
    await change(e);
    e.remote.mode = 'down';
    assert.match(await e.start(), STATIC, change.toString());
  }
});

test('a grant Biz will not renew serves no copy, and a renewal that got no answer does', async () => {
  for (const [status, expected] of [[403, STATIC], [503, /did not answer/]]) {
    const e = environment();
    await e.start();
    const refused = Object.assign(Error('remote_unavailable'), {grantStatus: status});
    assert.match(await e.start({credential: async () => { throw refused; }}), expected, String(status));
  }
});

test('a connection replaced while Biz answers keeps nothing of the earlier one', async () => {
  const e = environment(), key = e.store.startKey();
  e.connect('token-ben', 'g2');
  assert.equal(e.store.keepStart(key, {text: TEXT, generatedAt: 'x'}), false);
  assert.equal(e.store.keptStart(DAY), null);
});

/** One request to the panel's routes as `person`. */
async function panel(e, method, url, person, t) {
  t.mock.method(globalThis, 'fetch', e.transport);
  const handler = api({env: e.env, transport: e.transport});
  let status, text = '';
  await handler({method, url, headers: {'remote-user': person, 'remote-groups': 'acme'}}, {writeHead(code) { status = code; return this; }, end(value = '') { text = value; }});
  return {status, body: JSON.parse(text)};
}

test('the panel shows the person\'s proposals only to them', async t => {
  const e = environment();
  assert.ok(Array.isArray((await panel(e, 'GET', '/context/proposals', 'ana', t)).body.proposals));
  for (const page of ['0', '-1', 'x', '1.5']) assert.deepEqual((await panel(e, 'GET', `/context/proposals?page=${page}`, 'ana', t)).body, {error: 'invalid_input'});
  assert.deepEqual((await panel(e, 'GET', '/context/proposals', '', t)).body, {error: 'person_unknown'});
  const before = e.remote.calls.length;
  assert.deepEqual((await panel(e, 'GET', '/context/proposals', 'ben', t)).body, {error: 'environment_of_another'});
  assert.deepEqual(e.remote.calls.slice(before).map(call => call.name), ['identidad']);
});

test('nobody acts as the connected person: not someone else signed in, nor through a connection to another organization', async t => {
  const e = environment();
  e.remote.organization = 'other';
  assert.deepEqual((await panel(e, 'GET', '/context/proposals', 'ana', t)).body, {error: 'environment_of_another'});
});

/** Share one wiki fact from the panel as `person`. */
async function share(e, person) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-personal-wiki-'));
  fs.mkdirSync(path.join(root, 'project/wiki'), {recursive: true});
  fs.writeFileSync(path.join(root, 'project/wiki/a.md'), '# A\n\nA fact.\n');
  const scope = {admin: false, departments: [{id: 'd1', name: 'Sales', role: {id: 'miembro'}}]};
  const handler = api({env: {...e.env, FYSO_ROOT: root}, transport: e.transport, viewer: async () => scopeOf(scope), scan: () => {}});
  const req = Object.assign(Readable.from([JSON.stringify({path: 'a.md', department: 'd1', type: 'aprendizaje', title: 'A', text: 'A fact.'})]),
    {method: 'POST', url: '/context/share', headers: {'remote-user': person, 'remote-groups': 'acme'}});
  return new Promise(resolve => handler(req, {writeHead() {}, end: body => resolve(JSON.parse(body))}));
}

test('sharing from the wiki writes only for the person the environment is connected as', async t => {
  const e = environment(), wrote = () => e.remote.calls.filter(call => call.name === 'crear_nota').length;
  t.mock.method(globalThis, 'fetch', e.transport);
  assert.equal((await share(e, 'ana')).id, 'n1');
  assert.deepEqual(await share(e, 'ben'), {error: 'environment_of_another'});
  assert.equal(wrote(), 1);
  // A credential that belongs to nobody is not the signed-in person's either.
  e.remote.sub = null;
  assert.deepEqual(await share(e, 'ana'), {error: 'environment_of_another'});
  e.remote.mode = 'reauthorize';
  assert.deepEqual(await share(e, 'ana'), {error: 'reauthorize_required'});
  assert.deepEqual((await panel(e, 'GET', '/context/proposals', 'ana', t)).body, {error: 'reauthorize_required'});
  e.remote.mode = 'up';
  assert.equal(wrote(), 1);
  // Panel publication has no Biz person behind a request: sharing works as it did before.
  e.env.FYSO_PUBLICATION_SERVICE = 'https://publish.example.com';
  assert.equal((await share(e, 'ana')).id, 'n1');
  delete e.env.FYSO_PUBLICATION_SERVICE;
  // A Biz without `identidad` cannot say whose connection it is: sharing works as it did before.
  e.remote.tools = ['crear_nota'];
  assert.equal((await share(e, 'ana')).id, 'n1');
});

test('the copy is not served to a bot that reads with a personal token, which may be another person\'s', async () => {
  const e = environment();
  await e.start();
  e.remote.mode = 'down';
  e.env.BOT_FYSO_BIZ_TOKEN = 'fyb_test';
  assert.match(await e.start(), STATIC);
});

test('Biz failing, rate limiting or slow serves the last copy, and an older Biz the fixed text', async () => {
  const e = environment();
  await e.start();
  for (const mode of [500, 503, 429]) { e.remote.mode = mode; assert.match(await e.start(), /did not answer[^]*38 hours/, String(mode)); }
  e.remote.mode = 'no-tool';
  assert.match(await e.start(), STATIC);
  e.remote.mode = 'up';
  await e.start();
  let release;
  e.remote.before = () => new Promise(resolve => { release = resolve; });
  assert.match(await e.start({deadline: 50}), /did not answer/);
  release();
});

test('a read that outlasts the deadline still leaves its copy for the next conversation', async () => {
  const e = environment();
  let release;
  e.remote.before = () => new Promise(resolve => { release = resolve; });
  assert.match(await e.start({deadline: 50}), STATIC);
  assert.equal(e.store.keptStart(DAY), null);
  release();
  for (let i = 0; i < 100 && !e.store.keptStart(DAY); i++) await new Promise(resolve => setTimeout(resolve, 10));
  e.remote.mode = 'down';
  assert.ok((await e.start()).includes(TEXT));
});

test('the text asked for and the whole answer fit the engine\'s limit, live or from a copy', async () => {
  for (const [variable, asked, limit] of [[undefined, 3900, 4096], ['not a number', 3900, 4096], ['1196', 1000, 1196], ['10000', 9500, 10000], ['50000', 9500, 50000]]) {
    const e = environment(variable && {CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: variable});
    // A Biz that ignores the size it was asked for.
    e.remote.text = 'x'.repeat(20_000);
    const live = await e.start();
    assert.equal(e.remote.calls[0].arguments.maximo_caracteres, asked);
    assert.equal(live.match(/x+$/)[0].length, asked);
    assert.ok(live.length <= limit, `${live.length} > ${limit}`);
    e.remote.mode = 'down';
    const kept = await e.start();
    assert.match(kept, /did not answer/);
    assert.ok(kept.length <= limit, `${kept.length} > ${limit}`);
  }
  const small = environment({CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: '1000'});
  assert.match(await small.start(), STATIC);
  assert.equal(small.remote.calls.length, 0);
});

test('doctor deletes the notes earlier versions copied and the copies too old to serve', async () => {
  const e = environment(), dir = path.join(e.env.FYSO_DATA, 'ext/biz/context');
  const check = () => doctor({env: e.env, say: () => {}, run: () => ({status: 0, stdout: '{"connected":false}'})});
  await e.start();
  const [grant] = fs.readdirSync(dir);
  fs.writeFileSync(path.join(dir, grant, 'all.json'), '{}');
  fs.mkdirSync(path.join(dir, 'earlier'));
  check();
  assert.deepEqual(fs.readdirSync(dir), [grant]);
  assert.deepEqual(fs.readdirSync(path.join(dir, grant)), ['start.json']);
  const past = new Date(Date.now() - 2 * DAY);
  fs.utimesSync(path.join(dir, grant, 'start.json'), past, past);
  check();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('the skill names no Biz tool the proxy hides', () => {
  const skill = fs.readFileSync(path.join(__dirname, '../extensions/biz/skills/fyso-biz/SKILL.md'), 'utf8');
  const named = [...skill.matchAll(/`([a-z_]+)`/g)].map(([, name]) => name);
  const tools = named.filter(name => /^(?:listar|ver|buscar|obtener|explicar|vision|crear|reemplazar|archivar|cerrar|registrar|tomar|soltar|subir|guardar|aprobar|aceptar)_/.test(name) || ['contexto', 'solicitudes_disponibles'].includes(name));
  assert.ok(tools.includes('buscar_contexto') && tools.includes('cerrar_solicitud'));
  assert.deepEqual(tools.filter(name => !proxy.ALLOWED.has(name)), []);
});
