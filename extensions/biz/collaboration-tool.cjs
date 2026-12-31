// The bot's side of the collaboration: read the threads of its person and prepare drafts for them. It sends nothing: the
// person reviews, edits and sends in Colaboración. Offered only while the gateway knows this Biz has collaboration (a file
// it keeps), so starting a conversation waits for nothing.
const {saveDraft, availability, conversationOf} = require('./collaboration-store.cjs');
const {client} = require('./collaboration-client.cjs');
const {message, transcript, nameOf} = require('./collaboration-prompts.cjs');

const PREPARE = 'preparar_para_companero', READ = 'leer_colaboracion';
// Said when a conversation starts: bots look for a named colleague among the other bots, and tools may load late.
const HINT = `Colleagues are people, not bots: when the person names someone to ask, to delegate a task to or to open a room with ("consultale a Ana", "delegale esto a Bruno", "abrí una sala con Ana y Bruno") and no teammate bot has that name, use the tool ${PREPARE} of this server right away. It prepares a draft that the person reviews and sends. What colleagues wrote ("¿qué dijo Ana?", "leé la sala") is read with ${READ}; to answer them ("respondele que sí") use ${PREPARE} with tipo "respuesta".`;
const TYPES = ['consulta', 'posta', 'sala', 'respuesta'], LIMITS = {para: 1000, titulo: 120, texto: 4000, resumen: 8000, hilo: 200};
const NEEDS = {consulta: ['para', 'titulo', 'texto', 'resumen'], posta: ['para', 'titulo', 'texto', 'resumen'], sala: ['para', 'titulo', 'texto'], respuesta: ['texto']};
const LISTED = 30;
const ALWAYS = {'anthropic/alwaysLoad': true};
const TOOLS = [{
  _meta: ALWAYS,
  name: PREPARE,
  description: 'Prepare something for teammates of this person: a question about the current work to one of them (tipo "consulta"), a task delegated to one, who becomes responsible for it (tipo "posta"), a room to work on it with one or several (tipo "sala"), or this person\'s next message in a thread they already share (tipo "respuesta"). Use it when the person asks for a colleague\'s opinion, wants a colleague to continue, wants to discuss or decide something together, or tells you what to answer them. It only saves a draft: the person reviews, edits and sends it in Colaboración, in this panel. Nothing is sent by this tool. Colleagues see only what you write here, never this conversation, so it must stand on its own and carry no secrets. Do not wait for an answer.',
  inputSchema: {type: 'object', additionalProperties: false, required: ['tipo', 'texto'], properties: {
    tipo: {type: 'string', enum: TYPES},
    para: {type: 'string', maxLength: LIMITS.para, description: 'Not for a respuesta. The colleague\'s name, as the person said it. sala: every name, separated by commas, without this person.'},
    titulo: {type: 'string', maxLength: LIMITS.titulo, description: 'Not for a respuesta. A few words naming the work.'},
    texto: {type: 'string', maxLength: LIMITS.texto, description: 'consulta: the question. posta: what is done. sala: the first message, with what to work out and what everybody needs to know. respuesta: the message, in the person\'s own voice.'},
    resumen: {type: 'string', maxLength: LIMITS.resumen, description: 'consulta: what the colleague needs to know to answer. posta: what is left to do. Both need it; the others have none.'},
    hilo: {type: 'string', maxLength: LIMITS.hilo, description: `Only for a respuesta: the thread's id or title, as ${READ} gives them. Without it, the thread joined to this conversation.`}}},
}, {
  _meta: ALWAYS,
  name: READ,
  description: 'Read what this person shares with teammates in Colaboración: questions, rooms and delegated tasks. Without hilo it lists the threads, and says which ones are joined to this conversation; with it, it brings what was said there. Use it when the person asks about something a colleague said, or before preparing an answer.',
  inputSchema: {type: 'object', additionalProperties: false, properties: {
    hilo: {type: 'string', maxLength: LIMITS.hilo, description: 'The id of a thread, or its title.'}}},
}];
const FAILURES = {
  invalid_input: 'consulta and posta need para, titulo, texto and resumen; sala needs para, titulo and texto; respuesta needs texto. All of them with text within their limits.',
  too_many_drafts: 'too many drafts wait for the person in Colaboración. Ask them to send or discard some first.',
  draft_not_saved: 'the draft could not be saved. Tell the person.',
  thread_not_found: `there is no such thread, or several match. Call ${READ} without hilo to see their ids.`,
  thread_closed: 'that thread is closed: nobody can write in it until the person responsible opens it again.',
  only_this_thread: 'a bot is answering a mention at this moment, and what it says is read by everybody in that thread, so other threads cannot be read now. Try again in a few minutes.',
  not_read: 'Fyso Business did not answer. Tell the person, and try again later.',
};

const plain = text => String(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/** The person's threads as their bot may see them now. */
async function look(env, origin, biz) {
  const {joined, answering} = conversationOf(env, origin);
  let estado;
  try { estado = await biz.read('estado'); } catch { throw Error('not_read'); }
  if (!Array.isArray(estado?.hilos) || !Array.isArray(estado.personas) || !estado.yo) throw Error('not_read');
  // What a mentioned bot says is published: neither it nor a teammate it asks may bring what was said in another thread.
  const allowed = hilo => !answering.length || answering.includes(hilo.id) || joined.includes(hilo.id);
  return {estado, joined, hidden: !estado.hilos.every(allowed), hilos: estado.hilos.filter(allowed)};
}
/** The one thread `name` means: an id, a title, or none for the one joined to this conversation. */
function find({hilos, joined, hidden}, name) {
  const wanted = plain(name ?? ''), exact = hilos.filter(h => name ? h.id === name || plain(h.titulo) === wanted : joined.includes(h.id));
  const found = exact.length || !name ? exact : hilos.filter(h => wanted && plain(h.titulo).includes(wanted));
  if (found.length !== 1) throw Error(hidden ? 'only_this_thread' : 'thread_not_found');
  return found[0];
}

async function read(args, origin, env, biz) {
  if (args?.hilo !== undefined && !filled(args.hilo, LIMITS.hilo)) throw Error('invalid_input');
  const seen = await look(env, origin, biz), {estado, joined, hidden, hilos} = seen;
  if (args?.hilo === undefined) {
    if (!hilos.length) { if (hidden) throw Error('only_this_thread'); return 'This person shares no threads yet.'; }
    const rows = [...hilos].sort((a, b) => joined.includes(b.id) - joined.includes(a.id) || a.cerrado - b.cerrado || b.actualizado.localeCompare(a.actualizado)).slice(0, LISTED);
    return message('Hilos de Colaboración', rows.map(h => `- ${h.titulo} | ${h.id} | ${h.personas.filter(id => id !== estado.yo.id).map(id => nameOf(estado, id)).join(', ')}${h.sala ? ' | sala' : ''}${h.cerrado ? ' | cerrado' : ''}${joined.includes(h.id) ? ' | unido a esta conversación' : ''}`).join('\n'));
  }
  const {id} = find(seen, args.hilo);
  let whole;
  try { [whole] = (await biz.write('hilos', {ids: [id]})).hilos; } catch { throw Error('not_read'); }
  if (!whole) throw Error('thread_not_found');
  return message(`Hilo de Colaboración ${id}`, transcript(estado, whole));
}

const filled = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
/** Save the draft with the conversation it came from, where the platform can tell which one. The text for the bot. */
async function prepare(args, origin, env, biz) {
  if (!Object.hasOwn(NEEDS, args?.tipo ?? '') || !NEEDS[args.tipo].every(key => filled(args[key], LIMITS[key]))) throw Error('invalid_input');
  const {tipo, para, titulo, texto} = args, from = origin?.bot && origin.task ? {bot: origin.bot, task: origin.task} : null;
  const save = draft => { try { saveDraft(env, {...draft, origen: from}); } catch (error) { throw Error(error.message === 'too_many_drafts' ? error.message : 'draft_not_saved'); } };
  if (tipo === 'respuesta') {
    if (args.hilo !== undefined && !filled(args.hilo, LIMITS.hilo)) throw Error('invalid_input');
    const hilo = find(await look(env, origin, biz), args.hilo);
    if (hilo.cerrado) throw Error('thread_closed');
    save({tipo, hilo: hilo.id, titulo: hilo.titulo, texto});
    return 'Draft saved, not sent. Tell the person it is ready to review and send in that thread, in Colaboración.';
  }
  save({tipo, para, titulo, texto, resumen: tipo === 'sala' ? '' : args.resumen});
  return `Draft saved, not sent. Tell the person it is ready to review and send in Colaboración, in this panel. ${tipo === 'posta' ? 'The teammate decides whether to take it. ' : ''}${
    tipo === 'sala' ? `What everybody writes there shows in Colaboración, not in this conversation: read it with ${READ} when the person asks.`
      : from ? 'What they answer will arrive in this conversation by itself, unless the person chooses another one.' : 'What they answer will show in Colaboración.'}`;
}

const RUN = {[PREPARE]: prepare, [READ]: read};
/** The tools and their hint for a bot of this environment, or null while there is no collaboration to offer. */
function offer(env, origin = null, biz = client({env})) {
  if (!availability(env).disponible) return null;
  return {hint: HINT, tools: TOOLS, call: async (name, args) => {
    try { return {text: await RUN[name](args, origin, env, biz)}; } catch (error) {
      const code = Object.hasOwn(FAILURES, error.message) ? error.message : name === READ ? 'not_read' : 'draft_not_saved';
      return {text: `${code}: ${FAILURES[code]}`, failed: true};
    }
  }};
}

module.exports = {offer, NAMES: new Set(Object.keys(RUN)), PREPARE, READ, HINT};
