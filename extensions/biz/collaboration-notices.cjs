// What is new or waits for this person in the threads Biz gave and in what only this environment keeps. The one place that
// says so: the menu counter, the desktop app's notifications and the page's counts all come from here.
//
// Which event is news for whom is Biz's rule and comes with each one: `aviso` is null, `comun` or `directo` (addressed to
// this person). Nothing here carries what was said: only a title, a name and how many.
const DIRECT = {pregunta: 'consulta', posta: 'posta', pedido_bot: 'pedido'};
const kindOf = e => DIRECT[e.tipo] ?? (e.texto === 'sumada' ? 'sumada' : 'resultado');

/** The news of a thread this person has not read. None from a Biz that sends no `aviso` or no `leido`. */
const unread = hilo => hilo.eventos.filter(e => e.aviso && e.seq > hilo.leido);
/** What gets a notification: of a muted thread, only what is addressed to this person. */
const calling = hilo => unread(hilo).filter(e => e.aviso === 'directo' || !hilo.silenciado);
/** What this person has to decide, read or not. */
const waiting = (hilo, yo) => hilo.cerrado ? [] : hilo.eventos.filter(e => e.estado === 'espera' && e.para === yo);

/** What this person's bots left for them to review, while the page still offers it. */
function toReview({yo, hilos}, {borradores, respuestas, preparadas}) {
  const open = new Map(hilos.filter(h => !h.cerrado).map(h => [h.id, h]));
  const answering = id => open.has(id) && waiting(open.get(id), yo.id).some(e => e.tipo === 'pregunta');
  const notice = (clave, marca, bot, titulo, hilo) => ({clave, marca, tipo: 'revisar', hilo, titulo, persona: bot ?? null, cuantos: 1});
  return [
    ...borradores.filter(d => !d.hilo || open.has(d.hilo)).map(d => notice(`borrador:${d.id}`, d.id, d.bot, d.titulo, d.hilo ?? null)),
    ...respuestas.filter(r => r.estado === 'lista' && open.has(r.hilo)).map(r => notice(`respuesta:${r.evento}`, r.en, r.bot, open.get(r.hilo).titulo, r.hilo)),
    ...preparadas.filter(p => p.estado === 'lista' && answering(p.hilo)).map(p => notice(`preparada:${p.hilo}`, p.en, p.bot, open.get(p.hilo).titulo, p.hilo)),
  ];
}

/**
 * `pendientes`: how many things are new or wait for this person, muted or not. `avisos`: the unread ones, for a notification each. `clave` names one,
 * and its `marca` changes only when there is something newer under it.
 */
function notices(snapshot, local) {
  const {yo, personas, hilos} = snapshot, review = toReview(snapshot, local);
  const nameOf = id => personas.find(p => p.id === id)?.nombre ?? null;
  const counted = new Set(hilos.flatMap(h => [...unread(h), ...waiting(h, yo.id)]).map(e => e.id));
  const avisos = hilos.flatMap(hilo => {
    const news = calling(hilo), common = news.filter(e => e.aviso !== 'directo'), last = common.at(-1);
    const notice = (clave, e, tipo, cuantos) => ({clave, marca: e.id, tipo, hilo: hilo.id, titulo: hilo.titulo, persona: nameOf(e.de), cuantos});
    return [...news.filter(e => e.aviso === 'directo').map(e => notice(e.id, e, kindOf(e), 1)),
      ...(last ? [notice(hilo.id, last, hilo.sala ? 'sala' : 'respuesta', common.length)] : [])];
  });
  return {pendientes: counted.size + review.length, avisos: [...avisos, ...review]};
}

module.exports = {notices, unread};
