const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {Readable} = require('node:stream');
const {api} = require('../extensions/biz/api.cjs');
const biz = require('../extensions/biz/biz.cjs');
const {scopeOf, viewerScope, writable} = require('../extensions/biz/viewer.cjs');

const text = data => ({content:[{type:'text', text:JSON.stringify(data)}]});
const role = (id, levels = {}) => ({id, name:id, custom:false, levels});
const A = {id:'dA', name:'Ventas'}, B = {id:'dB', name:'Producto'};
const lever = {id:'p1', keyResultId:'kr1', titulo:'Webinar', estado:'reforzada', queHace:'Hace', hipotesis:'Hipo', disparo:{tipo:'recurrente', repeticion:{tipo:'mensual'}, cuando:'el día 5 de cada mes'},
  asignacion:{a:'otro_agente', nombre:'Agente Ventas'}, proximaRonda:{fecha:'2027-01-05T12:00:00.000Z', laCreaElAgendador:true},
  cambioPendiente:{tipo:'refuerzo', porque:'dos sesiones', campos:{hipotesis:'Mas', disparo:{tipo:'unico'}}}, solicitudesEnCurso:1,
  ultimasSolicitudes:[{id:'s1', titulo:'Lista', estado:'blocked', ejecutor:'agente', creadaEn:'2026-12-01', rondaPrevista:'2026-12-05'}],
  aprendizajes:[{id:'a1', solicitudId:'s1', queSeProbo:'Webinar', queSeEsperaba:'10 leads', queSeMidio:'7 demos', conclusion:'Recordatorio el mismo dia', autor:'laura', autorAgente:'Agente Ventas', creadoEn:'2026-11-28'}]};

// A Biz with departments A and B, one objective each (o-A, o-B), with KR and lever; optional people and framework tools.
function fakeBiz({people = false, framework = false} = {}) {
  const calls = [];
  const transport = async (url, options) => {
    const request = JSON.parse(options.body), {method, params} = request;
    if (method === 'notifications/initialized') return new Response(null, {status:202});
    let result;
    if (method === 'initialize') result = {protocolVersion:'2025-03-26'};
    if (method === 'tools/list') result = {tools:[{name:'contexto'}, {name:'listar_objetivos'}, {name:'vision_objetivo', annotations:{readOnlyHint:true}}, {name:'solicitudes_disponibles'}, {name:'crear_solicitud'},
      ...(people ? [{name:'listar_personas_departamento'}] : []), ...(framework ? [{name:'departamentos_framework'}] : [])]};
    if (method === 'tools/call') {
      const {name, arguments:args} = params; calls.push([name, args]);
      if (name === 'contexto') {
        const dept = [A, B].find(d => d.id === args.departamento_id);
        result = text(dept ? {organizacion:'Acme', departamento:{id:dept.id, nombre:dept.name}, departamentos_disponibles:[A, B].filter(d => d !== dept).map(d => ({id:d.id, nombre:d.name})), kpis:[],
          objetivos:[{id:`o-${dept.id}`, nombre:`Obj ${dept.name}`, key_results:1}]}
          : {organizacion:'Acme', departamentos_disponibles:[{id:A.id, nombre:A.name}, {id:B.id, nombre:B.name}]});
      }
      // The real contexto only counts key results; they come from listar_objetivos.
      if (name === 'listar_objetivos') result = text([{id:`o-${args.departamento_id}`, departamento_id:args.departamento_id, nombre:'Obj', keyResults:[{id:`kr-${args.departamento_id}`, nombre:'KR', valor_inicial:80, valor_actual:90, meta:100}]}]);
      if (name === 'vision_objetivo') result = text({objetivo:{id:args.objetivo_id, nombre:'Obj'}, palancas:[{...lever, id:`p-${args.objetivo_id}`}], decisionesAbiertas:[]});
      if (name === 'solicitudes_disponibles') result = text({agente:'Project', solicitudes:[
        {id:'r-A', titulo:'De Ventas', agenteDestino:'Project', departamentoId:A.id}, {id:'r-B', titulo:'De Producto', agenteDestino:'Project', departamentoId:B.id}]});
      if (name === 'crear_solicitud') result = text({id:'new'});
      if (name === 'listar_personas_departamento') result = text({personas:[{id:'u1', nombre:'Laura', rol:'lider'}, {id:'u2', nombre:'Sofia', rol:{id:'lectura'}}]});
      if (name === 'departamentos_framework') result = text({organizacion:'Acme', departamentos:[{departamento_id:A.id, nombre:A.name, equipos:[{equipo_id:'t1', nombre:'Equipo'}]}]});
    }
    return new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result}), {headers:{'content-type':'application/json'}});
  };
  return {transport, calls};
}
function project(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-department-'));
  for (const [file, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive:true}); fs.writeFileSync(path.join(root, file), content); }
  return root;
}
const environment = () => ({FYSO_ROOT:fs.mkdtempSync(path.join(os.tmpdir(), 'biz-department-root-')), FYSO_DATA:fs.mkdtempSync(path.join(os.tmpdir(), 'biz-department-data-')), FYSO_BIZ_URL:'https://example.invalid', BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'});
function request(handler, method, url, body) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]); req.method = method; req.url = url; req.headers = {'content-type':'application/json'};
  return new Promise(resolve => handler(req, {writeHead() {}, end(data) { resolve(JSON.parse(data)); }}));
}
// The member of the task: Member in A, read-only in B.
const member = scopeOf({admin:false, departments:[{...A, role:role('miembro'), teams:[{id:'t1', name:'Equipo'}]}, {...B, role:role('lectura'), teams:[]}]});
// A person with a role in A only.
const onlyA = scopeOf({admin:false, departments:[{...A, role:role('lider'), teams:[]}]});
const handlerFor = (scope, extra = {}) => { const fake = fakeBiz(extra.biz); return {fake, handler:api({env:environment(), transport:fake.transport, viewer:async () => scope, root:extra.root})}; };

test('the viewer scope: Leader and Member write, read-only does not, custom roles need operate level, administrators are not scoped', () => {
  assert.equal(writable(role('lider')), true); assert.equal(writable(role('miembro')), true); assert.equal(writable(role('lectura')), false);
  assert.equal(writable(null), false);
  assert.equal(writable({id:'x', levels:{agentes:2}}), true); assert.equal(writable({id:'x', levels:{agentes:1, objetivos:1}}), false);
  assert.deepEqual([...member.departments.values()].map(d => [d.id, d.role, d.write]), [['dA', 'miembro', true], ['dB', 'lectura', false]]);
  assert.equal(scopeOf({admin:true, departments:[{...A, role:role('lectura'), teams:[]}]}), null);
  // A report without the `departments` field (an older Biz) does not scope; one that carries it empty scopes to nothing.
  assert.equal(scopeOf({admin:false}), null);
  assert.equal(scopeOf({admin:false, departments:[]}).departments.size, 0);
});

test('viewerScope resolves the session of the request, fails closed for a person it cannot read and never scopes local callers or other modes', async () => {
  const report = {admin:false, departments:[{...A, role:role('miembro'), teams:[]}]};
  const seen = [];
  // `reportFor(req)`: the report of the session the request's cookie opens for that Remote-User (profile-session.cjs).
  const profiles = {reportFor:async req => { seen.push(req); const user = req.headers['remote-user']; return user === 'ana' ? report : user === 'broken' ? Promise.reject(Error('down')) : null; }};
  const managed = viewerScope({env:{FYSO_BIZ_ACCESS_ORGANIZATION:'acme'}, profiles});
  const ana = {headers:{'remote-user':'ana', cookie:'c'}};
  assert.deepEqual([...(await managed(ana)).departments.keys()], ['dA']);
  assert.equal(seen[0], ana, 'the whole request is handed over: the cookie names the session');
  assert.equal((await managed({headers:{'remote-user':'nobody'}})).departments.size, 0, 'no session: nothing');
  assert.equal((await managed({headers:{'remote-user':'broken'}})).departments.size, 0, 'unreadable access: nothing');
  assert.equal((await viewerScope({env:{FYSO_BIZ_ACCESS_ORGANIZATION:'acme'}, profiles:{}})({headers:{'remote-user':'ana'}})).departments.size, 0, 'a profile store that cannot resolve a request: nothing');
  assert.equal(await managed({headers:{}}), null, 'a local caller on the private socket');
  assert.equal(await viewerScope({env:{}, profiles})({headers:{'remote-user':'ana'}}), null, 'managed access off');
  assert.equal(await viewerScope({env:{FYSO_BIZ_ACCESS_ORGANIZATION:'acme', FYSO_BIZ_ACCESS_PROJECT:'p'}, profiles})({headers:{'remote-user':'ana'}}), null, 'legacy project mode');
});

test('with several profile sessions for one web user the scope is the one of the session that authorized the request, never the latest', async () => {
  const {profileSessions} = require('../extensions/biz/profile-session.cjs');
  let now = 1000;
  const reports = {'token-1000':{capabilities:['app:panel'], admin:false, departments:[{...A, role:role('miembro'), teams:[]}], policy:null},
    'token-2000':{capabilities:['app:panel'], admin:false, departments:[{...B, role:role('lider'), teams:[]}], policy:null},
    'token-3000':{capabilities:['app:panel'], admin:true, departments:[], policy:null}};
  const organization = {...environment(), FYSO_BIZ_ACCESS_ORGANIZATION:'acme', FYSO_WEB_DOMAIN:'demo.test', FYSO_WEB_SCHEME:'https', FYSO_BIZ_URL:'https://biz.test'};
  const profiles = profileSessions({env:organization, now:() => now,
    auth:{async beginProfile() { return {state:`s${now}`, url:'https://biz.test/oauth/authorize?state=x'}; }, async finishProfile() { return {accessToken:`token-${now}`, expiresAt:now + 600000}; }},
    access:{identity:async () => ({}), invalidate() {}, report:async token => reports[token]}, managedSetup:{}});
  const call = async (path, user, {method = 'GET', cookie} = {}) => {
    const out = {}; const res = {writeHead(status, headers) { Object.assign(out, {status, headers}); return this; }, end(body) { out.body = body; }};
    await profiles.handle({url:path, method, headers:{'remote-user':user, cookie}}, res); return out;
  };
  const login = async user => {
    const begun = await call('/profile/login', user, {method:'POST'});
    const binding = /__Host-fyso_biz_profile_state=([^;]+)/.exec(begun.headers['Set-Cookie'])[1];
    const done = await call(`/profile/callback?state=s${now}&code=c`, user, {cookie:`__Host-fyso_biz_profile_state=${binding}`});
    return /(__Host-fyso_biz_profile=[^;]+)/.exec([].concat(done.headers['Set-Cookie']).join(';'))[1];
  };
  const first = await login('ana'); now = 2000; const second = await login('ana'); now = 3000; const third = await login('ana');
  const viewer = viewerScope({env:organization, profiles});
  const as = (user, cookie) => viewer({headers:{'remote-user':user, cookie}});
  assert.deepEqual([...(await as('ana', first)).departments.keys()], ['dA'], 'the oldest session, though two newer ones exist');
  assert.deepEqual([...(await as('ana', second)).departments.keys()], ['dB']);
  assert.equal(await as('ana', third), null, 'the latest one is an administrator: unscoped, only for its own cookie');
  // The same rule through the department routes: each cookie reads and writes only its own session's departments.
  const routes = cookie => api({env:environment(), transport:fakeBiz().transport, viewer:req => viewer({...req, headers:{'remote-user':'ana', cookie}})});
  assert.equal((await request(routes(first), 'GET', '/context?department=dA')).department, 'dA');
  assert.deepEqual(await request(routes(first), 'GET', '/context?department=dB'), {error:'department_not_allowed'});
  assert.deepEqual(await request(routes(first), 'POST', '/work', {title:'T', instructions:'I', department:'dB'}), {error:'department_not_allowed'});
  assert.deepEqual(await request(routes(second), 'POST', '/work', {title:'T', instructions:'I', department:'dA'}), {error:'department_not_allowed'});
  // Not resolvable for that user: nothing at all (never the latest session, never everything).
  for (const [label, user, cookie] of [['no cookie', 'ana', undefined], ['an unknown cookie', 'ana', '__Host-fyso_biz_profile=unknown'], ['the cookie of another user', 'bob', first]]) {
    const scope = await as(user, cookie);
    assert.equal(scope.departments.size, 0, label);
    const unresolved = api({env:environment(), transport:fakeBiz().transport, viewer:req => viewer({...req, headers:{'remote-user':user, cookie}})});
    assert.deepEqual(await request(unresolved, 'GET', '/context?department=dA'), {error:'department_not_allowed'}, label);
    assert.deepEqual(await request(unresolved, 'POST', '/work', {title:'T', instructions:'I', department:'dA'}), {error:'department_not_allowed'}, label);
    assert.deepEqual(await request(unresolved, 'POST', '/dispatch/config', {target:'', departments:{}, revision:''}), {error:'department_not_allowed'}, label);
  }
});

test('context: a department of the person is served with their role; a department they do not have is refused', async () => {
  const {handler} = handlerFor(member);
  const readonly = await request(handler, 'GET', '/context?department=dB');
  assert.equal(readonly.department, 'dB'); assert.equal(readonly.error, undefined);
  assert.deepEqual(readonly.departments.map(d => [d.id, d.role, d.write]).sort(), [['dA', 'miembro', true], ['dB', 'lectura', false]]);
  const {handler:single} = handlerFor(onlyA);
  assert.deepEqual(await request(single, 'GET', '/context?department=dB'), {error:'department_not_allowed'});
  // Without asking, the only department of the person opens by itself and the selector lists only theirs.
  const opened = await request(single, 'GET', '/context?department=');
  assert.equal(opened.department, 'dA'); assert.deepEqual(opened.departments.map(d => d.id), ['dA']);
  const {handler:two} = handlerFor(member);
  assert.deepEqual((await request(two, 'GET', '/context?department=')).departments.map(d => d.id), ['dA', 'dB']);
});

test('without a viewer scope the context is unchanged', async () => {
  const {handler} = handlerFor(null);
  const data = await request(handler, 'GET', '/context?department=dB');
  assert.equal(data.department, 'dB'); assert.deepEqual(data.departments.map(d => d.role), [undefined, undefined]);
  assert.deepEqual(data.departments.map(d => d.id).sort(), ['dA', 'dB']);
});

test('objective and department reads need the department of the person and an objective of it', async () => {
  const {handler} = handlerFor(onlyA);
  assert.equal((await request(handler, 'GET', '/objective?id=o-dA&department=dA')).objectiveId, 'o-dA');
  assert.deepEqual(await request(handler, 'GET', '/objective?id=o-dB&department=dB'), {error:'department_not_allowed'});
  assert.deepEqual(await request(handler, 'GET', '/objective?id=o-dB&department=dA'), {error:'department_not_allowed'}, 'an objective of another department');
  assert.deepEqual(await request(handler, 'GET', '/objective?id=o-dA'), {error:'department_not_allowed'}, 'no department named');
  assert.deepEqual(await request(handler, 'GET', '/department?department=dB'), {error:'department_not_allowed'});
  assert.equal((await request(handler, 'GET', '/department?department=dA')).department, 'dA');
});

test('work: a read-only department is refused for writing, a writable one is created, the available list is scoped', async () => {
  const {handler, fake} = handlerFor(member);
  const base = {title:'T', instructions:'I'};
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, department:'dB'}), {error:'department_not_allowed'});
  assert.equal(fake.calls.some(([name]) => name === 'crear_solicitud'), false, 'nothing is sent to Biz');
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, department:'dA'}), {id:'new'});
  assert.deepEqual((await request(handler, 'GET', '/work')).available.map(r => r.id), ['r-A', 'r-B'], 'member reads both');
  const {handler:single} = handlerFor(onlyA);
  assert.deepEqual((await request(single, 'GET', '/work')).available.map(r => r.id), ['r-A']);
  assert.deepEqual(await request(single, 'POST', '/work', {...base, department:'dB'}), {error:'department_not_allowed'});
});

test('work: an anchor must belong to the writable department, never to another one named by the browser', async () => {
  const {handler, fake} = handlerFor(onlyA);
  const base = {title:'T', instructions:'I', department:'dA'};
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, kr:'kr-dB', objective:'o-dB'}), {error:'department_not_allowed'});
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, kr:'kr-dB'}), {error:'department_not_allowed'}, 'no objective to verify');
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, lever:'p-other', objective:'o-dA'}), {error:'department_not_allowed'});
  assert.equal(fake.calls.some(([name]) => name === 'crear_solicitud'), false);
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, kr:'kr-dA', objective:'o-dA'}), {id:'new'});
  assert.deepEqual(await request(handler, 'POST', '/work', {...base, lever:'p-o-dA', objective:'o-dA'}), {id:'new'});
});

test('a viewer that fails to resolve sees nothing', async () => {
  const handler = api({env:environment(), transport:fakeBiz().transport, viewer:async () => { throw Error('boom'); }});
  assert.deepEqual(await request(handler, 'GET', '/context?department=dA'), {error:'department_not_allowed'});
  assert.deepEqual(await request(handler, 'POST', '/work', {title:'T', instructions:'I', department:'dA'}), {error:'department_not_allowed'});
});

test('the department read: levers of its objectives, people only when Biz offers the tool, bots of its teams', async () => {
  const root = project({'project/biz-teams.json':JSON.stringify({departments:{Ventas:{equipoId:'t1', bots:['Agente Ventas', 'Analista']}, Otro:{equipoId:'t9', bots:['Ajeno']}}})});
  const {handler} = handlerFor(member, {root});
  const without = await request(handler, 'GET', '/department?department=dA');
  assert.deepEqual(without.people, {supported:false, list:[]});
  assert.equal(without.leversSupported, true);
  assert.deepEqual(without.levers.map(l => [l.id, l.objectiveId, l.objectiveName]), [['p-o-dA', 'o-dA', 'Obj']]);
  assert.deepEqual(without.bots, [{name:'Agente Ventas', team:'Ventas'}, {name:'Analista', team:'Ventas'}], 'the bots of the viewer\'s department teams only');
  const withPeople = handlerFor(member, {root, biz:{people:true}});
  assert.deepEqual((await request(withPeople.handler, 'GET', '/department?department=dA')).people, {supported:true, list:[{id:'u1', name:'Laura', role:'lider'}, {id:'u2', name:'Sofia', role:'lectura'}]});
  assert.deepEqual(withPeople.fake.calls.find(([name]) => name === 'listar_personas_departamento')[1], {departamento_id:'dA'});
  // Unscoped (token mode): the teams come from Biz's department assignment when it offers it.
  const unscoped = handlerFor(null, {root, biz:{framework:true}});
  assert.deepEqual((await request(unscoped.handler, 'GET', '/department?department=dA')).bots.map(b => b.name), ['Agente Ventas', 'Analista']);
  assert.deepEqual((await request(handlerFor(null, {root}).handler, 'GET', '/department?department=dA')).bots, []);
});

test('the lever plan carries what Biz returns: trigger, recurrence, next round, pending change, learnings, requests', () => {
  const [l] = biz.normalizeVision({objetivo:{id:'o1', nombre:'Obj'}, palancas:[lever]}).levers;
  assert.deepEqual([l.status, l.trigger, l.recurrence, l.assignment, l.assignee], ['reforzada', 'recurring', {kind:'mensual', text:'el día 5 de cada mes'}, 'otro_agente', 'Agente Ventas']);
  assert.deepEqual(l.nextRound, {at:'2027-01-05T12:00:00.000Z', automatic:true});
  assert.deepEqual(l.pendingChange, {type:'reinforce', reason:'dos sesiones', fields:{name:'', description:'', hypothesis:'Mas', trigger:'single', recurrence:null}});
  assert.deepEqual(l.learnings, [{id:'a1', requestId:'s1', tried:'Webinar', expected:'10 leads', measured:'7 demos', conclusion:'Recordatorio el mismo dia', author:'laura', agent:'Agente Ventas', at:'2026-11-28'}]);
  assert.deepEqual(l.requests, [{id:'s1', name:'Lista', status:'blocked', executor:'agente', createdAt:'2026-12-01', round:'2026-12-05'}]);
  const cut = biz.normalizeVision({objetivo:{id:'o1', nombre:'Obj'}, palancas:[{id:'p2', titulo:'X', estado:'aprobada', disparo:{tipo:'unico'}, cambioPendiente:{tipo:'corte', porque:'no mueve'}, motivoCorte:'no mueve'}]}).levers[0];
  assert.deepEqual([cut.trigger, cut.recurrence, cut.nextRound, cut.pendingChange, cut.learnings], ['single', null, null, {type:'cut', reason:'no mueve'}, []]);
  // Nothing is invented when Biz sends less.
  const bare = biz.normalizeVision({objetivo:{id:'o1', nombre:'Obj'}, palancas:[{id:'p3', titulo:'Y', estado:'propuesta'}]}).levers[0];
  assert.deepEqual([bare.trigger, bare.recurrence, bare.nextRound, bare.pendingChange, bare.assignee], ['', null, null, null, '']);
});

test('profile sessions report nothing for a request without a live session of its user', async () => {
  const {profileSessions} = require('../extensions/biz/profile-session.cjs');
  const profiles = profileSessions({env:{...environment(), FYSO_BIZ_ACCESS_ORGANIZATION:'acme'}, access:{report:async () => { throw Error('not asked'); }}, managedSetup:{}});
  assert.equal(await profiles.reportFor({headers:{'remote-user':'nobody'}}), null);
  assert.equal(await profiles.reportFor({headers:{'remote-user':'nobody', cookie:'fyso_biz_profile=x'}}), null);
});

test('a non-admin with no departments reads and writes nothing and Biz is not contacted; admins and reports without the field stay unscoped', async () => {
  const profiles = {reportFor:async req => ({ana:{admin:false, departments:[]}, root:{admin:true, departments:[]}, old:{admin:false}}[req.headers['remote-user']] ?? null)};
  const viewer = viewerScope({env:{FYSO_BIZ_ACCESS_ORGANIZATION:'acme'}, profiles});
  const as = user => async req => viewer({...req, headers:{'remote-user':user}});
  const reads = ['/context?department=', '/context?department=dA', '/department?department=dA', '/objective?id=o-dA&department=dA', '/work', '/requests', '/notes?department=dA', '/wiki'];
  const fake = fakeBiz(), refused = api({env:environment(), transport:fake.transport, viewer:as('ana')});
  for (const url of reads) assert.deepEqual(await request(refused, 'GET', url), {error:'department_not_allowed'}, url);
  assert.deepEqual(await request(refused, 'POST', '/work', {title:'T', instructions:'I', department:'dA'}), {error:'department_not_allowed'});
  assert.deepEqual(await request(refused, 'POST', '/context/share', {path:'a.md', department:'dA', type:'contexto', title:'T', text:'X'}), {error:'department_not_allowed'});
  assert.equal(fake.calls.length, 0, 'Biz is never contacted');
  for (const user of ['root', 'old']) {
    const handler = api({env:environment(), transport:fakeBiz().transport, viewer:as(user)});
    assert.equal((await request(handler, 'GET', '/context?department=dB')).department, 'dB', user);
    assert.deepEqual(await request(handler, 'POST', '/work', {title:'T', instructions:'I', department:'dA'}), {id:'new'}, user);
  }
});
