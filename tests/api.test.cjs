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

// Biz answers for an objective o1 of d1 with the KR kr1 and the lever p1: what the anchor of a request is checked against.
function anchored(base) {
  return async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'tools/call') {
      const {name, arguments:args} = request.params;
      const answer = data => new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result:text(data)}), {headers:{'content-type':'application/json'}});
      if (name === 'contexto' && args.departamento_id) return answer({organizacion:'Acme', departamento:{id:'d1', nombre:'Ventas'}, kpis:[], objetivos:[{id:'o1', nombre:'Crecer'}]});
      if (name === 'listar_objetivos') return answer([{id:'o1', departamento_id:'d1', keyResults:[{id:'kr1'}]}]);
      if (name === 'vision_objetivo') return answer({objetivo:{id:'o1', nombre:'Crecer'}, palancas:[{id:'p1'}], decisionesAbiertas:[]});
    }
    return base(url, options);
  };
}

test('creating work uses the connected identity and never retries an ambiguous mutation', async () => {
  let creates=0, args;
  const base=anchored(biz().transport);
  const transport=async (url,options)=>{
    const request=JSON.parse(options.body);
    if (request.method==='tools/call' && request.params.name==='solicitudes_disponibles') return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:text({agente:'Project A',solicitudes:[]})}),{headers:{'content-type':'application/json'}});
    if (request.method==='tools/call' && request.params.name==='crear_solicitud') {creates++;args=request.params.arguments;throw Error('connection lost');}
    return base(url,options);
  };
  const handler=api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}),transport});
  const {Readable}=require('node:stream');
  const req=Readable.from([JSON.stringify({department:'d1',objective:'o1',kr:'kr1',title:'Title',instructions:'Instructions'})]); req.method='POST';req.url='/work';
  const result=await new Promise(resolve=>handler(req,{writeHead(){},end(body){resolve(JSON.parse(body));}}));
  assert.deepEqual(result,{error:'uncertain'}); assert.equal(creates,1);
  assert.deepEqual(args,{ejecutor:'agente',agente_destino:'Project A',titulo:'Title',instrucciones:'Instructions',key_result_id:'kr1'});
});

test('a Biz refusal of a lever request is a definite answer, never uncertain and never retried', async () => {
  for (const [message, expected] of [['palanca_disparo_unico: la palanca p1 es de disparo único', {error:'refused', code:'palanca_disparo_unico'}], ['something_unlisted: nope', {error:'tool_denied'}]]) {
    let creates=0, args;
    const base=anchored(biz().transport);
    const transport=async (url,options)=>{
      const request=JSON.parse(options.body);
      if (request.method==='tools/call' && request.params.name==='solicitudes_disponibles') return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:text({agente:'Project A',solicitudes:[]})}),{headers:{'content-type':'application/json'}});
      if (request.method==='tools/call' && request.params.name==='crear_solicitud') {creates++;args=request.params.arguments;return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{isError:true,content:[{type:'text',text:message}]}}),{headers:{'content-type':'application/json'}});}
      return base(url,options);
    };
    const handler=api({env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'}),transport});
    const {Readable}=require('node:stream');
    const req=Readable.from([JSON.stringify({department:'d1',objective:'o1',lever:'p1',title:'Title',instructions:'Instructions'})]); req.method='POST';req.url='/work';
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

// Requests of a department (E3) and creation with a destination and a viewer check (C4).
const {Readable} = require('node:stream');
function requestsBiz(calls = []) {
  const base = anchored(biz().transport);
  const raw = (id, department, extra = {}) => ({id, titulo:`Request ${id}`, estado:'pending', departamentoId:department, createdAt:'2026-12-01T10:00:00Z', oculta:false, ...extra});
  const tasks = {local:[
    raw('r1', 'd1', {estado:'handed_off', agenteNombre:'Agente Ventas', palancaId:'p1', supervisorUpdates:[{estado:'in_progress', ocurrioEn:'2026-12-02T10:00:00Z', mensaje:'working'}]}),
    raw('r2', 'd1', {estado:'handed_off', agenteNombre:'Agente Ventas', supervisorUpdates:[{estado:'in_progress', ocurrioEn:'2026-12-02T09:00:00Z', mensaje:'a'}, {estado:'awaiting_feedback', ocurrioEn:'2026-12-03T09:00:00Z', mensaje:'Include demos?'}]}),
    raw('r3', 'd2', {solicitadoPor:'diego@example.invalid'}), raw('r4', 'd1', {estado:'done', keyResultId:'kr1'}),
    raw('r5', 'd1', {oculta:true}), raw('r6', 'd1', {runnerTaskKind:'plan_objetivo'}), raw('r7', '')], cloud:[raw('r8', 'd1', {estado:'failed'})]};
  const view = {id:'r2', estado:'en_curso', estadoSupervisor:'awaiting_feedback', departamentoId:'d1', tomadaPor:'Agente Ventas', objetivo:{id:'o1', nombre:'Crecer'}, solicitadaPor:'ana@example.invalid',
    creadaEn:'2026-12-01T10:00:00Z', plan:{pasos:[{id:'s1', titulo:'Draft', estado:'completed'}]},
    actividad:[{ocurrioEn:'2026-12-03T09:00:00Z', estado:'awaiting_feedback', mensaje:'Include demos?'}, {ocurrioEn:'2026-12-02T09:00:00Z', estado:'in_progress', mensaje:'Taken'}],
    evidencia:['lista.csv', 'https://biz.example.invalid/evidence/solicitudes/abc/informe.pdf', 'javascript:alert(1)']};
  const transport = async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'tools/call') {
      const {name, arguments:args} = request.params; calls.push([name, args]);
      const answer = result => new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result}), {headers:{'content-type':'application/json'}});
      if (name === 'listar_solicitudes') return answer(text(tasks));
      if (name === 'ver_solicitud') return answer(args.solicitud_id === 'r2' ? text(view) : args.solicitud_id === 'r3' ? text({...view, id:'r3', departamentoId:'d2'}) : {isError:true, content:[{type:'text', text:'not_found: nope'}]});
      if (name === 'solicitudes_disponibles') return answer(text({agente:'Project A', solicitudes:[]}));
      if (name === 'crear_solicitud') return answer(text({id:'new1'}));
    }
    return base(url, options);
  };
  return {transport, calls};
}
const withEnv = () => env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', FYSO_BIZ_URL:'https://biz.example.invalid'});
const level = (id, objetivos) => ({id, name:id, role:{id:objetivos >= 2 ? 'miembro' : 'lectura', name:'Role', levels:{objetivos}}, teams:[]});
// The viewer of the department branch (viewer.cjs): the scope of an access report, as the gateway resolves it from `Remote-User`.
const scoped = report => async () => require('../extensions/biz/viewer.cjs').scopeOf(report);
const post = (handler, url, body) => new Promise(resolve => {
  const req = Readable.from([JSON.stringify(body)]); req.method = 'POST'; req.url = url;
  handler(req, {writeHead() {}, end(text) { resolve(JSON.parse(text)); }});
});

test('requests of a department show state, agent and who they wait for, newest first', async () => {
  const {transport} = requestsBiz();
  const handler = api({env:withEnv(), transport});
  const one = await call(handler, 'GET', '/requests?department=d1');
  const byId = Object.fromEntries(one.body.requests.map(r => [r.id, r]));
  assert.deepEqual(Object.keys(byId).sort(), ['r1', 'r2', 'r4', 'r8']);
  assert.deepEqual([byId.r1.state, byId.r2.state, byId.r4.state, byId.r8.state], ['in_progress', 'question', 'done', 'failed']);
  assert.equal(byId.r1.agent, 'Agente Ventas'); assert.equal(byId.r1.leverId, 'p1'); assert.equal(byId.r4.krId, 'kr1');
  assert.equal(one.body.requests[0].id, 'r2');
  const all = await call(handler, 'GET', '/requests');
  assert.deepEqual(all.body.requests.map(r => r.id).sort(), ['r1', 'r2', 'r3', 'r4', 'r8']);
  const other = all.body.requests.find(r => r.id === 'r3');
  assert.equal(other.state, 'pending'); assert.equal(other.agent, ''); assert.equal(other.requestedBy, 'diego@example.invalid');
});

test('a request shows its progress oldest first, evidence and the link to answer in Biz', async () => {
  const {transport} = requestsBiz();
  const handler = api({env:withEnv(), transport});
  const {body} = await call(handler, 'GET', '/request?id=r2');
  assert.equal(body.state, 'question'); assert.equal(body.waiting, true); assert.equal(body.agent, 'Agente Ventas'); assert.equal(body.objective, 'Crecer');
  assert.deepEqual(body.steps.map(s => s.text), ['Taken', 'Include demos?']);
  assert.deepEqual(body.plan, [{title:'Draft', status:'completed'}]);
  assert.deepEqual(body.evidence, [{name:'lista.csv'}, {name:'informe.pdf', url:'https://biz.example.invalid/evidence/solicitudes/abc/informe.pdf'}, {name:'javascript:alert(1)'}]);
  assert.equal(body.link, 'https://biz.example.invalid/trabajo?solicitud=r2');
  assert.equal((await call(handler, 'GET', '/request?id=../x')).body.error, 'invalid_request');
  assert.equal((await call(handler, 'GET', '/request?id=missing')).body.error, 'tool_denied');
});

test('a viewer reads requests only of the departments where their role reads, and a request of another is absent', async () => {
  const {transport} = requestsBiz();
  const viewer = scoped({admin:false, departments:[level('d1', 1)]});
  const handler = api({env:withEnv(), transport, viewer});
  assert.deepEqual((await call(handler, 'GET', '/requests')).body.requests.map(r => r.department).filter((d, i, a) => a.indexOf(d) === i), ['d1']);
  assert.deepEqual((await call(handler, 'GET', '/requests?department=d2')).body.requests, []);
  assert.equal((await call(handler, 'GET', '/request?id=r3')).body.error, 'tool_denied');
  assert.equal((await call(handler, 'GET', '/request?id=r2')).body.state, 'question');
  const admin = api({env:withEnv(), transport, viewer:scoped({admin:true, departments:[]})});
  assert.ok((await call(admin, 'GET', '/requests')).body.requests.some(r => r.department === 'd2'));
});

test('creating work without a destination leaves the agent to Biz; the default destination stays this environment', async () => {
  const {transport, calls} = requestsBiz();
  const handler = api({env:withEnv(), transport});
  assert.deepEqual(await post(handler, '/work', {department:'d1', title:'T', instructions:'I', destination:'department'}), {id:'new1'});
  assert.deepEqual(calls.filter(([n]) => n === 'crear_solicitud').at(-1)[1], {ejecutor:'agente', titulo:'T', instrucciones:'I', departamento_id:'d1'});
  assert.ok(!calls.some(([n]) => n === 'solicitudes_disponibles'), 'no identity is needed without a destination');
  await post(handler, '/work', {department:'d1', title:'T', instructions:'I', destination:'mine', objective:'o1', kr:'kr1'});
  assert.deepEqual(calls.filter(([n]) => n === 'crear_solicitud').at(-1)[1], {ejecutor:'agente', agente_destino:'Project A', titulo:'T', instrucciones:'I', key_result_id:'kr1'});
  assert.deepEqual(await post(handler, '/work', {department:'d1', title:'T', instructions:'I', destination:'anyone'}), {error:'invalid_input'});
});

test('a viewer without write access to the department is refused before Biz is contacted', async () => {
  for (const departments of [[level('d1', 1)], [level('d2', 2)]]) {
    const {transport, calls} = requestsBiz();
    const handler = api({env:withEnv(), transport, viewer:scoped({admin:false, departments})});
    assert.deepEqual(await post(handler, '/work', {department:'d1', title:'T', instructions:'I', destination:'department'}), {error:'department_not_allowed'});
    assert.equal(calls.length, 0);
  }
  const {transport, calls} = requestsBiz();
  assert.deepEqual(await post(api({env:withEnv(), transport, viewer:scoped({admin:false, departments:[level('d1', 2)]})}), '/work', {department:'d1', title:'T', instructions:'I', destination:'department'}), {id:'new1'});
  // Legacy project mode and a viewer without a session are not restricted here: the gateway policy decided.
  for (const options of [{env:env({BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', FYSO_BIZ_ACCESS_PROJECT:'p1'}), viewer:async () => null}, {env:withEnv(), viewer:async () => null}, {env:withEnv()}]) {
    const created = await post(api({transport:requestsBiz().transport, ...options}), '/work', {department:'d1', title:'T', instructions:'I', destination:'department'});
    assert.deepEqual(created, {id:'new1'});
  }
  assert.ok(calls.length > 0);
});

test('a refusal Biz gives for a request without destination is a definite answer', async () => {
  const base = requestsBiz().transport;
  const transport = async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'tools/call' && request.params.name === 'crear_solicitud') return new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result:{isError:true, content:[{type:'text', text:'acceso_denegado: no role'}]}}), {headers:{'content-type':'application/json'}});
    return base(url, options);
  };
  assert.deepEqual(await post(api({env:withEnv(), transport}), '/work', {department:'d1', title:'T', instructions:'I', destination:'department'}), {error:'refused', code:'acceso_denegado'});
});

// A viewer of the departments d1 (Ventas) and d2 (Producto), read only; d3 (Finanzas) is not theirs.
const named = (id, name, objetivos = 1) => ({...level(id, objetivos), name});
const viewer12 = () => scoped({admin:false, departments:[named('d1', 'Ventas'), named('d2', 'Producto')]});
const answer = (request, result) => new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result}), {headers:{'content-type':'application/json'}});

test('notes: with no department a viewer lists only their departments\' and the organization\'s, and no other note is loaded', async () => {
  const calls = [];
  const note = (id, departamento) => ({id, tipo:'contexto', titulo:`Note ${id}`, extracto:'x', departamento, creadaEn:'2026-12-01T10:00:00Z'});
  const transport = async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'tools/list') return answer(request, {tools:[{name:'buscar_contexto'}, {name:'ver_nota'}]});
    if (request.method === 'tools/call') {
      const {name, arguments:args} = request.params; calls.push([name, args]);
      if (name === 'buscar_contexto') return answer(request, text({notas:[note('n1', 'Ventas'), note('n2', 'Finanzas'), note('n3', null), note('n4', 'Producto')],
        fragmentos:[{documentoId:'x1', titulo:'Plan', nombreArchivo:'a.pdf', departamento:'Finanzas', contenido:'secret'}, {documentoId:'x2', titulo:'Mine', nombreArchivo:'b.pdf', departamento:'Ventas', contenido:'ok'}], hayMas:false}));
      if (name === 'ver_nota') return answer(request, text({cuerpo:`body ${args.nota_id}`}));
    }
    return answer(request, {protocolVersion:'2025-03-26'});
  };
  const listed = await call(api({env:withEnv(), transport, viewer:viewer12()}), 'GET', '/notes');
  assert.deepEqual(listed.body.notes.map(n => n.id), ['n1', 'n3', 'n4']);
  assert.deepEqual(listed.body.documents.map(d => d.id), ['x2']);
  // Nothing of the barred department (Finanzas) reaches the response, whichever collection it sits in.
  assert.ok(!/Finanzas|Note n2|secret|"x1"/.test(JSON.stringify(listed.body)));
  assert.deepEqual(calls.filter(([name]) => name === 'ver_nota').map(([, args]) => args.nota_id).sort(), ['n1', 'n3', 'n4']);
  // Not scoped: every note, as before.
  calls.length = 0;
  const all = await call(api({env:withEnv(), transport}), 'GET', '/notes');
  assert.deepEqual(all.body.notes.map(n => n.id), ['n1', 'n2', 'n3', 'n4']);
});

test('context: with no department selected the requests of the summary are the viewer\'s, before they are counted and cut', async () => {
  const raw = (id, department) => ({id, titulo:`Request ${id}`, estado:'pending', departamentoId:department});
  const local = [raw('a', 'd1'), raw('b', 'd2'), ...Array.from({length:101}, (_, index) => raw(`z${index}`, 'd3'))];
  const transport = async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'tools/list') return answer(request, {tools:[{name:'contexto'}, {name:'listar_solicitudes'}]});
    if (request.method === 'tools/call') {
      const {name, arguments:args} = request.params;
      if (name === 'contexto') return answer(request, text(args.departamento_id ? {organizacion:'Acme', departamento:{id:args.departamento_id, nombre:args.departamento_id}}
        : {organizacion:'Acme', departamentos_disponibles:[{id:'d1', nombre:'Ventas'}, {id:'d2', nombre:'Producto'}, {id:'d3', nombre:'Finanzas'}]}));
      if (name === 'listar_solicitudes') return answer(request, text({local, cloud:[]}));
    }
    return answer(request, {protocolVersion:'2025-03-26'});
  };
  const mine = (await call(api({env:withEnv(), transport, viewer:viewer12()}), 'GET', '/context')).body;
  assert.deepEqual(mine.departments.map(d => d.id), ['d1', 'd2']);
  assert.deepEqual(mine.requests.map(r => r.id), ['a', 'b']);
  assert.equal(mine.truncated, false);
  assert.ok(!JSON.stringify(mine).includes('Request z'), 'no title of a barred department leaves in the summary');
  assert.ok(!mine.departments.some(d => d.id === 'd3'));
  const all = (await call(api({env:withEnv(), transport}), 'GET', '/context')).body;
  assert.equal(all.requests.length, 100);
  assert.equal(all.truncated, true);
});

test('work: a viewer sees handoffs, skipped requests and routes of their departments only, never those without a department', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-work-')), data = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-work-data-'));
  fs.mkdirSync(path.join(root, 'project'));
  fs.writeFileSync(path.join(root, 'project/biz-dispatch.json'), JSON.stringify({enabled:true, default:'fallback', departments:{d1:'bot-1', d3:'bot-3'}}));
  const directory = path.join(data, 'ext', 'biz', 'dispatch');
  fs.mkdirSync(directory, {recursive:true});
  const entry = (digit, id, department, at) => fs.writeFileSync(path.join(directory, `${digit.repeat(64)}.json`), JSON.stringify({id, target:{kind:'bot', target:'bot'}, ...(department && {department}), state:'sent', at}));
  entry('a', 'e-d1', 'd1', '2026-12-01T10:00:00Z'); entry('b', 'e-d3', 'd3', '2026-12-02T10:00:00Z'); entry('c', 'e-old', '', '2026-12-03T10:00:00Z');
  fs.writeFileSync(path.join(directory, 'skipped.json'), JSON.stringify({at:'x', items:[{id:'s-d1', department:'d1', reason:'department_not_mapped'}, {id:'s-d3', department:'d3', reason:'department_not_mapped'}, {id:'s-none', department:'', reason:'no_department'}]}));
  const transport = async (url, options) => {
    const request = JSON.parse(options.body);
    if (request.method === 'tools/list') return answer(request, {tools:[]});
    if (request.method === 'tools/call' && request.params.name === 'solicitudes_disponibles') return answer(request, text({agente:'Project A', solicitudes:[]}));
    return answer(request, {protocolVersion:'2025-03-26'});
  };
  const environment = {...withEnv(), FYSO_ROOT:root, FYSO_DATA:data};
  const mine = (await call(api({env:environment, transport, viewer:viewer12()}), 'GET', '/work')).body;
  assert.deepEqual(mine.entries.map(e => e.id), ['e-d1']);
  assert.deepEqual(mine.skipped.map(s => s.id), ['s-d1']);
  assert.deepEqual(Object.keys(mine.departments), ['d1']);
  const all = (await call(api({env:environment, transport}), 'GET', '/work')).body;
  assert.deepEqual(all.entries.map(e => e.id), ['e-old', 'e-d3', 'e-d1']);
  assert.deepEqual(all.skipped.map(s => s.id), ['s-d1', 's-d3', 's-none']);
  assert.deepEqual(Object.keys(all.departments).sort(), ['d1', 'd3']);
});

// A viewer of d1 whose department holds the Biz team t1 (viewer.cjs: `teams` are Biz team ids).
const withTeams = (...teams) => scoped({admin:false, departments:[{id:'d1', name:'d1', role:{id:'lectura', levels:{}}, teams:teams.map(id => ({id}))}]});
// Biz with two teams, t1 and t2, that counts its calls.
function twoTeams() {
  const base = biz().transport, seen = [];
  const transport = async (url, options) => {
    const request = JSON.parse(options.body); seen.push(request.method);
    if (request.method === 'tools/call' && request.params.name === 'listar_equipos') return answer(request, text({equipos:[{id:'t1', nombre:'Ventas', version:2}, {id:'t2', nombre:'Otro', version:1}]}));
    return base(url, options);
  };
  return {transport, seen};
}

test('teams: a viewer gets only the teams of their departments; no department, no team and Biz is not contacted; unscoped keeps all', async () => {
  const {transport, seen} = twoTeams();
  const ids = async viewer => (await call(api({env:withEnv(), transport, viewer}), 'GET', '/teams')).body;
  assert.deepEqual((await ids(withTeams('t1'))).teams.map(t => t.id), ['t1']);
  assert.deepEqual((await ids(withTeams('t9'))).teams, []);
  assert.deepEqual((await ids(withTeams())).teams, []);
  assert.deepEqual((await ids(async () => null)).teams.map(t => t.id), ['t1', 't2']);
  const calls = seen.length;
  const empty = await ids(scoped({admin:false, departments:[]}));
  assert.equal(empty.error, 'department_not_allowed'); assert.equal(empty.teams, undefined); assert.equal(empty.connection.connected, true);
  assert.equal(seen.length, calls, 'Biz is not contacted for a person with no department');
});

test('objective: a department the viewer does not have is refused before Biz is contacted, even when Biz is down', async () => {
  let contacted = 0;
  const transport = async () => { contacted++; throw Error('down'); };
  const handler = api({env:withEnv(), transport, viewer:withTeams()});
  assert.deepEqual((await call(handler, 'GET', '/objective?id=o1&department=d2')).body, {error:'department_not_allowed'});
  assert.deepEqual((await call(handler, 'GET', '/objective?id=o1')).body, {error:'department_not_allowed'});
  assert.equal(contacted, 0);
  // A department of the viewer still reaches Biz, which is down here.
  assert.deepEqual((await call(handler, 'GET', '/objective?id=o1&department=d1')).body, {error:'connection_failed'});
  assert.ok(contacted > 0);
});

test('work: an anchor is checked for administrators too, and nothing is created for one that does not belong', async () => {
  const admin = scoped({admin:true, departments:[]});
  const {transport, calls} = requestsBiz();
  const handler = api({env:withEnv(), transport, viewer:admin});
  const base = {department:'d1', title:'T', instructions:'I', destination:'department'};
  assert.deepEqual(await post(handler, '/work', {...base, objective:'o1', kr:'kr-other'}), {error:'department_not_allowed'}, 'a KR that is not the objective\'s');
  assert.deepEqual(await post(handler, '/work', {...base, objective:'o1', lever:'p-other'}), {error:'department_not_allowed'}, 'a lever that is not the objective\'s');
  assert.deepEqual(await post(handler, '/work', {...base, objective:'o-other', kr:'kr1'}), {error:'department_not_allowed'}, 'an objective that is not the department\'s');
  assert.deepEqual(await post(handler, '/work', {...base, kr:'kr1'}), {error:'department_not_allowed'}, 'no objective to verify');
  assert.equal(calls.some(([name]) => name === 'crear_solicitud'), false);
  assert.deepEqual(await post(handler, '/work', {...base, objective:'o1', kr:'kr1'}), {id:'new1'});
});
