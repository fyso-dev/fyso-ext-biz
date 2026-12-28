// What calls for a person who does not have the collaboration open: the menu counter and the desktop app's notices.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {collaborationBiz, fakeOmb, environment, asked, until} = require('./helpers/fake-collaboration.cjs');
const {notices} = require('../extensions/biz/collaboration-notices.cjs');
const {threads} = require('../extensions/biz/collaboration-threads.cjs');
const {listenPrivate, listenLoopback} = require('../extensions/biz/gateway.cjs');
const {offer} = require('../extensions/biz/collaboration-tool.cjs');

const nothing = {borradores: [], respuestas: [], preparadas: []};
let seq = 0;
const event = (tipo, aviso, more = {}) => ({seq: ++seq, id: `e${seq}`, de: 'bruno', tipo, para: aviso === 'directo' ? 'ana' : null, texto: 'reservado', estado: null, aviso, ...more});
const thread = (eventos, more = {}) => ({id: 'h', titulo: 'Precio', sala: true, cerrado: false, leido: 0, silenciado: false, eventos, ...more});
const from = (hilos, local) => notices({yo: {id: 'ana'}, personas: [{id: 'ana', nombre: 'Ana'}, {id: 'bruno', nombre: 'Bruno'}, {id: 'carla', nombre: 'Carla'}], hilos}, {...nothing, ...local});
/** As the desktop app asks: nobody is named, and nothing came through the gateway. */
const avisos = async e => (await e.ask('/avisos')).json();
const pendientes = async e => (await e.get('/estado')).pendientes;

test('what is common goes together by thread, and what is addressed to the person goes one by one', () => {
  seq = 0;
  const read = event('mensaje', 'comun'), one = event('mensaje', 'comun'), question = event('pregunta', 'directo', {estado: 'espera'}), mine = event('mensaje', null, {de: 'ana'}), two = event('mensaje', 'comun', {de: 'carla'});
  const {pendientes, avisos} = from([thread([read, one, question, mine, two], {leido: 1})]);
  assert.equal(pendientes, 3);
  assert.deepEqual(avisos, [
    {clave: question.id, marca: question.id, tipo: 'consulta', hilo: 'h', titulo: 'Precio', persona: 'Bruno', cuantos: 1},
    {clave: 'h', marca: two.id, tipo: 'sala', hilo: 'h', titulo: 'Precio', persona: 'Carla', cuantos: 2}]);
  assert.equal(from([thread([one], {sala: false})]).avisos[0].tipo, 'respuesta');
  assert.equal(from([thread([event('mensaje', 'comun', {de: 'gone'})])]).avisos[0].persona, null);
});

test('each kind of direct event has its own name', () => {
  const kinds = [event('pregunta', 'directo'), event('posta', 'directo'), event('pedido_bot', 'directo'), event('sistema', 'directo', {texto: 'sumada'}),
    ...['posta_aceptada', 'posta_devuelta', 'pregunta_rechazada', 'pedido_rechazado', 'pedido_fallido', 'algo_nuevo'].map(texto => event('sistema', 'directo', {texto}))];
  assert.deepEqual(from([thread(kinds)]).avisos.map(a => a.tipo), ['consulta', 'posta', 'pedido', 'sumada', ...Array(6).fill('resultado')]);
});

test('a muted thread still counts, and notifies only what is addressed to the person', () => {
  const direct = event('pedido_bot', 'directo'), muted = thread([event('mensaje', 'comun'), direct], {silenciado: true});
  assert.deepEqual([from([muted]).pendientes, from([muted]).avisos.map(a => a.clave)], [2, [direct.id]]);
});

test('what waits for the person counts once, read or not, until it is decided or the thread closes', () => {
  const question = event('pregunta', 'directo', {estado: 'espera'}), hilo = thread([question]);
  assert.equal(from([hilo]).pendientes, 1);
  assert.deepEqual(from([{...hilo, leido: question.seq}]), {pendientes: 1, avisos: []});
  assert.equal(from([{...hilo, leido: question.seq, cerrado: true}]).pendientes, 0);
  assert.equal(from([thread([{...question, estado: 'ok'}], {leido: question.seq})]).pendientes, 0);
  assert.equal(from([thread([{...question, para: 'carla', aviso: 'comun'}], {leido: question.seq})]).pendientes, 0);
});

test('what an agent left to review counts while the page still offers it', () => {
  const question = event('pregunta', 'directo', {estado: 'espera'}), hilo = thread([question], {leido: question.seq});
  const local = {borradores: [{id: 'd1', titulo: 'Un borrador', bot: 'Ventas'}, {id: 'd2', titulo: 'Otro', bot: undefined}],
    respuestas: [{evento: 'p1', hilo: 'h', estado: 'lista', en: '1', bot: 'Ventas'}, {evento: 'p2', hilo: 'h', estado: 'trabajando', en: '1', bot: 'Ventas'}],
    preparadas: [{hilo: 'h', estado: 'lista', en: '2', bot: 'Legales'}]};
  const {pendientes, avisos} = from([hilo], local);
  assert.equal(pendientes, 5);
  assert.deepEqual(avisos.map(a => Object.values(a)), [
    ['borrador:d1', 'd1', 'revisar', null, 'Un borrador', 'Ventas', 1], ['borrador:d2', 'd2', 'revisar', null, 'Otro', null, 1],
    ['respuesta:p1', '1', 'revisar', 'h', 'Precio', 'Ventas', 1], ['preparada:h', '2', 'revisar', 'h', 'Precio', 'Legales', 1]]);
  // Answered from another environment, closed, or gone: nothing left to do with them here.
  const later = {...local, borradores: []};
  assert.equal(from([{...hilo, eventos: [{...question, estado: 'ok'}]}], later).avisos.length, 1);
  assert.equal(from([{...hilo, cerrado: true}], later).pendientes, 0);
  assert.equal(from([], later).pendientes, 0);
});

test('reading and muting show at once, and reach Biz as the person', async t => {
  const biz = await collaborationBiz(t), hilo = biz.thread('bruno', ['bruno', 'ana']), e = await environment(t, biz);
  const [first] = [biz.add(hilo, 'bruno', 'mensaje', {texto: 'reservado'}), biz.add(hilo, 'bruno', 'mensaje', {texto: 'reservado'})]; biz.signal();
  await until(async () => await pendientes(e) === 2);
  const before = await avisos(e);
  assert.deepEqual([before.disponible, before.yo, before.pendientes, before.avisos.length, before.avisos[0].cuantos], [true, 'ana', 2, 1, 2]);
  assert.doesNotMatch(JSON.stringify(before), /reservado/);
  assert.equal((await e.get()).hilos[0].nuevos, 2);
  assert.deepEqual(await e.post({accion: 'leer', hilo: hilo.id, hasta: first.seq, de: 'bruno'}), {ok: true});
  assert.deepEqual(biz.routes('leer'), [{hilo: hilo.id, hasta: 1}]);
  assert.deepEqual([await pendientes(e), (await avisos(e)).avisos[0].cuantos, (await e.get()).hilos[0].leido, (await e.get()).hilos[0].nuevos], [1, 1, 1, 1]);
  assert.deepEqual(await e.post({accion: 'silenciar', hilo: hilo.id, si: true}), {ok: true});
  assert.deepEqual([await pendientes(e), (await avisos(e)).avisos, (await e.get()).hilos[0].silenciado], [1, [], true]);
  // Muted is quiet, not hidden: the count and the mark in the list stay.
  assert.equal((await e.get()).hilos[0].nuevos, 1);
  await e.post({accion: 'silenciar', hilo: hilo.id, si: false});
  assert.equal(await pendientes(e), 1);
  // The version never moved, so the thread was read only when it had something new.
  assert.equal(hilo.version, 3);
});

test('what was read in another environment is news for an open page', async () => {
  let leido = 0, reads = 0; const news = [];
  const t = threads({read: async () => ({yo: {id: 'ana'}, personas: [], hilos: [{id: 'h', version: 1, leido, silenciado: false}]}),
    write: async () => { reads++; return {hilos: [{id: 'h', version: 1, eventos: []}]}; }, updated: (_, changed) => news.push(changed)});
  await t.refresh(); await t.refresh(); leido = 4; await t.refresh();
  assert.deepEqual([news, reads, t.snapshot.hilos[0].leido], [[true, false, true], 1, 4]);
});

test('a thread gives no new notice when nothing new came, and a newer mark when it did', async t => {
  const biz = await collaborationBiz(t), hilo = biz.thread('bruno', ['bruno', 'ana']), e = await environment(t, biz);
  biz.add(hilo, 'bruno', 'mensaje'); biz.signal();
  const [one] = await until(async () => { const {avisos: all} = await avisos(e); return all.length && all; });
  await e.post({accion: 'mensaje', id: randomUUID(), hilo: hilo.id, texto: 'x'});
  assert.deepEqual((await avisos(e)).avisos, [one]);
  const next = biz.add(hilo, 'bruno', 'mensaje'); biz.signal();
  await until(async () => (await avisos(e)).avisos[0].cuantos === 2);
  assert.deepEqual([(await avisos(e)).avisos[0].clave, (await avisos(e)).avisos[0].marca], [one.clave, next.id]);
});

test('drafts, answers to review and prepared answers count with the bot that left them', async t => {
  const biz = await collaborationBiz(t), hilo = biz.thread('bruno', ['bruno', 'ana']), e = await environment(t, biz);
  offer(e.env, {bot: 'b1', task: 'k'}).prepare({tipo: 'consulta', para: 'Bruno', titulo: 'Borrador', texto: 'reservado', resumen: 'reservado'});
  offer(e.env).prepare({tipo: 'consulta', para: 'Bruno', titulo: 'Sin agente', texto: 'q', resumen: 'r'});
  assert.deepEqual((await avisos(e)).avisos.map(a => [a.tipo, a.hilo, a.titulo, a.persona]).sort((a, b) => a[2].localeCompare(b[2])), [['revisar', null, 'Borrador', 'Bot de Ana'], ['revisar', null, 'Sin agente', null]]);
  const request = await asked(e, biz, hilo);
  const review = await until(async () => (await avisos(e)).avisos.find(a => a.clave === `respuesta:${request.id}`));
  assert.deepEqual([review.tipo, review.hilo, review.persona, review.cuantos], ['revisar', hilo.id, 'Bot de Ana', 1]);
  const question = biz.add(hilo, 'bruno', 'pregunta', {para: 'ana', estado: 'espera'}); biz.signal();
  await until(async () => (await avisos(e)).avisos.some(a => a.clave === question.id));
  await e.post({accion: 'preparar', hilo: hilo.id});
  const prepared = await until(async () => (await avisos(e)).avisos.find(a => a.clave === `preparada:${hilo.id}`));
  assert.equal(prepared.persona, 'Bot de Ana');
  // Two drafts, the answer to review, the prepared one, the unread request and the question that waits.
  assert.equal(await pendientes(e), 6);
  assert.doesNotMatch(JSON.stringify(await avisos(e)), /reservado|La opción B/);
});

test('the notices are for a direct caller of this machine, also under managed access, and never for the web', async t => {
  const biz = await collaborationBiz(t), hilo = biz.thread('bruno', ['bruno', 'ana']);
  for (const extra of [{}, {FYSO_BIZ_ACCESS_ORGANIZATION: ''}]) {
    const e = await environment(t, biz, 'ana', {env: extra});
    biz.add(hilo, 'bruno', 'mensaje'); biz.signal();
    await until(async () => (await avisos(e)).avisos.length === 1);
    for (const headers of [{'X-Forwarded-For': '127.0.0.1'}, {'X-Forwarded-For': ''}, {'X-Forwarded-For': '10.0.0.1', 'Remote-User': 'ana', 'Remote-Groups': 'acme'}]) {
      const refused = await e.ask('/avisos', {headers});
      assert.deepEqual([refused.status, await refused.text()], [404, '']);
    }
    assert.equal((await e.ask('/avisos', {method: 'POST', body: '{}'})).status, 404);
  }
});

test('the notices answer on the private socket and on the authenticated loopback', async t => {
  const http = require('node:http'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const biz = await collaborationBiz(t), e = await environment(t, biz), token = 'x'.repeat(32);
  biz.add(biz.thread('bruno', ['bruno', 'ana']), 'bruno', 'mensaje'); biz.signal();
  await until(async () => (await avisos(e)).avisos.length === 1);
  const probe = http.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const {port} = probe.address(); await new Promise(resolve => probe.close(resolve));
  const loopback = await listenLoopback(e.handler, `127.0.0.1:${port}`, token);
  t.after(() => { loopback.closeAllConnections(); loopback.close(); });
  const at = `http://127.0.0.1:${port}/colaboracion/avisos`;
  assert.equal((await fetch(at)).status, 401);
  assert.equal((await (await fetch(at, {headers: {'X-Fyso-Ext-Token': token}})).json()).avisos.length, 1);
  assert.equal((await fetch(at, {headers: {'X-Fyso-Ext-Token': token, 'X-Forwarded-For': '127.0.0.1'}})).status, 404);
  if (process.platform === 'win32') return;
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'biz-s-')), 's');
  const signals = ['SIGTERM', 'SIGINT'].map(name => [name, process.listeners(name)]);
  const socket = await listenPrivate(e.handler, socketPath);
  t.after(() => { socket.close(); for (const [name, before] of signals) for (const listener of process.listeners(name)) if (!before.includes(listener)) process.off(name, listener); });
  const body = await new Promise((resolve, reject) => http.get({socketPath, path: '/colaboracion/avisos', agent: false}, res => { let text = ''; res.on('data', part => { text += part; }).on('end', () => resolve(text)); }).on('error', reject));
  assert.equal(JSON.parse(body).avisos.length, 1);
});

test('nobody else counts what calls for this person, and nothing calls without a connection', async t => {
  const none = {disponible: false, yo: null, pendientes: 0, avisos: []};
  const biz = await collaborationBiz(t), hilo = biz.thread('bruno', ['bruno', 'ana']), e = await environment(t, biz);
  biz.add(hilo, 'bruno', 'mensaje'); biz.signal();
  await until(async () => await pendientes(e) === 1);
  assert.deepEqual(await e.get('/estado', 'bruno'), {disponible: false, pendientes: 0});
  // Out of reach, what was last read still calls.
  biz.mode = 503; biz.cut();
  await until(async () => (await e.get()).aviso);
  assert.equal((await avisos(e)).avisos.length, 1);
  // The sign-in ended: the page keeps the threads and says so, and nothing calls. No longer a member: nothing is kept.
  biz.mode = 401; biz.code = 'reauthorize_required';
  await e.get();
  await until(async () => (await e.get()).aviso === 'reauthorize_required');
  assert.deepEqual(await avisos(e), none);
  assert.equal(await pendientes(e), 1);
  biz.mode = 403; biz.code = 'forbidden';
  await until(async () => (await e.get()).error === 'forbidden');
  assert.deepEqual(await avisos(e), none);
  biz.mode = 'up';
  await until(async () => (await e.get()).hilos && (await avisos(e)).avisos.length === 1);
  // Another person's sign-in: nothing of the previous one, even before Biz can be read.
  e.grant = {oauth: true, token: 'carla'};
  assert.deepEqual(await avisos(e), none);
  assert.equal(await pendientes(e), 0);
  e.grant = null; biz.mode = 'up';
  await until(async () => !(await e.get('/estado')).disponible);
  assert.deepEqual(await avisos(e), none);
});

test('asking for the counter or the notices never makes Biz be read', async t => {
  const biz = await collaborationBiz(t); biz.mode = 'older';
  const e = await environment(t, biz);
  await until(() => biz.connections > 1);
  const before = biz.calls.length;
  for (let i = 0; i < 5; i++) { await avisos(e); await e.get('/estado'); }
  assert.equal(biz.calls.length, before);
});

test('a frozen project is read as always, and simply does not mark', async t => {
  let frozen = false;
  const biz = await collaborationBiz(t), hilo = biz.thread('bruno', ['bruno', 'ana']), e = await environment(t, biz, 'ana', {frozen: () => frozen});
  biz.add(hilo, 'bruno', 'mensaje', {texto: 'hola'}); biz.signal();
  await until(async () => await pendientes(e) === 1);
  frozen = true;
  assert.deepEqual(await e.post({accion: 'leer', hilo: hilo.id, hasta: 1}), {error: 'project_frozen'});
  assert.equal((await e.get(`?hilo=${hilo.id}`)).hilos[0].eventos[0].texto, 'hola');
  assert.deepEqual([biz.routes('leer'), await pendientes(e), (await avisos(e)).avisos.length], [[], 1, 1]);
});

test('a Biz that does not say what is read has no unread count and no errors, and gets them when it is updated', async t => {
  const biz = await collaborationBiz(t); biz.informs = false;
  const hilo = biz.thread('bruno', ['bruno', 'ana']), e = await environment(t, biz);
  biz.add(hilo, 'bruno', 'mensaje'); biz.add(hilo, 'bruno', 'posta', {para: 'ana', estado: 'espera'}); biz.signal();
  const page = await until(async () => { const p = await e.get(); return p.hilos[0]?.eventos.length === 2 && p; });
  assert.deepEqual([page.hilos[0].nuevos, 'leido' in page.hilos[0]], [0, false]);
  // What waits for the person was known before too.
  assert.deepEqual([await pendientes(e), (await avisos(e)).avisos], [1, []]);
  // The same versions: the threads already read are read again for what was missing.
  biz.informs = true; biz.signal();
  await until(async () => (await avisos(e)).avisos.length === 2);
  assert.equal(await pendientes(e), 2);
});
