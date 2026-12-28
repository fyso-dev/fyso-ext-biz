'use strict';
// A Biz with only `/collab/*`, in memory and behind real HTTP, as the extension sees it, plus an OpenMausBot that records
// what it was asked. Whoever calls is the person named by the token (`Bearer <person id>`). `biz.informs = false` is a Biz
// from before `leido`, `silenciado` and `aviso`.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const {collaboration} = require('../../extensions/biz/collaboration.cjs');
const {client} = require('../../extensions/biz/collaboration-client.cjs');
const {bots} = require('../../extensions/biz/collaboration-bot.cjs');
const {folder} = require('../../extensions/biz/collaboration-store.cjs');
const {offer, PREPARE, READ} = require('../../extensions/biz/collaboration-tool.cjs');
const {panelHandler} = require('../../extensions/biz/gateway.cjs');

const LEASE = 15 * 60 * 1000;

async function collaborationBiz(t, {people = {ana: 'Ana', bruno: 'Bruno', carla: 'Carla'}} = {}) {
  const biz = {threads: new Map(), registered: new Map(), calls: [], streams: new Set(), mode: 'up', streamMode: 'up', connections: 0, held: null, informs: true};
  const head = (h, yo) => ({id: h.id, titulo: h.titulo, sala: h.sala, responsable: h.responsable, cerrado: h.cerrado, personas: h.personas, version: h.version, ultimo: h.eventos.length, actualizado: new Date().toISOString(),
    ...(biz.informs && {leido: h.leido[yo] ?? 0, silenciado: h.silenciado.has(yo)})});
  const aviso = (e, yo) => e.de === yo ? null : e.para === yo ? 'directo' : e.tipo === 'sistema' ? null : 'comun';
  const mine = yo => [...biz.threads.values()].filter(h => h.personas.includes(yo));
  biz.signal = () => { for (const res of biz.streams) res.write('event: cambio\ndata: {}\n\n'); };
  biz.add = (hilo, de, tipo, more = {}) => {
    const event = {seq: hilo.eventos.length + 1, id: randomUUID(), de, tipo, texto: '', resumen: null, bot: null, para: null, estado: null, responde_a: null, decision: false, en: new Date().toISOString(), ...more};
    hilo.eventos.push(event); hilo.version++;
    return event;
  };
  biz.thread = (de, personas, more = {}) => {
    const hilo = {id: randomUUID(), titulo: 'Precio nuevo', sala: true, responsable: de, cerrado: false, personas, version: 1, eventos: [], leido: {}, silenciado: new Set(), ...more};
    biz.threads.set(hilo.id, hilo);
    return hilo;
  };
  const eventOf = id => { for (const hilo of biz.threads.values()) { const e = hilo.eventos.find(e => e.id === id); if (e) return [hilo, e]; } throw 'not_found'; };
  const memberOf = (yo, id) => { const hilo = biz.threads.get(id); if (!biz.informs || !hilo?.personas.includes(yo)) throw 'not_found'; return hilo; };
  const actions = {
    conectar(yo, {bot}) { biz.registered.set(yo, bot); return {ok: true}; },
    hilos(yo, {ids}) { return {hilos: ids.map(id => biz.threads.get(id)).filter(h => h?.personas.includes(yo)).map(h => ({...head(h, yo), eventos: h.eventos.map(e => biz.informs ? {...e, aviso: aviso(e, yo)} : e)}))}; },
    hilo(yo, d) {
      if (!d.para?.length) throw 'invalid_input';
      if (biz.threads.has(d.id)) return {id: d.id};
      const hilo = biz.thread(yo, [yo, ...d.para], {id: d.id, titulo: d.titulo, sala: d.tipo === 'sala'});
      biz.add(hilo, yo, {consulta: 'pregunta', posta: 'posta', sala: 'mensaje'}[d.tipo], {texto: d.texto, resumen: d.resumen ?? null, ...(d.tipo !== 'sala' && {para: d.para[0], estado: 'espera'})});
      return {id: d.id};
    },
    mensaje(yo, d) {
      const hilo = biz.threads.get(d.hilo);
      if (!hilo?.personas.includes(yo)) throw 'not_found';
      if (hilo.eventos.some(e => e.id === d.id)) return {ok: true};
      if (hilo.cerrado) throw 'hilo_cerrado';
      if (d.responde_a) {
        const [, asked] = eventOf(d.responde_a);
        if (!d.bot) throw 'invalid_input';
        if (asked.para !== yo || !['ok', 'tomado'].includes(asked.estado)) throw 'pedido_no_disponible';
        asked.estado = 'hecho';
      } else { const question = hilo.eventos.find(e => e.tipo === 'pregunta' && e.para === yo && e.estado === 'espera'); if (question) question.estado = 'ok'; }
      biz.add(hilo, yo, 'mensaje', {id: d.id, texto: d.texto, responde_a: d.responde_a ?? null, bot: d.responde_a ? d.bot : null});
      return {ok: true};
    },
    'pedido-bot'(yo, d) { biz.add(biz.threads.get(d.hilo), yo, 'pedido_bot', {id: d.id, texto: d.texto, para: d.para, estado: d.para === yo ? 'ok' : 'espera'}); return {ok: true}; },
    resolver(yo, d) {
      const [hilo, e] = eventOf(d.evento);
      if (e.para !== yo || e.estado !== 'espera') throw 'pedido_no_disponible';
      e.estado = d.ok ? 'ok' : 'no'; hilo.version++;
      if (d.ok && e.tipo === 'posta') hilo.responsable = yo;
      return {ok: true};
    },
    tomar(yo, d) {
      const [hilo, e] = eventOf(d.evento);
      if (e.para !== yo || !['ok', 'tomado'].includes(e.estado) || (e.estado === 'tomado' && e.entorno !== d.entorno && Date.now() - e.at < LEASE)) return {tomado: false};
      Object.assign(e, {estado: 'tomado', entorno: d.entorno, at: Date.now()}); hilo.version++;
      return {tomado: true};
    },
    fallar(yo, d) {
      const [hilo, e] = eventOf(d.evento);
      if (e.para !== yo || !['ok', 'tomado'].includes(e.estado) || (e.estado === 'tomado' && e.entorno !== d.entorno && Date.now() - e.at < LEASE)) throw 'pedido_no_disponible';
      e.estado = 'fallido'; biz.add(hilo, yo, 'sistema', {texto: 'pedido_fallido', para: e.de});
      return {ok: true};
    },
    decision(yo, d) { const [hilo, e] = eventOf(d.evento); e.decision = d.si; hilo.version++; return {ok: true}; },
    sumar(yo, d) { const h = biz.threads.get(d.hilo); h.leido[d.persona] = h.eventos.length; h.personas.push(d.persona); h.sala = true; biz.add(h, yo, 'sistema', {texto: 'sumada', para: d.persona}); return {ok: true}; },
    cerrar(yo, d) { const h = biz.threads.get(d.hilo); if (h.responsable !== yo) throw 'no_sos_responsable'; h.cerrado = true; h.version++; return {ok: true}; },
    leer(yo, d) { const h = memberOf(yo, d.hilo); h.leido[yo] = Math.max(h.leido[yo] ?? 0, Math.min(d.hasta, h.eventos.length)); return {ok: true}; },
    silenciar(yo, d) { memberOf(yo, d.hilo).silenciado[d.si ? 'add' : 'delete'](yo); return {ok: true}; },
    borrar(yo, d) { biz.threads.delete(d.hilo); return {ok: true}; },
  };
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(body));
    const yo = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1], route = req.url.replace('/collab/', '');
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    if (route === 'eventos') biz.connections++; else biz.calls.push({yo, route, body});
    if (biz.mode === 'older') return reply(404, {error: 'not_found'});
    if (biz.mode === 'login') return res.writeHead(307, {Location: '/login'}).end();
    if (typeof biz.mode === 'number') return reply(biz.mode, {error: biz.code});
    if (route === 'eventos') {
      if (biz.streamMode !== 'up') return reply(503, {error: 'unavailable'});
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'}); res.write('event: cambio\ndata: {}\n\n');
      biz.streams.add(res); res.on('close', () => biz.streams.delete(res)); return;
    }
    if (route === 'estado') return reply(200, {yo: {id: yo, nombre: people[yo]}, personas: Object.entries(people).map(([id, nombre]) => ({id, nombre, conectada: biz.registered.has(id), bot: biz.registered.get(id) ?? false})), hilos: mine(yo).map(h => head(h, yo))});
    if (biz.held?.route === route) await biz.held.until;
    try { const result = actions[route](yo, body); if (!['hilos', 'leer', 'silenciar'].includes(route)) biz.signal(); reply(200, result); } catch (code) {
      if (typeof code !== 'string') throw code;
      reply(code === 'not_found' ? 404 : code === 'invalid_input' ? 400 : 409, {error: code});
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  biz.url = `http://127.0.0.1:${server.address().port}`;
  biz.routes = (route, yo) => biz.calls.filter(c => c.route === route && (!yo || c.yo === yo)).map(c => c.body);
  biz.cut = () => { for (const res of biz.streams) res.destroy(); };
  t.after(() => { server.closeAllConnections(); server.close(); });
  return biz;
}

/** The project's OpenMausBot. `answer` is what a job answers: a text, or a function that may wait or throw. */
function fakeOmb({bots = [{id: 'b1', name: 'Bot de Ana'}], answer = 'La opción B.'} = {}) {
  const omb = {bots, answer, runs: [], tasks: [], down: false, received: new Set()};
  omb.exec = async (args, {input}) => {
    if (omb.down) throw Error('bot_unavailable');
    if (args[0] === 'bots') return {bots: omb.bots?.map(b => ({...b, tasks: omb.tasks.filter(task => task.bot === b.id)}))};
    const option = name => args[args.indexOf(name) + 1], run = {bot: option('--bot'), sendId: option('--send-id'), wait: option('--wait'), prompt: input,
      ...(args.includes('--task') && {task: option('--task')}), ...(args.includes('--title') && {title: option('--title')})};
    if (run.task && omb.received.has(`${run.task}:${run.sendId}`)) return {threadId: run.task};
    omb.runs.push(run);
    if (run.task) omb.received.add(`${run.task}:${run.sendId}`);
    const threadId = run.task ?? `t${omb.runs.length}`;
    if (!run.task) omb.tasks.push({bot: run.bot, taskId: threadId, title: run.title, createdAt: omb.runs.length});
    if (run.wait === 'none') { if (omb.tell) await omb.tell(run); return {threadId}; }
    const text = typeof omb.answer === 'function' ? await omb.answer(run) : omb.answer;
    return {threadId, reply: {text}};
  };
  return omb;
}

async function until(check, what = 'condition') {
  for (let i = 0; i < 400; i++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(`timed out waiting for ${what}`);
}

/** One environment of `person`. `restart()` is the same folder with a new gateway. */
async function environment(t, biz, person = 'ana', {omb = fakeOmb(), data = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-colab-')), frozen, logs = [], env: extra} = {}) {
  const env = {FYSO_DATA: data, FYSO_BIZ_URL: biz.url, FYSO_BIZ_ACCESS_ORGANIZATION: 'acme', FYSO_OMB_PORT: '6111', ...extra};
  const e = {env, omb, logs, person, grant: {oauth: true, token: person}};
  const credential = async () => { if (!e.grant) throw Error('not_connected'); return e.grant; };
  e.biz = client({env, credential, connection: () => e.grant?.token ?? null, check: 20});
  const open = () => {
    const c = collaboration({env, biz: e.biz, bots: bots({env, exec: omb.exec}),
      frozen: () => frozen?.() ?? false, log: line => logs.push(line), retry: 20, listen: {sleep: (ms, signal) => new Promise(resolve => { const timer = setTimeout(resolve, 10); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, {once: true}); })}});
    e.handler = panelHandler({collaboration: c, profiles: {handle: async () => false}, api: (_req, res) => res.writeHead(404).end()});
    const server = http.createServer(e.handler);
    e.close = () => { c.stop(); server.closeAllConnections(); server.close(); };
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => { e.url = `http://127.0.0.1:${server.address().port}`; e.c = c; c.start(); resolve(); }));
  };
  const headers = as => ({'Content-Type': 'application/json', 'Remote-User': as, 'Remote-Groups': 'acme'});
  const ask = e.ask = (route, init) => fetch(`${e.url}/colaboracion${route}`, init);
  e.get = async (route = '', as = person) => (await ask(route, {headers: headers(as)})).json();
  e.post = async (body, as = person) => (await ask('', {method: 'POST', headers: headers(as), body: typeof body === 'string' ? body : JSON.stringify(body)})).json();
  e.stream = (as = person) => ask('/eventos', {headers: headers(as)});
  e.restart = async () => { e.close(); await open(); };
  e.stored = name => JSON.parse(fs.readFileSync(path.join(folder(env), name), 'utf8'));
  t.after(() => e.close());
  await open();
  await until(() => biz.registered.has(person) || !e.grant || biz.mode !== 'up', 'registration');
  return e;
}
/** A request to Ana's bot that she allowed in `e` (her own needs no permission), with the bot she chose. */
async function asked(e, biz, hilo, {de = 'bruno', bot} = {}) {
  const own = de === e.person, request = own ? {id: randomUUID()} : biz.add(hilo, de, 'pedido_bot', {texto: '¿Qué opción conviene?', para: e.person, estado: 'espera'});
  if (!own) { biz.signal(); await until(async () => (await e.get(`?hilo=${hilo.id}`)).hilos?.some(h => h.eventos.some(x => x.id === request.id)), 'the request'); }
  assert.deepEqual(await e.post(own ? {accion: 'pedido-bot', id: request.id, hilo: hilo.id, para: e.person, texto: 'Resumí', bot} : {accion: 'resolver', evento: request.id, ok: true, bot}), {ok: true});
  return own ? hilo.eventos.find(x => x.id === request.id) : request;
}

/** The bots' tools as the MCP process of a conversation has them. */
const tools = (e, origin = null) => ({
  prepare: args => offer(e.env, origin, e.biz).call(PREPARE, args),
  read: args => offer(e.env, origin, e.biz).call(READ, args),
});

module.exports = {tools, collaborationBiz, fakeOmb, environment, asked, until};
