const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const {api, mailboxRequest} = require('../extensions/biz/api.cjs');
const {listenPrivate} = require('../extensions/biz/gateway.cjs');

const text = data => ({content:[{type:'text', text:JSON.stringify(data)}]});
// A Biz MCP double that counts round trips and can expire its session once.
function biz({expireOnce = false} = {}) {
  const counts = {initialize:0, 'tools/list':0, 'tools/call':0};
  let expired = !expireOnce;
  const transport = async (url, options) => {
    const request = JSON.parse(options.body), {method, params} = request;
    if (method === 'notifications/initialized') return new Response(null, {status:202});
    counts[method]++;
    if (method === 'tools/call' && !expired) { expired = true; return new Response('gone', {status:404}); }
    let result;
    if (method === 'initialize') result = {protocolVersion:'2025-03-26'};
    if (method === 'tools/list') result = {tools:[{name:'contexto'}, {name:'listar_equipos'}, {name:'vision_objetivo', annotations:{readOnlyHint:true}}]};
    if (method === 'tools/call' && params.name === 'contexto') result = text(params.arguments.departamento_id
      ? {organizacion:'Acme', departamento:{id:'d1', nombre:'Ventas'}, kpis:[], objetivos:[]}
      : {organizacion:'Acme', departamentos_disponibles:[{id:'d1', nombre:'Ventas'}]});
    if (method === 'tools/call' && params.name === 'listar_equipos') result = text({equipos:[{id:'t1', nombre:'Ventas', version:2}]});
    if (method === 'tools/call' && params.name === 'vision_objetivo') result = text({objetivo:{id:'o1', nombre:'Crecer'}, palancas:[], decisionesAbiertas:[]});
    return new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result}), {headers:{'content-type':'application/json'}});
  };
  return {transport, counts};
}
function env(extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-api-'));
  return {FYSO_DATA:data, FYSO_BIZ_URL:'https://example.invalid', ...extra};
}
// Drive the handler like the gateway does, without a socket.
async function call(handler, method, url) {
  return new Promise(resolve => {
    const res = {status:0, headers:{}, writeHead(status, headers) { this.status = status; this.headers = headers || {}; return this; },
      end(body) { resolve({status:this.status, headers:this.headers, body:body ? JSON.parse(body) : null}); }};
    handler({method, url}, res);
  });
}

test('one read opens the only department and later reads reuse the MCP session', async () => {
  const {transport, counts} = biz();
  const handler = api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}), transport});
  const first = await call(handler, 'GET', '/context?department=');
  assert.equal(first.status, 200); assert.equal(first.body.department, 'd1'); assert.equal(first.body.organization, 'Acme');
  assert.equal(first.headers['Cache-Control'], 'no-store');
  await call(handler, 'GET', '/objective?id=o1');
  assert.deepEqual([counts.initialize, counts['tools/list']], [1, 1]);
  assert.ok(!JSON.stringify(first.body).includes('TEST_ONLY'));
});

test('teams carry the connection and are read without a separate status call', async () => {
  const {transport} = biz();
  const result = await call(api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}), transport}), 'GET', '/teams');
  assert.equal(result.body.connection.connected, true); assert.equal(result.body.connection.method, 'token');
  assert.deepEqual(result.body.teams.map(t => [t.id, t.version, t.localVersion]), [['t1', 2, null]]);
});

test('without a connection, teams answer at once and never contact Biz', async () => {
  const {transport, counts} = biz();
  const result = await call(api({env:env(), transport}), 'GET', '/teams');
  assert.deepEqual(result.body.connection.connected, false); assert.equal(result.body.teams, undefined);
  assert.equal(counts.initialize, 0);
});

test('an expired MCP session is opened again once', async () => {
  const {transport, counts} = biz({expireOnce:true});
  const result = await call(api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}), transport}), 'GET', '/context?department=d1');
  assert.equal(result.body.department, 'd1'); assert.equal(counts.initialize, 2);
});

test('only the declared routes exist and failures stay structured', async () => {
  const handler = api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}), transport:async () => { throw Error('SECRET socket detail'); }});
  assert.equal((await call(handler, 'GET', '/team-prepare')).status, 404);
  assert.equal((await call(handler, 'GET', '/logout')).status, 404);
  const failed = await call(handler, 'GET', '/context');
  assert.deepEqual(failed.body, {error:'connection_failed'});
});

test('logout removes the grant and answers the new state', async () => {
  const environment = env();
  const dir = path.join(environment.FYSO_DATA, 'ext/biz'); fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({origin:'https://example.invalid', accessToken:'x'}));
  const handler = api({env:environment, transport:biz().transport});
  assert.equal((await call(handler, 'GET', '/status')).body.connected, true);
  const result = await call(handler, 'POST', '/logout');
  assert.equal(result.body.connected, false); assert.ok(!fs.existsSync(path.join(dir, 'oauth.json')));
});

test('the private socket is owner-only and replaces a stale one', async () => {
  const socket = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bz-')), 's.sock');
  fs.writeFileSync(socket, 'stale');
  const server = await listenPrivate((req, res) => { res.writeHead(200, {'Content-Type':'application/json'}); res.end('{"ok":true}'); }, socket);
  try {
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    const status = await new Promise((resolve, reject) => http.get({socketPath:socket, path:'/health'}, r => { r.resume(); resolve(r.statusCode); }).on('error', reject));
    assert.equal(status, 204);
  } finally { server.close(); }
});

test('creating work uses the connected identity and never retries an ambiguous mutation', async () => {
  let creates=0, args;
  const base=biz().transport;
  const transport=async (url,options)=>{
    const request=JSON.parse(options.body);
    if (request.method==='tools/call' && request.params.name==='solicitudes_disponibles') return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:text({agente:'Project A',solicitudes:[]})}),{headers:{'content-type':'application/json'}});
    if (request.method==='tools/call' && request.params.name==='crear_solicitud') {creates++;args=request.params.arguments;throw Error('connection lost');}
    return base(url,options);
  };
  const handler=api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}),transport});
  const {Readable}=require('node:stream');
  const req=Readable.from([JSON.stringify({department:'d1',kr:'kr1',title:'Title',instructions:'Instructions'})]); req.method='POST';req.url='/work';
  const result=await new Promise(resolve=>handler(req,{writeHead(){},end(body){resolve(JSON.parse(body));}}));
  assert.deepEqual(result,{error:'uncertain'}); assert.equal(creates,1);
  assert.deepEqual(args,{ejecutor:'agente',agente_destino:'Project A',titulo:'Title',instrucciones:'Instructions',key_result_id:'kr1'});
});

test('a Biz refusal of a lever request is a definite answer, never uncertain and never retried', async () => {
  for (const [message, expected] of [['palanca_disparo_unico: la palanca p1 es de disparo único', {error:'refused', code:'palanca_disparo_unico'}], ['something_unlisted: nope', {error:'tool_denied'}]]) {
    let creates=0, args;
    const base=biz().transport;
    const transport=async (url,options)=>{
      const request=JSON.parse(options.body);
      if (request.method==='tools/call' && request.params.name==='solicitudes_disponibles') return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:text({agente:'Project A',solicitudes:[]})}),{headers:{'content-type':'application/json'}});
      if (request.method==='tools/call' && request.params.name==='crear_solicitud') {creates++;args=request.params.arguments;return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{isError:true,content:[{type:'text',text:message}]}}),{headers:{'content-type':'application/json'}});}
      return base(url,options);
    };
    const handler=api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}),transport});
    const {Readable}=require('node:stream');
    const req=Readable.from([JSON.stringify({department:'d1',lever:'p1',title:'Title',instructions:'Instructions'})]); req.method='POST';req.url='/work';
    const result=await new Promise(resolve=>handler(req,{writeHead(){},end(body){resolve(JSON.parse(body));}}));
    assert.deepEqual(result,expected); assert.equal(creates,1); assert.equal(args.palanca_id,'p1');
  }
});

test('mailbox requests carry the agent name from OpenMausBot and the project name', () => {
  const env = {FYSO_PROJECT_NAME:'Skalo', FYSO_PROJECT:'skalo'}, info = {thread:'t1', name:'MausBot'};
  assert.deepEqual(mailboxRequest('activate', 'b1', info, env), {bot:'b1', thread:'t1', name:'MausBot', project:'Skalo'});
  assert.deepEqual(mailboxRequest('reset', 'b1', info, env), {bot:'b1', name:'MausBot', project:'Skalo'});
  assert.deepEqual(mailboxRequest('deactivate', 'b1', null, env), {bot:'b1'});
  assert.equal(mailboxRequest('reset', 'b1', {name:'MausBot', project:'skalo'}, {FYSO_PROJECT:'skalo'}).project, 'skalo');
  // A bot that is not in this project, or has no active thread to deliver to, is refused.
  assert.equal(mailboxRequest('activate', 'b1', null, env), null);
  assert.equal(mailboxRequest('activate', 'b1', {name:'MausBot'}, env), null);
  assert.equal(mailboxRequest('reset', 'b1', null, env), null);
});

// GET /access: the environment's own connection, asked live each time (the desktop app reads it).
function accessBiz(answer) {
  const seen = [];
  const transport = async (url, options) => {
    const request = JSON.parse(options.body), {method, params} = request;
    if (method === 'notifications/initialized') return new Response(null, {status:202});
    seen.push(method === 'tools/call' ? [params.name, params.arguments] : method);
    const reply = answer(method, params);
    if (reply instanceof Response) return reply;
    return new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, ...reply}), {headers:{'content-type':'application/json'}});
  };
  return {transport, seen};
}
const organization = {FYSO_BIZ_ACCESS_ORGANIZATION:'acme'};
const initialized = {result:{protocolVersion:'2025-03-26'}};
const noDepartments = {error:{code:-32000, message:'acceso_denegado: la credencial no tiene departamentos vigentes.'}};

test('access by department: connected while Biz serves the agent, no_access once it refuses a person without departments', async () => {
  let answer = initialized;
  const {transport, seen} = accessBiz(() => answer);
  const handler = api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', ...organization}), transport});
  const first = await call(handler, 'GET', '/access');
  assert.deepEqual([first.body.access, Number.isNaN(Date.parse(first.body.checkedAt))], ['connected', false]);
  answer = noDepartments;
  assert.deepEqual((await call(handler, 'GET', '/access')).body.access, 'no_access');
  assert.equal(seen.filter(s => s === 'initialize').length, 2, 'asked again, not from a cached session');
  assert.ok(!JSON.stringify(first.body).includes('TEST_ONLY'));
});

test('access with the legacy project binding: connected while Biz lists the project, no_access once it does not', async () => {
  let projects = [{proyecto_id:'p1', nombre:'Demo'}];
  const {transport, seen} = accessBiz(method => method === 'initialize' ? initialized : {result:text({organizacion:'acme', proyectos:projects})});
  const handler = api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', ...organization, FYSO_BIZ_ACCESS_PROJECT:'p1'}), transport});
  assert.equal((await call(handler, 'GET', '/access')).body.access, 'connected');
  assert.deepEqual(seen.at(-1), ['proyectos_framework', {proyecto_id:'p1'}]);
  projects = [];
  assert.equal((await call(handler, 'GET', '/access')).body.access, 'no_access');
});

test('access: a refused credential is revoked, with Biz\'s reason when it asks to authorize again', async () => {
  const refused = accessBiz(() => new Response('{"error":"invalid_token"}', {status:401}));
  assert.deepEqual((await call(api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', ...organization}), transport:refused.transport}), 'GET', '/access')).body.access, 'revoked');
  const expired = accessBiz(() => new Response('{"error":"reauthorize_required"}', {status:401}));
  const body = (await call(api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', ...organization}), transport:expired.transport}), 'GET', '/access')).body;
  assert.deepEqual([body.access, body.reason], ['revoked', 'reauthorize_required']);
});

test('access: outages, timeouts and anything unrecognised are unreachable, never lost access', async () => {
  const cases = [
    async () => { throw Error('ECONNREFUSED'); },
    async () => new Response('down', {status:503}),
    accessBiz(() => ({error:{code:-32601, message:'Method not found'}})).transport,
    accessBiz(method => method === 'initialize' ? initialized : {result:{isError:true, content:[{type:'text', text:'boom'}]}}).transport,
  ];
  for (const transport of cases) {
    const result = await call(api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', ...organization, FYSO_BIZ_ACCESS_PROJECT:'p1'}), transport}), 'GET', '/access');
    assert.equal(result.body.access, 'unreachable'); assert.equal(typeof result.body.error, 'string');
  }
  const {access} = require('../extensions/biz/biz.cjs');
  const hung = await access(env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', ...organization}), {deadline:20, open:async () => ({initialize:() => new Promise(() => {})})});
  assert.deepEqual([hung.access, hung.error], ['unreachable', 'connection_failed']);
});

test('access without an agent connection reads the managed-access grant\'s report, uncached', async () => {
  const e = env(organization);
  fs.mkdirSync(path.join(e.FYSO_DATA, 'ext/biz'), {recursive:true});
  fs.writeFileSync(path.join(e.FYSO_DATA, 'ext/biz/profile-oauth.json'), JSON.stringify({origin:'https://example.invalid', clientId:'c1',
    accessToken:'TEST_ONLY', refreshToken:'TEST_REFRESH', expiresAt:Date.now() + 3_600_000}));
  let report = {status:200, body:{capabilities:['app:panel'], admin:true, departments:[]}};
  const asked = [];
  const transport = async url => {
    asked.push(new URL(url).pathname);
    return new Response(JSON.stringify(report.body), {status:report.status, headers:{'content-type':'application/json'}});
  };
  const handler = api({env:e, transport});
  const verdict = async () => (await call(handler, 'GET', '/access')).body;
  assert.equal((await verdict()).access, 'connected');
  report = {status:200, body:{capabilities:[], admin:false, departments:[], frozen:true}};
  assert.equal((await verdict()).access, 'no_access');
  report = {status:200, body:{capabilities:[], reauthorize_required:true}};
  assert.deepEqual([(await verdict()).access, (await verdict()).reason], ['revoked', 'reauthorize_required']);
  report = {status:503, body:{error:'policy_unavailable'}};
  assert.equal((await verdict()).access, 'unreachable');
  assert.ok(asked.every(p => p === '/oauth/framework-access'));
  assert.equal(asked.length, 5, 'every call asks Biz');
});

test('access: without a connection Biz is not contacted', async () => {
  const none = accessBiz(() => { throw Error('never called'); });
  assert.equal((await call(api({env:env(organization), transport:none.transport}), 'GET', '/access')).body.access, 'not_connected');
  assert.equal(none.seen.length, 0);
});
