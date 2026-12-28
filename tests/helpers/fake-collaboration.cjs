'use strict';
// A Biz with only `/collab/*`, in memory and behind real HTTP, as the extension sees it, plus an OpenMausBot that records
// what it was asked. Whoever calls is the person named by the token (`Bearer <person id>`).
const http = require('node:http');
const {randomUUID} = require('node:crypto');

const LEASE = 15 * 60 * 1000;

async function collaborationBiz(t, {people = {ana: 'Ana', bruno: 'Bruno', carla: 'Carla'}} = {}) {
  const biz = {threads: new Map(), registered: new Map(), calls: [], streams: new Set(), mode: 'up', streamMode: 'up', connections: 0, held: null};
  const head = h => ({id: h.id, titulo: h.titulo, sala: h.sala, responsable: h.responsable, cerrado: h.cerrado, personas: h.personas, version: h.version, ultimo: h.eventos.length, actualizado: new Date().toISOString()});
  const mine = yo => [...biz.threads.values()].filter(h => h.personas.includes(yo));
  biz.signal = () => { for (const res of biz.streams) res.write('event: cambio\ndata: {}\n\n'); };
  biz.add = (hilo, de, tipo, more = {}) => {
    const event = {seq: hilo.eventos.length + 1, id: randomUUID(), de, tipo, texto: '', resumen: null, bot: null, para: null, estado: null, responde_a: null, decision: false, en: new Date().toISOString(), ...more};
    hilo.eventos.push(event); hilo.version++;
    return event;
  };
  biz.thread = (de, personas, more = {}) => {
    const hilo = {id: randomUUID(), titulo: 'Precio nuevo', sala: true, responsable: de, cerrado: false, personas, version: 1, eventos: [], ...more};
    biz.threads.set(hilo.id, hilo);
    return hilo;
  };
  const eventOf = id => { for (const hilo of biz.threads.values()) { const e = hilo.eventos.find(e => e.id === id); if (e) return [hilo, e]; } throw 'not_found'; };
  const actions = {
    conectar(yo, {bot}) { biz.registered.set(yo, bot); return {ok: true}; },
    hilos(yo, {ids}) { return {hilos: ids.map(id => biz.threads.get(id)).filter(h => h?.personas.includes(yo)).map(h => ({...head(h), eventos: h.eventos}))}; },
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
        if (asked.para !== yo || !['ok', 'tomado'].includes(asked.estado)) throw 'pedido_no_disponible';
        asked.estado = 'hecho';
      } else { const question = hilo.eventos.find(e => e.tipo === 'pregunta' && e.para === yo && e.estado === 'espera'); if (question) question.estado = 'ok'; }
      biz.add(hilo, yo, 'mensaje', {id: d.id, texto: d.texto, responde_a: d.responde_a ?? null, bot: d.responde_a ? biz.registered.get(yo) : null});
      return {ok: true};
    },
    'pedido-bot'(yo, d) { biz.add(biz.threads.get(d.hilo), yo, 'pedido_bot', {id: d.id, texto: d.texto, para: d.para, bot: biz.registered.get(d.para) ?? 'Bot', estado: d.para === yo ? 'ok' : 'espera'}); return {ok: true}; },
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
      e.estado = 'fallido'; biz.add(hilo, yo, 'sistema', {texto: 'pedido_fallido'});
      return {ok: true};
    },
    decision(yo, d) { const [hilo, e] = eventOf(d.evento); e.decision = d.si; hilo.version++; return {ok: true}; },
    sumar(yo, d) { const h = biz.threads.get(d.hilo); h.personas.push(d.persona); h.sala = true; biz.add(h, yo, 'sistema', {texto: 'sumada', para: d.persona}); return {ok: true}; },
    cerrar(yo, d) { const h = biz.threads.get(d.hilo); if (h.responsable !== yo) throw 'no_sos_responsable'; h.cerrado = true; h.version++; return {ok: true}; },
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
    if (route === 'estado') return reply(200, {yo: {id: yo, nombre: people[yo]}, personas: Object.entries(people).map(([id, nombre]) => ({id, nombre, conectada: biz.registered.has(id), bot: biz.registered.get(id) ?? null})), hilos: mine(yo).map(head)});
    if (biz.held?.route === route) await biz.held.until;
    try { const result = actions[route](yo, body); if (route !== 'hilos') biz.signal(); reply(200, result); } catch (code) {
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
function fakeOmb({bots = [{id: 'b0', name: 'Otro'}, {id: 'b1', name: 'Bot de Ana'}], answer = 'La opción B.'} = {}) {
  const omb = {bots, answer, runs: [], down: false, received: new Set()};
  omb.exec = async (args, {input}) => {
    if (omb.down) throw Error('bot_unavailable');
    if (args[0] === 'bots') return {bots: omb.bots};
    const option = name => args[args.indexOf(name) + 1], run = {bot: option('--bot'), sendId: option('--send-id'), wait: option('--wait'), prompt: input,
      ...(args.includes('--task') && {task: option('--task')}), ...(args.includes('--title') && {title: option('--title')})};
    if (run.task && omb.received.has(`${run.task}:${run.sendId}`)) return {threadId: run.task};
    omb.runs.push(run);
    if (run.task) omb.received.add(`${run.task}:${run.sendId}`);
    if (run.wait === 'none') { if (omb.tell) await omb.tell(run); return {threadId: run.task ?? `t${omb.runs.length}`}; }
    const text = typeof omb.answer === 'function' ? await omb.answer(run) : omb.answer;
    return {reply: {text}};
  };
  return omb;
}

module.exports = {collaborationBiz, fakeOmb};
