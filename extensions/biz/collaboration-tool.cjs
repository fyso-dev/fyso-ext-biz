// The bot's side of the collaboration: a tool that prepares a draft for a teammate. It sends nothing: the person reviews,
// edits and sends it in Colaboración. Offered only while the gateway knows this Biz has collaboration (a file it keeps), so
// starting a conversation waits for nothing.
const {saveDraft, availability} = require('./collaboration-store.cjs');

const NAME = 'preparar_para_companero';
// Said when a conversation starts: bots look for a named colleague among the other bots, and tools may load late.
const HINT = `Colleagues are people, not bots: when the person names someone to ask or to hand work to ("consultale a Ana", "pasale esto a Bruno") and no teammate bot has that name, use the tool ${NAME} of this server right away. It prepares a draft that the person reviews and sends.`;
const LIMITS = {para: 200, titulo: 120, texto: 4000, resumen: 8000};
const TOOL = {
  _meta: {'anthropic/alwaysLoad': true},
  name: NAME,
  description: 'Prepare something for a teammate of this person: a question about the current work (tipo "consulta") or a hand-over of it (tipo "posta"). Use it when the person asks for a colleague\'s opinion, or wants a colleague to continue. It only saves a draft: the person reviews, edits and sends it in Colaboración, in this panel. Nothing is sent by this tool. The colleague sees only what you write here, never this conversation, so the summary must stand on its own and carry no secrets. Do not wait for an answer.',
  inputSchema: {type: 'object', additionalProperties: false, required: ['tipo', 'para', 'titulo', 'texto', 'resumen'], properties: {
    tipo: {type: 'string', enum: ['consulta', 'posta']},
    para: {type: 'string', maxLength: LIMITS.para, description: 'The colleague\'s name, as the person said it.'},
    titulo: {type: 'string', maxLength: LIMITS.titulo, description: 'A few words naming the work.'},
    texto: {type: 'string', maxLength: LIMITS.texto, description: 'consulta: the question. posta: what is done.'},
    resumen: {type: 'string', maxLength: LIMITS.resumen, description: 'consulta: what the colleague needs to know to answer. posta: what is left to do.'}}},
};

/** Save the draft with the conversation it came from, where the platform can tell which one. The text for the bot. */
function prepare(args, origin, env) {
  if (!['consulta', 'posta'].includes(args?.tipo) || Object.entries(LIMITS).some(([key, max]) => typeof args[key] !== 'string' || !args[key].trim() || args[key].length > max)) throw Error('invalid_input');
  const {tipo, para, titulo, texto, resumen} = args, returns = Boolean(origin?.bot && origin.task);
  saveDraft(env, {tipo, para, titulo, texto, resumen, origen: returns ? {bot: origin.bot, task: origin.task} : null});
  return `Draft saved, not sent. Tell the person it is ready to review and send in Colaboración, in this panel. ${
    tipo === 'posta' ? 'The teammate decides whether to take it.' : returns ? 'The answer will arrive in this conversation by itself.' : 'The answer will show in Colaboración.'}`;
}

/** The tool and its hint for a bot of this environment, or null while there is no collaboration to offer. */
function offer(env, origin = null) {
  return availability(env).disponible ? {hint: HINT, tool: TOOL, prepare: args => prepare(args, origin, env)} : null;
}

module.exports = {offer, NAME, HINT, TOOL};
