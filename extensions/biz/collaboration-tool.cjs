// The bot's side of the collaboration: a tool that prepares a draft for a teammate. It sends nothing: the person reviews,
// edits and sends it in Colaboración. Offered only while the gateway knows this Biz has collaboration (a file it keeps), so
// starting a conversation waits for nothing.
const {saveDraft, availability} = require('./collaboration-store.cjs');

const NAME = 'preparar_para_companero';
// Said when a conversation starts: bots look for a named colleague among the other bots, and tools may load late.
const HINT = `Colleagues are people, not bots: when the person names someone to ask, to hand work to or to open a room with ("consultale a Ana", "pasale esto a Bruno", "abrí una sala con Ana y Bruno") and no teammate bot has that name, use the tool ${NAME} of this server right away. It prepares a draft that the person reviews and sends.`;
const TYPES = ['consulta', 'posta', 'sala'], LIMITS = {para: 1000, titulo: 120, texto: 4000, resumen: 8000};
const TOOL = {
  _meta: {'anthropic/alwaysLoad': true},
  name: NAME,
  description: 'Prepare something for teammates of this person: a question about the current work to one of them (tipo "consulta"), a hand-over of it to one (tipo "posta") or a room to work on it with one or several (tipo "sala"). Use it when the person asks for a colleague\'s opinion, wants a colleague to continue, or wants to discuss or decide something together. It only saves a draft: the person reviews, edits and sends it in Colaboración, in this panel. Nothing is sent by this tool. Colleagues see only what you write here, never this conversation, so it must stand on its own and carry no secrets. Do not wait for an answer.',
  inputSchema: {type: 'object', additionalProperties: false, required: ['tipo', 'para', 'titulo', 'texto'], properties: {
    tipo: {type: 'string', enum: TYPES},
    para: {type: 'string', maxLength: LIMITS.para, description: 'The colleague\'s name, as the person said it. sala: every name, separated by commas, without this person.'},
    titulo: {type: 'string', maxLength: LIMITS.titulo, description: 'A few words naming the work.'},
    texto: {type: 'string', maxLength: LIMITS.texto, description: 'consulta: the question. posta: what is done. sala: the first message, with what to work out and what everybody needs to know.'},
    resumen: {type: 'string', maxLength: LIMITS.resumen, description: 'consulta: what the colleague needs to know to answer. posta: what is left to do. Both need it; sala has none.'}}},
};

/** Save the draft with the conversation it came from, where the platform can tell which one. The text for the bot. */
function prepare(args, origin, env) {
  if (!TYPES.includes(args?.tipo)) throw Error('invalid_input');
  const {tipo, para, titulo, texto} = args, resumen = tipo === 'sala' ? '' : args.resumen;
  for (const [key, value] of Object.entries({para, titulo, texto, ...(tipo !== 'sala' && {resumen})}))
    if (typeof value !== 'string' || !value.trim() || value.length > LIMITS[key]) throw Error('invalid_input');
  const returns = Boolean(origin?.bot && origin.task);
  saveDraft(env, {tipo, para, titulo, texto, resumen, origen: returns ? {bot: origin.bot, task: origin.task} : null});
  return `Draft saved, not sent. Tell the person it is ready to review and send in Colaboración, in this panel. ${
    tipo === 'posta' ? 'The teammate decides whether to take it.' : tipo === 'sala' ? 'What everybody writes there shows in Colaboración, not in this conversation.' : returns ? 'The answer will arrive in this conversation by itself.' : 'The answer will show in Colaboración.'}`;
}

/** The tool and its hint for a bot of this environment, or null while there is no collaboration to offer. */
function offer(env, origin = null) {
  return availability(env).disponible ? {hint: HINT, tool: TOOL, prepare: args => prepare(args, origin, env)} : null;
}

module.exports = {offer, NAME, HINT, TOOL};
