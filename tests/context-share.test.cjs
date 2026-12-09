const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {Readable} = require('node:stream');
const {api} = require('../extensions/biz/api.cjs');
const share = require('../extensions/biz/context-share.cjs');
const {expandCapabilities} = require('../extensions/biz/department-capabilities.cjs');
const {projectPolicy} = require('../extensions/biz/project-policy.cjs');

// The viewer the gateway gives the API (viewer.cjs): the scope of an access report.
const scoped = report => async () => require('../extensions/biz/viewer.cjs').scopeOf(report);
const text = data => ({content:[{type:'text', text:JSON.stringify(data)}]});
const TOOLS = ['contexto', 'buscar_contexto', 'ver_nota', 'crear_nota'].map(name => ({name}));
const NOTES = [
  {id:'n1', tipo:'decision', titulo:'Descuentos', extracto:'Los descuentos…', departamento:'Ventas', creadaEn:'2026-12-02T10:00:00Z'},
  {id:'n2', tipo:'aprendizaje', titulo:'Recordatorios', extracto:'Los recordatorios…', departamento:'Ventas', creadaEn:'2026-11-20T10:00:00Z'},
  {id:'n3', tipo:'contexto', titulo:'Cliente ideal', extracto:'El cliente…', departamento:null, creadaEn:'2026-11-18T10:00:00Z'},
  {id:'n4', tipo:'contexto', titulo:'Otro depto', extracto:'Soporte…', departamento:'Soporte', creadaEn:'2026-11-17T10:00:00Z'},
];
const FULL = {
  n1:{cuerpo:'Los descuentos superiores al 15% los aprueba Dirección.', porque:'margen', autor:'laura@example.invalid', generadaPorAgente:false},
  n2:{cuerpo:'Recordatorios el mismo día duplican la asistencia.', autor:'laura@example.invalid', generadaPorAgente:true, solicitudOrigenId:'s9'},
  n3:{cuerpo:'El cliente ideal.', autor:'martin@example.invalid', generadaPorAgente:false},
};
// A Biz MCP double that logs every tool call.
function biz({create = () => text({id:'new1', tipo:'aprendizaje'})} = {}) {
  const calls = [];
  const transport = async (url, options) => {
    const request = JSON.parse(options.body), {method, params} = request;
    if (method === 'notifications/initialized') return new Response(null, {status:202});
    let result;
    if (method === 'initialize') result = {protocolVersion:'2025-03-26'};
    if (method === 'tools/list') result = {tools:TOOLS};
    if (method === 'tools/call') {
      calls.push({name:params.name, args:params.arguments});
      if (params.name === 'contexto') result = text({organizacion:'Acme', departamento:{id:params.arguments.departamento_id, nombre:params.arguments.departamento_id === 'd1' ? 'Ventas' : 'Soporte'}});
      if (params.name === 'buscar_contexto') {
        const page = params.arguments.pagina || 1;
        result = text({notas:page === 1 ? NOTES : [], pagina:page, hayMas:false,
          fragmentos:params.arguments.consulta ? [{documentoId:'doc1', titulo:'Guía de objeciones', nombreArchivo:'guia.pdf', departamento:'Ventas', contenido:'Objeciones frecuentes', puntaje:0.9}] : []});
      }
      if (params.name === 'ver_nota') result = FULL[params.arguments.nota_id] ? text(FULL[params.arguments.nota_id]) : {isError:true, content:[{type:'text', text:'nota_inexistente: no'}]};
      if (params.name === 'crear_nota') result = create(params.arguments);
    }
    return new Response(JSON.stringify({jsonrpc:'2.0', id:request.id, result}), {headers:{'content-type':'application/json'}});
  };
  return {transport, calls};
}
function project(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-share-'));
  for (const [name, content] of Object.entries({'ventas/webinar.md':'# Aprendizajes del webinar\n\nLos recordatorios enviados el mismo día duplican la asistencia.\nSegunda línea.\n\nOtro párrafo.\n', ...files})) {
    fs.mkdirSync(path.dirname(path.join(root, 'project/wiki', name)), {recursive:true});
    fs.writeFileSync(path.join(root, 'project/wiki', name), content);
  }
  return root;
}
const env = root => ({FYSO_DATA:fs.mkdtempSync(path.join(os.tmpdir(), 'biz-share-data-')), FYSO_ROOT:root, FYSO_BIZ_URL:'https://example.invalid', BOT_FYSO_BIZ_TOKEN:'TEST_ONLY'});
function get(handler, url) {
  return new Promise(resolve => handler({method:'GET', url}, {status:0, writeHead(status) { this.status = status; }, end(body) { resolve({status:this.status, body:JSON.parse(body)}); }}));
}
function post(handler, url, body) {
  const req = Readable.from([JSON.stringify(body)]); req.method = 'POST'; req.url = url;
  return new Promise(resolve => handler(req, {status:0, writeHead(status) { this.status = status; }, end(raw) { resolve({status:this.status, body:JSON.parse(raw)}); }}));
}
const SHARE = {path:'ventas/webinar.md', department:'d1', type:'aprendizaje', title:'Recordatorios', text:'Los recordatorios el mismo día duplican la asistencia.'};
const MEMBER = {admin:false, departments:[{id:'d1', name:'Ventas', role:{id:'miembro'}}, {id:'d2', name:'Lectura', role:{id:'lectura'}}]};
const clean = () => {};

test('notes of a department include the organization ones, never another department, with author and origin', async () => {
  const f = biz();
  const result = await get(api({env:env(project()), transport:f.transport}), '/notes?department=d1');
  assert.deepEqual(result.body.notes.map(n => n.id), ['n1', 'n2', 'n3']);
  assert.equal(result.body.department, 'Ventas');
  const [decision, learning, organization] = result.body.notes;
  assert.deepEqual([decision.author, decision.byAgent, decision.why], ['laura@example.invalid', false, 'margen']);
  assert.deepEqual([learning.byAgent, learning.request], [true, 's9']);
  assert.equal(organization.department, null);
  assert.deepEqual(f.calls.find(c => c.name === 'buscar_contexto').args, {departamento_id:'d1', pagina:1});
  assert.deepEqual(f.calls.filter(c => c.name === 'ver_nota').map(c => c.args.nota_id).sort(), ['n1', 'n2', 'n3']);
});

test('a search passes the query to Biz and brings the matching documents; the type filter narrows the notes', async () => {
  const f = biz();
  const handler = api({env:env(project()), transport:f.transport});
  const found = await get(handler, '/notes?department=d1&q=descuentos%20grandes&type=aprendizaje');
  assert.equal(f.calls.find(c => c.name === 'buscar_contexto').args.consulta, 'descuentos grandes');
  assert.deepEqual(found.body.notes.map(n => n.id), ['n2']);
  assert.deepEqual(found.body.documents.map(d => [d.id, d.file]), [['doc1', 'guia.pdf']]);
  assert.deepEqual((await get(handler, '/notes?type=nonsense')).body, {error:'invalid_input'});
});

test('without a department the notes of every department show', async () => {
  const result = await get(api({env:env(project()), transport:biz().transport}), '/notes');
  assert.deepEqual(result.body.notes.map(n => n.id), ['n1', 'n2', 'n3', 'n4']);
});

test('wiki pages are listed from project/wiki only, without hidden files, links or other formats', async () => {
  const root = project({'notas.md':'# Notas\n\nHola', '.oculta/x.md':'# no', '.secreto.md':'no', 'imagen.png':'x', 'ventas/precios.md':'# Precios\n\nBorrador'});
  fs.writeFileSync(path.join(root, 'outside.md'), '# fuera\n\nno');
  fs.symlinkSync(path.join(root, 'outside.md'), path.join(root, 'project/wiki/enlace.md'));
  fs.symlinkSync(os.tmpdir(), path.join(root, 'project/wiki/dir-enlace'));
  const result = await get(api({env:env(root), transport:biz().transport}), '/wiki');
  assert.deepEqual(result.body.pages, ['notas.md', 'ventas/precios.md', 'ventas/webinar.md']);
  assert.deepEqual((await get(api({env:env(fs.mkdtempSync(path.join(os.tmpdir(), 'biz-empty-'))), transport:biz().transport}), '/wiki')).body.pages, []);
});

test('a linked wiki folder or linked project folder lists and reads nothing, a plain one still works', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-link-')), plain = project();
  try {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'x.md'), '# fuera\n\nno');
    // `project/wiki` is a link to a folder outside.
    const wikiLinked = path.join(tmp, 'wiki-linked');
    fs.mkdirSync(path.join(wikiLinked, 'project'), {recursive:true});
    fs.symlinkSync(outside, path.join(wikiLinked, 'project/wiki'));
    // `project` itself is a link to a folder holding `wiki/`.
    const holder = path.join(tmp, 'holder');
    fs.mkdirSync(path.join(holder, 'wiki'), {recursive:true});
    fs.writeFileSync(path.join(holder, 'wiki/x.md'), '# fuera\n\nno');
    const projectLinked = path.join(tmp, 'project-linked');
    fs.mkdirSync(projectLinked);
    fs.symlinkSync(holder, path.join(projectLinked, 'project'));
    for (const root of [wikiLinked, projectLinked]) {
      assert.deepEqual(share.listPages({FYSO_ROOT:root}), [], root);
      assert.equal(share.readPage('x.md', {FYSO_ROOT:root}), null, root);
    }
    assert.deepEqual(share.listPages({FYSO_ROOT:plain}), ['ventas/webinar.md']);
    assert.equal(share.readPage('ventas/webinar.md', {FYSO_ROOT:plain}).path, 'ventas/webinar.md');
  } finally {
    fs.rmSync(tmp, {recursive:true, force:true});
    fs.rmSync(plain, {recursive:true, force:true});
  }
});

test('a page proposal is its heading and first paragraph, and traversal never reaches a file outside the wiki', async () => {
  const root = project({'larga.md':`---\ntitle: x\n---\n# Larga\n\n${'palabra '.repeat(900)}`});
  fs.writeFileSync(path.join(root, 'secret.md'), '# Secreto\n\nfuera del wiki');
  fs.writeFileSync(path.join(root, 'outside.md'), '# fuera\n\nno');
  fs.symlinkSync(path.join(root, 'outside.md'), path.join(root, 'project/wiki/enlace.md'));
  const handler = api({env:env(root), transport:biz().transport});
  const page = await get(handler, '/wiki/page?path=ventas%2Fwebinar.md');
  assert.deepEqual(page.body, {path:'ventas/webinar.md', title:'Aprendizajes del webinar', text:'Los recordatorios enviados el mismo día duplican la asistencia. Segunda línea.'});
  const long = (await get(handler, '/wiki/page?path=larga.md')).body;
  assert.ok(long.text.length <= share.MAX_BODY && long.text.endsWith('…') && !long.text.includes('title:'));
  for (const bad of ['../secret.md', 'ventas/../../secret.md', '/etc/passwd', '..%2Fsecret.md', 'ventas%5C..%5Csecret.md', 'enlace.md', 'ventas', 'nada.md', 'x.txt', '.git/config.md', '']) {
    assert.deepEqual((await get(handler, `/wiki/page?path=${bad.includes('%') ? bad : encodeURIComponent(bad)}`)).body, {error:'page_not_found'}, bad);
  }
  assert.equal(share.safeRelative('a/b.md'), 'a/b.md');
  assert.equal(share.safeRelative('a//b.md'), null);
  assert.equal(share.safeRelative('c:/x.md'), null);
});

test('sharing writes crear_nota in the department as the viewer allowed by their role, after the secret check', async () => {
  const f = biz(), scanned = [];
  const handler = api({env:env(project()), transport:f.transport, viewer:scoped(MEMBER), scan:(parts, root) => scanned.push([parts, root])});
  const result = await post(handler, '/context/share', SHARE);
  assert.deepEqual(result.body, {id:'new1', type:'aprendizaje'});
  assert.deepEqual(f.calls.find(c => c.name === 'crear_nota').args,
    {tipo:'aprendizaje', titulo:'Recordatorios', cuerpo:SHARE.text, alcance:'departamento', departamento_id:'d1'});
  assert.deepEqual(scanned[0][0], ['Recordatorios', SHARE.text, '']);
  assert.match(scanned[0][1], /biz-share-/);
});

test('a decision needs its reason, and the reason travels as porque', async () => {
  const f = biz();
  const handler = api({env:env(project()), transport:f.transport, viewer:scoped(MEMBER), scan:clean});
  assert.deepEqual((await post(handler, '/context/share', {...SHARE, type:'decision'})).body, {error:'invalid_input'});
  assert.equal(f.calls.some(c => c.name === 'crear_nota'), false);
  await post(handler, '/context/share', {...SHARE, type:'decision', why:'margen del plan anual'});
  assert.equal(f.calls.find(c => c.name === 'crear_nota').args.porque, 'margen del plan anual');
});

test('a viewer without a writable role is refused with department_not_allowed before anything reaches Biz', async () => {
  for (const viewer of [MEMBER.departments[1]].map(d => scoped({admin:false, departments:[{id:'d9', name:'X', role:{id:'lectura'}}, {id:'d1', name:'Ventas', role:d.role}]}))) {
    const f = biz();
    const result = await post(api({env:env(project()), transport:f.transport, viewer, scan:clean}), '/context/share', SHARE);
    assert.deepEqual(result.body, {error:'department_not_allowed'});
    assert.equal(f.calls.length, 0);
  }
  const other = await post(api({env:env(project()), transport:biz().transport, viewer:scoped(MEMBER), scan:clean}), '/context/share', {...SHARE, department:'d3'});
  assert.deepEqual(other.body, {error:'department_not_allowed'});
  assert.equal((await post(api({env:env(project()), transport:biz().transport, viewer:scoped({admin:true, departments:[]}), scan:clean}), '/context/share', SHARE)).body.id, 'new1');
  assert.equal((await post(api({env:env(project()), transport:biz().transport, viewer:scoped({admin:false, departments:[{id:'d1', name:'V', role:{id:'lider'}}]}), scan:clean}), '/context/share', SHARE)).body.id, 'new1');
});

test('a secret found by gitleaks stops the share before Biz is contacted', async () => {
  for (const [code, expected] of [[10, 'secret_detected'], [1, 'secret_scan_failed']]) {
    const f = biz();
    const run = () => { throw Object.assign(Error('gitleaks'), {status:code}); };
    const handler = api({env:env(project()), transport:f.transport, viewer:scoped(MEMBER), scan:(parts, root) => share.scanText(parts, root, run)});
    assert.deepEqual((await post(handler, '/context/share', SHARE)).body, {error:expected});
    assert.equal(f.calls.length, 0);
  }
  const seen = [];
  share.scanText(['a', 'b'], '/root', (command, args, options) => seen.push([command, args.slice(0, 4), options.cwd]));
  assert.deepEqual(seen, [['mise', ['exec', '--', 'gitleaks', 'dir'], '/root']]);
});

test('Biz refusals are definite and any other failure after sending is uncertain and never retried', async () => {
  let creates = 0;
  const denied = code => () => { creates++; return {isError:true, content:[{type:'text', text:`${code}: no`}]}; };
  for (const [create, expected] of [[denied('acceso_denegado'), {error:'refused', code:'acceso_denegado'}], [denied('parece_secreto'), {error:'refused', code:'parece_secreto'}],
    [denied('algo_nuevo'), {error:'uncertain'}], [() => { creates++; return text({}); }, {error:'uncertain'}]]) {
    creates = 0;
    const handler = api({env:env(project()), transport:biz({create}).transport, viewer:scoped(MEMBER), scan:clean});
    assert.deepEqual((await post(handler, '/context/share', SHARE)).body, expected);
    assert.equal(creates, 1);
  }
});

test('an invalid share request is refused as invalid_input', async () => {
  const handler = api({env:env(project()), transport:biz().transport, viewer:scoped(MEMBER), scan:clean});
  for (const bad of [{...SHARE, path:'../x.md'}, {...SHARE, type:'otro'}, {...SHARE, text:' '}, {...SHARE, text:'x'.repeat(4001)}, {...SHARE, title:'x'.repeat(201)}, {...SHARE, department:''}]) {
    assert.deepEqual((await post(handler, '/context/share', bad)).body, {error:'invalid_input'});
  }
  assert.deepEqual((await post(handler, '/context/share', {...SHARE, path:'ventas/nada.md'})).body, {error:'page_not_found'});
});

test('with no per-person access (viewer unknown) the connection scope is the only limit', async () => {
  const result = await post(api({env:env(project()), transport:biz().transport, scan:clean}), '/context/share', SHARE);
  assert.equal(result.body.id, 'new1');
});

test('a Member or Lead can create work whatever level the role gives objectives; read-only people cannot', () => {
  const base = {capabilities:['app:panel'], admin:false, frozen:false};
  const can = role => expandCapabilities({...base, departments:[{id:'d1', name:'V', role:{id:role, levels:{objetivos:1}}}]}).capabilities.includes('action:biz:create-work');
  assert.equal(can('miembro'), true);
  assert.equal(can('lider'), true);
  assert.equal(can('lectura'), false);
});

test('Members, Leads and administrators get the share capability and read-only people do not', () => {
  const base = {capabilities:['app:panel'], admin:false, frozen:false};
  const has = report => expandCapabilities({...base, ...report}).capabilities.includes('action:biz:share-context');
  assert.equal(has({departments:[{id:'d1', name:'V', role:{id:'miembro', levels:{objetivos:2}}}]}), true);
  assert.equal(has({departments:[{id:'d1', name:'V', role:{id:'lider', levels:{objetivos:2}}}]}), true);
  assert.equal(has({admin:true, departments:[]}), true);
  assert.equal(has({departments:[{id:'d1', name:'V', role:{id:'lectura', levels:{objetivos:1}}}]}), false);
});

test('the gateway policy gates the new routes by capability', async () => {
  const policyEnv = {FYSO_WEB_DOMAIN:'project.test', FYSO_BIZ_ACCESS_ORGANIZATION:'acme', FYSO_BIZ_ACCESS_PROJECT:'project-id'};
  const check = async (permissions, route, method = 'GET') => {
    const handler = projectPolicy({env:policyEnv, profiles:{current:() => ({accessToken:'person'})}, access:{capabilities:async () => permissions}});
    const req = {headers:{'remote-user':'ana', 'x-fyso-policy-host':'panel.project.test', 'x-fyso-policy-path':route, 'x-forwarded-method':method}};
    return handler(req, {writeHead:status => ({end:() => status})});
  };
  assert.equal(await check(['app:panel', 'action:biz:read-context'], '/api/ext/biz/notes'), 204);
  assert.equal(await check(['app:panel'], '/api/ext/biz/notes'), 403);
  // The department page (levers, people, bots of a department) is read with the same capability as the context.
  assert.equal(await check(['app:panel', 'action:biz:read-context'], '/api/ext/biz/department'), 204);
  assert.equal(await check(['app:panel'], '/api/ext/biz/department'), 403);
  for (const [route, method] of [['/api/ext/biz/wiki', 'GET'], ['/api/ext/biz/wiki/page', 'GET'], ['/api/ext/biz/context/share', 'POST']]) {
    assert.equal(await check(['app:panel', 'action:biz:share-context'], route, method), 204, route);
    assert.equal(await check(['app:panel', 'action:biz:read-context', 'action:wiki:read'], route, method), 403, route);
  }
});
