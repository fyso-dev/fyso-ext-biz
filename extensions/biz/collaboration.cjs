// Working with other people of the organization from this environment: consult someone, share a room, hand work over.
// Biz keeps the threads; the gateway keeps one connection to it (docs/collaboration.md). This file only joins the parts.
const {client} = require('./collaboration-client.cjs');
const {listener} = require('./collaboration-listener.cjs');
const {threads: threadsOf} = require('./collaboration-threads.cjs');
const {store: storeOf} = require('./collaboration-store.cjs');
const {bots: botsOf} = require('./collaboration-bot.cjs');
const {worker: workerOf} = require('./collaboration-worker.cjs');
const {panel: panelOf} = require('./collaboration-panel.cjs');

const QUIET = new Set(['not_connected', 'unsupported']);

function collaboration({env = process.env, biz = client({env}), bots = botsOf({env}), frozen = () => require('./managed-setup.cjs').isFrozen(env),
  log = text => console.error(text), ...options} = {}) {
  const store = storeOf(env);
  // A preparation a restart cut.
  for (const [hilo, {estado}] of store.prepared.entries()) if (estado === 'preparando') store.prepared.set(hilo, {estado: 'fallida'});
  const {read, follow} = biz;
  /** Everything is written for whoever the threads were read as. */
  const write = (route, payload) => biz.write(route, payload, threads.connection);
  const threads = threadsOf({read, write: biz.write, connected: biz.connected,
    updated(snapshot, news) {
      store.belongsTo(snapshot.yo.id);
      store.setAvailable(snapshot.yo.id);
      for (const d of store.drafts()) if (d.tipo === 'respuesta' && !snapshot.hilos.some(h => h.id === d.hilo)) store.dropDraft(d.id);
      worker.look(snapshot);
      // The notices name the bot that left a draft, also before any page asks for the list.
      bots.list().catch(() => {});
      if (news) panel.nudge();
    },
    failed(code, news) {
      // Out of reach is not gone: the page and the tool stay for a Biz that had them.
      if (QUIET.has(code)) store.setAvailable(null);
      if (!news) return;
      if (!QUIET.has(code)) log(`Fyso Biz collaboration: ${code}`);
      panel.nudge();
    }});
  const worker = workerOf({store, bots, write, frozen, log, changed: () => panel.nudge(), ...(options.retry && {retry: options.retry})});
  const panel = panelOf({env, threads, store, bots, worker, write, frozen});
  const listening = listener({follow, refresh: threads.refresh, failed: threads.fail, ...options.listen});
  return {
    handle: panel.handle, refresh: threads.refresh,
    start: () => { listening.run().catch(() => log('Fyso Biz collaboration: listener stopped')); },
    stop() { listening.stop(); worker.stop(); panel.stop(); },
  };
}

module.exports = {collaboration};
