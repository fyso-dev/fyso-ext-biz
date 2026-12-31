// The threads this person takes part in, as Biz last gave them. Biz sends the heads with a version; only the threads whose
// version changed are read again. What this person read and muted has no version: it comes from the heads of every read.
// In memory only: nothing of what others wrote is kept on disk.
const BATCH = 25;
const CODES = new Set(['not_connected', 'unsupported', 'reauthorize_required', 'forbidden', 'unavailable']);

/** `connected()` tells apart the connections of this environment: what one read is never shown or used under another. */
function threads({read, write, connected = () => null, updated = () => {}, failed = () => {}}) {
  const kept = new Map();
  let snapshot = null, failure = null, seen = '', current = null, next = null, whose = null, informed = false;

  function forget() { kept.clear(); snapshot = null; seen = ''; }
  async function load() {
    const asking = connected();
    const estado = await read('estado');
    if (typeof estado?.yo?.id !== 'string' || !Array.isArray(estado.personas) || !Array.isArray(estado.hilos)) throw Error('unavailable');
    // Another person connected this environment: nothing of the previous one stays.
    if (snapshot && snapshot.yo.id !== estado.yo.id) forget();
    // Biz began to say what is news (or stopped): the events kept from before do not have it.
    const informs = estado.hilos.some(h => h.leido !== undefined);
    if (informs !== informed) { kept.clear(); informed = informs; }
    const mine = new Set(estado.hilos.map(h => h.id));
    for (const id of kept.keys()) if (!mine.has(id)) kept.delete(id);
    const changed = estado.hilos.filter(h => kept.get(h.id)?.version !== h.version).map(h => h.id);
    for (let i = 0; i < changed.length; i += BATCH) {
      const ids = changed.slice(i, i + BATCH), {hilos} = await write('hilos', {ids}, asking);
      // One Biz leaves out is not this person's any more.
      for (const id of ids) kept.delete(id);
      for (const hilo of hilos) kept.set(hilo.id, hilo);
    }
    if (connected() !== asking) throw Error('unavailable');
    whose = asking;
    return {yo: estado.yo, personas: estado.personas,
      hilos: estado.hilos.filter(h => kept.has(h.id)).map(({id, leido, silenciado}) => ({...kept.get(id), leido, silenciado}))};
  }
  function fail(code) {
    const news = failure !== code;
    failure = code;
    // No longer a member: what others wrote is not this environment's to keep.
    if (['not_connected', 'unsupported', 'forbidden'].includes(code)) forget();
    failed(code, news);
  }
  function start() {
    const job = load().then(loaded => {
      const print = JSON.stringify([loaded.yo, loaded.personas, loaded.hilos.map(h => [h.id, h.version, h.leido, h.silenciado])]), news = failure !== null || print !== seen;
      snapshot = loaded; seen = print; failure = null;
      updated(snapshot, news);
    }).catch(error => fail(CODES.has(error.message) ? error.message : 'unavailable')).catch(() => {}).finally(() => { if (current === job) current = null; });
    return job;
  }
  /** Read Biz; never fails (`failure` says why nothing came). Calls made while a read runs share the one after it, so each sees at least what was there when it asked. */
  function refresh() {
    if (!current) return current = start();
    return next ??= current.then(() => { next = null; return current ??= start(); });
  }
  return {refresh, fail, stale: () => connected() !== whose, get connection() { return whose; }, get snapshot() { return snapshot; }, get failure() { return failure; }};
}

module.exports = {threads};
