// The panel API of the collaboration: `/colaboracion` on the extension's private socket. The browser never talks to Biz,
// and only the person this environment is connected as gets anything. `/colaboracion/avisos` is the exception: it is for the
// desktop app of this machine's owner and never answers what came through the web gateway.
const {randomUUID} = require('node:crypto');
const {bizManaged, bizIdentity} = require('./web-identity.cjs');
const {REFUSALS} = require('./collaboration-client.cjs');
const {UUID, availability} = require('./collaboration-store.cjs');
const {notices, unread} = require('./collaboration-notices.cjs');
const {conversation} = require('./collaboration-bot.cjs');
const prompts = require('./collaboration-prompts.cjs');

const MAX_BODY = 100 * 1024, MAX_STREAMS = 20;
const STREAM_FOR = 15 * 60 * 1000, HEARTBEAT = 25 * 1000, DRAFTS_EVERY = 2000;
/** What the page may write to Biz as the person, field by field: signing as a bot is not one of them. */
const WRITES = {
  hilo: ['id', 'tipo', 'para', 'titulo', 'texto', 'resumen'], mensaje: ['id', 'hilo', 'texto'], 'pedido-bot': ['id', 'hilo', 'para', 'texto'],
  posta: ['id', 'hilo', 'para', 'texto', 'resumen'], resolver: ['evento', 'ok'], decision: ['evento', 'si'], sumar: ['hilo', 'persona'],
  cerrar: ['hilo'], reabrir: ['hilo'], borrar: ['hilo'], leer: ['hilo', 'hasta'], silenciar: ['hilo', 'si'],
};
const MAX_CONVERSATIONS = 30;
/** How this extension titles the conversations it opens to answer or draft in a thread. */
const OF_THREADS = /^(?:Colaboración|Borrador): /;
const NOTHING = {disponible: false, yo: null, pendientes: 0, avisos: []};
const SAID = new Set([...REFUSALS, 'environment_of_another', 'not_connected', 'unsupported', 'unavailable', 'reauthorize_required', 'forbidden', 'bot_unavailable', 'elegir_bot', 'project_frozen']);
const said = error => SAID.has(error.message) ? error.message : 'operation_failed';

function panel({env, threads, store, bots, worker, write, frozen = () => false}) {
  const streams = new Set();
  let watching = null, names = '';

  function nudge() { for (const res of streams) res.write('event: cambio\ndata: {}\n\n'); }
  /** Drafts are written by the bots' own processes: look for them while a page is open. */
  function watch() {
    if (watching || !streams.size) return;
    names = store.draftNames().join();
    watching = setInterval(() => {
      let now; try { now = store.draftNames().join(); } catch { return; }
      if (now !== names) { names = now; nudge(); }
    }, DRAFTS_EVERY);
    watching.unref();
  }

  const mine = (req, yo) => !bizManaged(env) || (Boolean(yo) && bizIdentity(env, req.headers)?.subject === yo);
  async function current(req) {
    if (!threads.snapshot || threads.stale()) await threads.refresh();
    const {snapshot} = threads;
    if (!snapshot || threads.stale()) throw Error(threads.failure ?? 'unavailable');
    if (!mine(req, snapshot.yo.id)) throw Error('environment_of_another');
    return snapshot;
  }
  const threadOf = (snapshot, id) => {
    const hilo = snapshot.hilos.find(h => h.id === id);
    if (!hilo) throw Error('not_found');
    return hilo;
  };

  /** Enough of a thread to list it: who wrote last and what waits for somebody, without what was said. */
  function outline(hilo, yo) {
    const {eventos} = hilo, kept = new Set([eventos[0], eventos.findLast(e => e.de !== yo), eventos.at(-1)]);
    return {...hilo, eventos: eventos.filter(e => kept.has(e) || e.estado === 'espera').map(e => ({...e, texto: '', resumen: null}))};
  }
  /** The bot this person last used in each thread: chosen for something of it, or the one that prepared it. */
  function lastUsed(hilos) {
    const used = Object.fromEntries(hilos.flatMap(({id}) => store.origins.get(id) ? [[id, store.origins.get(id).bot]] : []));
    for (const [, {hilo, bot}] of store.chosen.entries().sort(([, a], [, b]) => a.en.localeCompare(b.en))) used[hilo] = bot.id;
    return used;
  }
  /** The bots known now; a page that came before a new one hears about it. */
  function listed() {
    const before = JSON.stringify(bots.known);
    bots.list().then(all => { if (JSON.stringify(all) !== before) nudge(); }).catch(() => {});
    return bots.known.map(({id, name}) => ({id, nombre: name}));
  }
  /** The conversations the person may join a thread to, newest first: not the ones only for answering or drafting in a thread. */
  function conversations() {
    const inThreads = new Set(store.mentions.entries().map(([, {task}]) => task));
    return bots.known.flatMap(({id, conversations: all = []}) => all.filter(c => !inThreads.has(c.id) && !OF_THREADS.test(c.title)).map(c => ({bot: id, task: c.id, titulo: c.title, activa: c.active, en: c.at})))
      .sort((a, b) => b.en - a.en).filter((c, i) => i < MAX_CONVERSATIONS || c.activa);
  }
  /** By thread, the conversation it is joined to. */
  const joined = hilos => Object.fromEntries(hilos.flatMap(({id}) => { const at = store.origins.get(id); return at ? [[id, {bot: at.bot, task: at.task}]] : []; }));
  /** The bot of each request this person allowed or made, by name. */
  const chosenFor = hilo => Object.fromEntries((hilo?.eventos ?? []).flatMap(e => { const chosen = e.tipo === 'pedido_bot' && store.chosen.get(e.id); return chosen ? [[e.id, chosen.bot.name]] : []; }));
  /** What waits to be used as the person's next message: the answer they asked for, or a reply a bot drafted from its conversation. */
  const replies = drafts => [...store.prepared.entries().map(([hilo, {estado, texto, en}]) => ({hilo, estado, texto, en})),
    ...drafts.filter(d => d.tipo === 'respuesta').map(({id, hilo, texto, en}) => ({hilo, estado: 'lista', texto, en, borrador: id}))]
    .sort((a, b) => a.en.localeCompare(b.en)).filter((reply, i, all) => !all.slice(i + 1).some(later => later.hilo === reply.hilo));
  /** What the page shows, with the content of the one thread it has open. */
  const page = (snapshot, abierto, drafts = store.drafts()) => ({...snapshot, abierto, bots: listed(), conversaciones: conversations(), usados: lastUsed(snapshot.hilos),
    unidos: joined(snapshot.hilos), pedidos: chosenFor(snapshot.hilos.find(h => h.id === abierto)),
    hilos: snapshot.hilos.map(h => ({...(h.id === abierto ? h : outline(h, snapshot.yo.id)), nuevos: unread(h).length})),
    // The last threads read, while Biz does not answer.
    ...(threads.failure && {aviso: threads.failure}),
    borradores: drafts.filter(d => d.tipo !== 'respuesta').map(({origen, ...draft}) => ({...draft, conversacion: conversation(origen)})),
    respuestas: store.answers.entries().map(([evento, {hilo, estado, texto, bot}]) => ({evento, hilo, estado, bot: bot.name, ...(estado === 'lista' && {texto})})),
    preparadas: replies(drafts)});

  /** What calls for the person, from the last threads read: whoever asks again and again never makes Biz be read. */
  function calls() {
    const {snapshot} = threads;
    if (!snapshot || threads.stale()) return NOTHING;
    return {disponible: true, yo: snapshot.yo.id, ...notices(snapshot, {
      borradores: store.drafts().map(({id, titulo, hilo, origen}) => ({id, titulo, hilo, bot: bots.known.find(b => b.id === origen?.bot)?.name})),
      respuestas: store.answers.entries().map(([evento, {hilo, estado, bot, en}]) => ({evento, hilo, estado, en, bot: bot.name})),
      preparadas: store.prepared.entries().map(([hilo, {estado, en}]) => ({hilo, estado, en, bot: store.chosen.get(hilo)?.bot.name}))})};
  }

  /** The bot writes the person's answer; it waits here until they use it, however long the page stays closed. */
  function prepare(snapshot, hilo, bot) {
    if (store.prepared.get(hilo.id)?.estado === 'preparando') return;
    store.prepared.set(hilo.id, {estado: 'preparando'});
    bots.ask({bot, kind: 'Borrador', title: hilo.titulo, prompt: prompts.drafted(snapshot, hilo), sendId: `colab_${randomUUID()}`})
      .then(({text}) => ({estado: 'lista', texto: text}), () => ({estado: 'fallida'}))
      .then(result => { if (store.prepared.get(hilo.id)) store.prepared.set(hilo.id, result); nudge(); })
      .catch(() => console.error('Fyso Biz collaboration: prepared answer not saved'));
  }

  /** Kept before Biz hears of it: the request may come back as ready before that call returns. */
  async function choose(event, hilo, id) {
    const bot = await bots.pick(id);
    store.chosen.set(event, {hilo, bot});
    return bot.id;
  }
  const eventOf = (snapshot, id) => {
    const hilo = snapshot.hilos.find(h => h.eventos.some(e => e.id === id));
    return {hilo, event: hilo?.eventos.find(e => e.id === id)};
  };

  const actions = {
    descartar(snapshot, {borrador}) { store.dropDraft(borrador); return {ok: true}; },
    async preparar(snapshot, {hilo, bot}) { const thread = threadOf(snapshot, hilo); prepare(snapshot, thread, await choose(hilo, hilo, bot)); return {ok: true}; },
    async publicar(snapshot, {evento, texto}) {
      if (typeof texto !== 'string' || !texto.trim() || texto.length > 8000) throw Error('invalid_input');
      await worker.review(evento, texto.trim()); return {ok: true};
    },
    async 'no-publicar'(snapshot, {evento}) { await worker.review(evento, null); return {ok: true}; },
    /** A request another environment of this person took: nobody will answer it. */
    async soltar(snapshot, {evento}) { return write('fallar', {evento, entorno: store.environment}); },
    async retomar(snapshot, {evento, bot}) {
      const chosen = await bots.pick(bot);
      await worker.retake(evento, chosen);
      store.chosen.set(evento, {hilo: eventOf(snapshot, evento).hilo.id, bot: chosen});
      return {ok: true};
    },
    /** Mentioning one's own bot is also allowing it. */
    async 'pedido-bot'(snapshot, data) {
      if (data.para === snapshot.yo.id && UUID.test(data.id ?? '')) await choose(data.id, threadOf(snapshot, data.hilo).id, data.bot);
      return send('pedido-bot', data);
    },
    async hilo(snapshot, data) {
      const draft = data.borrador && store.drafts().find(d => d.id === data.borrador);
      // The conversation the person chose; the one that prepared it if the page did not say.
      const at = conversation(data.conversacion === undefined ? draft?.origen : data.conversacion);
      if (!at && data.conversacion) throw Error('invalid_input');
      // Kept before sending: an answer may arrive before this call returns.
      if (at && UUID.test(data.id ?? '')) store.origins.set(data.id, {...at, seq: 0});
      const result = await send('hilo', data);
      if (draft) store.dropDraft(draft.id);
      return result;
    },
    async mensaje(snapshot, data) {
      const result = await send('mensaje', data);
      store.prepared.set(data.hilo, null);
      if (data.borrador) store.dropReplies(data.hilo);
      return result;
    },
    /** Follow a thread in a conversation: one there is, or a new one with `bot`. It learns what was said so far. */
    async unir(snapshot, data) {
      const hilo = threadOf(snapshot, data.hilo), job = {prompt: prompts.joined(snapshot, hilo), sendId: `colab_${randomUUID()}`};
      let at = conversation(data);
      if (at) await bots.tell(at, job);
      else {
        if (data.task !== undefined) throw Error('invalid_input');
        const bot = await bots.pick(data.bot);
        at = conversation({bot: bot.id, task: await bots.open({bot: bot.id, kind: 'Seguimiento', title: hilo.titulo, ...job})});
        if (!at) throw Error('bot_unavailable');
      }
      store.origins.set(hilo.id, {...at, seq: hilo.eventos.at(-1).seq});
      return {ok: true};
    },
    async separar(snapshot, {hilo}) { store.origins.set(threadOf(snapshot, hilo).id, null); return {ok: true}; },
    async resolver(snapshot, data) {
      const {hilo, event} = eventOf(snapshot, data.evento), yes = data.ok === true;
      if (yes && event?.tipo === 'pedido_bot' && event.para === snapshot.yo.id) await choose(event.id, hilo.id, data.bot);
      // A hand-over is accepted even while the bots do not answer, but never by one the person did not choose.
      const next = yes && event?.tipo === 'posta' ? await choose(event.id, hilo.id, data.bot).catch(error => { if (error.message === 'elegir_bot') throw error; }) : undefined;
      const result = await send('resolver', data);
      if (event?.tipo === 'pregunta') store.prepared.set(hilo.id, null);
      if (event?.tipo !== 'posta' || !yes) return result;
      if (next === undefined) return {...result, conversacion: null};
      // The new owner's bot goes on in the conversation the thread already has with it, or starts one.
      const job = {prompt: prompts.accepted(snapshot, hilo), sendId: `colab_${event.id}`}, before = store.origins.get(hilo.id);
      const conversacion = await (before?.bot === next ? bots.tell(before, job).then(() => before.task) : bots.open({bot: next, kind: 'Tarea', title: hilo.titulo, ...job})).catch(() => null);
      const at = conversation({bot: next, task: conversacion});
      if (at) store.origins.set(hilo.id, {...at, seq: hilo.eventos.at(-1).seq});
      return {...result, conversacion};
    },
    async borrar(snapshot, data) { const result = await send('borrar', data); store.forget(data.hilo); return result; },
  };
  const send = (action, data) => write(action, Object.fromEntries(WRITES[action].filter(key => data[key] !== undefined).map(key => [key, data[key]])));

  async function body(req) {
    if (!req.headers['content-type']?.startsWith('application/json')) throw Error('invalid_input');
    const chunks = []; let size = 0;
    for await (const chunk of req) { const part = Buffer.from(chunk); size += part.length; if (size > MAX_BODY) throw Error('invalid_input'); chunks.push(part); }
    let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('invalid_input'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid_input');
    return data;
  }
  async function act(req) {
    const {accion, ...data} = await body(req);
    const known = typeof accion === 'string' && (Object.hasOwn(actions, accion) || Object.hasOwn(WRITES, accion));
    if (!known) throw Error('invalid_input');
    const snapshot = await current(req);
    // The gateway refuses writes to a frozen project before they get here; so does this, for a caller on the socket.
    if (frozen()) throw Error('project_frozen');
    const result = await (Object.hasOwn(actions, accion) ? actions[accion](snapshot, data) : send(accion, data));
    // What was written is there when the page reads next.
    if (Object.hasOwn(WRITES, accion) || ['publicar', 'no-publicar', 'retomar', 'soltar'].includes(accion)) await threads.refresh();
    nudge();
    return result;
  }

  async function events(req, res) {
    await current(req);
    if (res.destroyed) return;
    if (streams.size >= MAX_STREAMS) return res.writeHead(503, {'Cache-Control': 'no-store'}).end();
    res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no'});
    res.write('event: cambio\ndata: {}\n\n');
    streams.add(res); watch();
    const heartbeat = setInterval(() => res.write(': latido\n\n'), HEARTBEAT);
    // It ends by itself, so who is asking is checked again.
    const end = setTimeout(() => res.end(), STREAM_FOR);
    heartbeat.unref(); end.unref();
    res.on('close', () => {
      clearInterval(heartbeat); clearTimeout(end); streams.delete(res);
      if (!streams.size) { clearInterval(watching); watching = null; }
    });
  }

  /** Answer a request of this API; false when the path is another one's. */
  async function handle(req, res) {
    const {pathname, searchParams} = new URL(req.url, 'http://local'), route = `${req.method} ${pathname}`;
    const reply = value => res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end(JSON.stringify(value));
    if (route === 'GET /colaboracion/estado') {
      const {disponible, yo} = availability(env), shown = disponible && mine(req, yo);
      reply({disponible: shown, pendientes: shown ? calls().pendientes : 0}); return true;
    }
    if (route === 'GET /colaboracion/avisos') {
      // The gateway says for whom it asks; only a caller on this machine's private socket or loopback does not.
      if (req.headers['x-forwarded-for'] !== undefined) res.writeHead(404, {'Cache-Control': 'no-store'}).end();
      // Without a valid sign-in nothing here is up to date any more, and another environment may say otherwise.
      else reply(threads.failure === 'reauthorize_required' ? NOTHING : calls());
      return true;
    }
    if (!['GET /colaboracion', 'POST /colaboracion', 'GET /colaboracion/eventos'].includes(route)) return false;
    try {
      if (route === 'GET /colaboracion/eventos') await events(req, res);
      else reply(req.method === 'GET' ? page(await current(req), searchParams.get('hilo')) : await act(req));
    } catch (error) { reply({error: said(error)}); }
    return true;
  }
  return {handle, nudge, stop() { clearInterval(watching); for (const res of streams) res.end(); }};
}

module.exports = {panel};
