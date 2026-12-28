// What this environment does by itself when a thread changes: take an answer to the conversation it is joined to, and have this
// person's bot answer what it was asked. Both survive a restart without happening twice.
//
// Only the environment where the person chose a bot for a request answers it: another one of theirs may not have that bot.
// An answer to a request goes through the states below, each on disk before the step it names runs:
//   tomando    ask Biz for the request; another environment of this person may have it
//   trabajando the bot runs; found after a restart, the run is lost and is never repeated
//   lista      somebody else asked: waits for the person to publish or discard it
//   publicando send the text; its id comes from the request, so a retry is the same message
//   fallida    tell the thread there will be no answer
const {createHash} = require('node:crypto');
const {REFUSALS} = require('./collaboration-client.cjs');
const prompts = require('./collaboration-prompts.cjs');

const JOBS = 2, RETRY = 30 * 1000, LONGEST_RETRY = 60 * 60 * 1000, TRIES = 5;

/** A stable UUID for what is written because of an event. */
const derived = (kind, id) => createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
/** Biz said no and will again. A closed thread may open, and a pace passes. */
const final = error => REFUSALS.has(error.message) && !['hilo_cerrado', 'demasiado_rapido'].includes(error.message);

function worker({store, bots, write, changed = () => {}, frozen = () => false, log = text => console.error(text), retry = RETRY}) {
  const busy = new Set(), running = new Set(), handled = new Set(), talking = new Set(), waits = new Map();
  let latest = null, registered = '', timer = null, stopped = false;

  function put(id, record) { store.answers.set(id, record); changed(); }
  /** The next step of a job, unless another person connected this environment and it is gone. */
  function move(id, record) { if (store.answers.get(id)) put(id, record); }
  function drop(id) { handled.add(id); put(id, null); }

  /** Run one job per key, a few at a time; a failed one waits longer each time. */
  function job(key, work, {limited = false} = {}) {
    const wait = waits.get(key);
    if (busy.has(key) || (wait && wait.until > Date.now()) || (limited && running.size >= JOBS)) return;
    busy.add(key);
    if (limited) running.add(key);
    work().then(() => { waits.delete(key); }, error => {
      const tries = (wait?.tries ?? 0) + 1;
      waits.set(key, {tries, until: Date.now() + Math.min(LONGEST_RETRY, retry * 2 ** (tries - 1))});
      log(`Fyso Biz collaboration: ${key.split(':')[0]} failed (${REFUSALS.has(error.message) || ['bot_unavailable', 'unavailable', 'not_connected', 'reauthorize_required', 'forbidden'].includes(error.message) ? error.message : 'internal'})`);
    }).finally(() => { busy.delete(key); running.delete(key); start(); });
  }
  function schedule() {
    clearTimeout(timer);
    // One already due is running, waits for a free place, or has nothing left to do.
    const next = Math.min(...[...waits.values()].map(w => w.until).filter(until => until > Date.now()));
    if (!stopped && Number.isFinite(next)) { timer = setTimeout(start, Math.max(10, next - Date.now())); timer.unref(); }
  }

  /** Tell Biz this person can be reached and whether they have a bot. An environment without one never denies another's. */
  async function register(yo) {
    const bot = (await bots.list()).length > 0, key = `${yo.id}:${bot}`;
    if (registered === key || (!bot && latest.personas.find(p => p.id === yo.id)?.conectada)) return;
    try { await write('conectar', {bot}); } catch (error) { if (!final(error)) throw error; }
    registered = key;
  }

  /** Asked before every step: a job outlives the moment it started in. */
  const allowed = snapshot => !frozen() && latest?.yo.id === snapshot.yo.id;

  const answersTo = (hilo, origin, yo) => hilo.eventos.filter(e => e.tipo === 'mensaje' && e.de !== yo && !e.bot && e.seq > origin.seq);
  /** Still joined to that conversation: the person may join it to another one meanwhile. */
  const same = (hilo, {bot, task}) => { const now = store.origins.get(hilo.id); return now?.bot === bot && now.task === task; };
  /** Take what others write in a thread to the conversation it is joined to, in order. */
  async function deliver(snapshot, hilo) {
    for (const e of answersTo(hilo, store.origins.get(hilo.id), snapshot.yo.id)) {
      const origin = store.origins.get(hilo.id);
      if (!origin || !allowed(snapshot)) return;
      try { await bots.tell(origin, {prompt: prompts.answered(snapshot, hilo, e), sendId: `colab_${e.id}`}); } catch (error) {
        // While OpenMausBot is down nothing counts. If it is up, the conversation may be gone: the answer stays in the panel.
        await bots.list({fresh: true});
        if (!same(hilo, origin)) return;
        const tries = (origin.tries ?? 0) + 1;
        if (tries < TRIES) { store.origins.set(hilo.id, {...origin, tries}); throw error; }
      }
      if (same(hilo, origin)) store.origins.set(hilo.id, {bot: origin.bot, task: origin.task, seq: e.seq});
    }
  }

  /** One conversation per thread and bot, so it remembers what it said there and never mixes with the person's own. */
  const placeOf = record => `${record.hilo}:${record.bot.id}`;
  /** What the bot said is not what the others read: the next mention starts clean. */
  const leave = record => store.mentions.set(placeOf(record), null);

  const steps = {
    async tomando({e, record}) {
      const {tomado} = await write('tomar', {evento: e.id, entorno: store.environment});
      if (!tomado) return drop(e.id);
      move(e.id, {...record, estado: 'trabajando'});
      return true;
    },
    async trabajando({snapshot, hilo, e, own, record, started}) {
      let text = null, place = null;
      if (started) {
        try {
          const before = store.mentions.get(placeOf(record));
          if (before && await bots.has({bot: record.bot.id, task: before.task})) place = before;
          const said = await bots.ask({bot: record.bot.id, task: place?.task, kind: 'Colaboración', title: hilo.titulo, prompt: prompts.mentioned(snapshot, hilo, e, own, place?.seq), sendId: `colab_${e.id}`});
          text = said.text;
          if (store.answers.get(e.id)) store.mentions.set(placeOf(record), said.task && {task: said.task, seq: e.seq});
        } catch { leave(record); /* no answer */ }
      }
      move(e.id, text === null ? {...record, estado: 'fallida'} : {...record, estado: own ? 'publicando' : 'lista', texto: text});
    },
    async publicando({e, record}) { await write('mensaje', {id: derived('respuesta', e.id), hilo: e.hilo, texto: record.texto, responde_a: e.id, bot: record.bot.name}); drop(e.id); },
    async fallida({e}) { await write('fallar', {evento: e.id, entorno: store.environment}); drop(e.id); },
  };
  async function answer(snapshot, hilo, event) {
    const e = {...event, hilo: hilo.id}, own = e.de === snapshot.yo.id;
    // Only a run this very job is about to start is one to start: any other `trabajando` was cut by a restart.
    let started = false;
    for (let record; (record = store.answers.get(e.id)) && steps[record.estado];) {
      if (!allowed(snapshot)) return;
      try { started = await steps[record.estado]({snapshot, hilo, e, own, record, started}) === true; } catch (error) {
        if (!final(error)) throw error;
        drop(e.id);
      }
    }
  }

  const open = e => e.estado === 'ok' || e.estado === 'tomado';
  /** Start what is due in the last threads read. */
  function start() {
    const snapshot = latest;
    if (!snapshot || stopped || frozen()) return;
    const yo = snapshot.yo.id, asked = new Set();
    if (waits.has('register')) job('register', () => register(snapshot.yo));
    for (const hilo of snapshot.hilos) {
      const origin = store.origins.get(hilo.id);
      if (origin && !hilo.sala && answersTo(hilo, origin, yo).length) job(`deliver:${hilo.id}`, () => deliver(snapshot, hilo));
      for (const e of hilo.eventos) {
        if (e.tipo !== 'pedido_bot' || e.para !== yo || !open(e)) continue;
        asked.add(e.id);
        if (hilo.cerrado) continue;
        const chosen = store.chosen.get(e.id);
        if (!store.answers.get(e.id) && chosen && e.estado === 'ok' && !handled.has(e.id) && !store.answers.full()) put(e.id, {estado: 'tomando', hilo: hilo.id, bot: chosen.bot});
        if (!steps[store.answers.get(e.id)?.estado]) continue;
        const place = placeOf(store.answers.get(e.id));
        if (talking.has(place)) continue;
        job(`answer:${e.id}`, () => { talking.add(place); return answer(snapshot, hilo, e).finally(() => talking.delete(place)); }, {limited: true});
      }
    }
    for (const [id] of store.answers.entries()) if (!asked.has(id) && !busy.has(`answer:${id}`)) store.answers.set(id, null);
    for (const id of handled) if (!asked.has(id)) handled.delete(id);
    schedule();
  }

  return {
    look(snapshot) {
      latest = snapshot;
      if (snapshot && !stopped && !frozen()) job('register', () => register(snapshot.yo));
      start();
    },
    /** The person's decision on an answer that waits for them. */
    async review(id, text) {
      const record = store.answers.get(id);
      if (record?.estado !== 'lista') throw Error('pedido_no_disponible');
      try {
        if (text === null) await write('fallar', {evento: id, entorno: store.environment});
        else await write('mensaje', {id: derived('respuesta', id), hilo: record.hilo, texto: text, responde_a: id, bot: record.bot.name});
      } catch (error) {
        if (error.message === 'pedido_no_disponible') drop(id);
        throw error;
      }
      if (text !== record.texto) leave(record);
      drop(id);
    },
    /** Answer from here, with this bot, a request another environment of this person has. Biz refuses while that one may still answer. */
    async retake(id, bot) {
      const hilo = latest?.hilos.find(h => h.eventos.some(e => e.id === id)), e = hilo?.eventos.find(e => e.id === id);
      if (e?.tipo !== 'pedido_bot' || e.para !== latest.yo.id || !open(e) || store.answers.get(id)) throw Error('pedido_no_disponible');
      const {tomado} = await write('tomar', {evento: id, entorno: store.environment});
      if (!tomado) throw Error('pedido_no_disponible');
      put(id, {estado: 'tomando', hilo: hilo.id, bot});
      start();
    },
    stop() { stopped = true; clearTimeout(timer); },
  };
}

module.exports = {worker, derived};
