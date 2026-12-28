// Local stdio MCP server that bots load as `fyso-biz` (extensions/biz/mcp.json). It relays with this environment's own
// connection, the OAuth grant or the personal token, whatever the bot, and exposes only the tools in ALLOWED: Biz has no
// per-tool scopes, so the same grant could otherwise approve palancas or accept deliveries, which are human decisions.
//
// A conversation starts with what Biz says that person's organization and departments know. A note a bot writes is signed
// with its name, where the core can tell which bot this conversation is (framework/scripts/turn-origin.cjs).
const path = require('node:path');
const biz = require('./biz.cjs');
const collaboration = require('./collaboration-tool.cjs');

/**
 * The only Biz tools bots may see or call. Everything else is hidden from
 * tools/list and refused on tools/call. Add a tool here only when it reads, or
 * when it is part of the agent work cycle or an explicitly permitted proposal.
 * `archivar_nota` is deliberately absent: removing shared context from other people's view is a person's call.
 */
const ALLOWED = new Set([
  // Reads.
  'contexto', 'buscar_contexto', 'como_trabajar_en_fyso', 'explicar_kpi', 'obtener_alineacion', 'vision_objetivo',
  'listar_objetivos', 'listar_solicitudes', 'listar_checkins', 'listar_historial_kpi', 'listar_equipos',
  'ver_solicitud', 'ver_entrega', 'ver_nota', 'ver_resumen_contexto',
  // Only the proposals of the bot's own person: the ones that person may decide are refused (`ownProposals`).
  'listar_propuestas_contexto',
  // Agent work cycle: pull, take, report, prove, close.
  'solicitudes_disponibles', 'tomar_solicitud', 'soltar_solicitud', 'registrar_avance', 'subir_evidencia',
  'cerrar_solicitud', 'crear_nota', 'reemplazar_nota',
  // Proposals remain subject to Biz's own authorization and human decisions.
  'crear_solicitud', 'guardar_plan_objetivo',
]);

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
// JSON-RPC: method not found, invalid params, internal error.
const NOT_FOUND = -32601, INVALID = -32602, INTERNAL = -32603;

// The person's starting context (`ver_resumen_contexto`), given in the `instructions` of initialize.
// Claude Code cuts instructions at this many characters unless its variable, set by the framework, raises it.
const ENGINE_LIMIT = 4096;
// What goes around Biz's text: who it is for, and the line that says a copy is old.
const MARGIN = 196;
// The sizes Biz takes in `maximo_caracteres`.
const SUMMARY_MIN = 1000, SUMMARY_MAX = 9500;
// How long a copy may serve while Biz does not answer.
const CONTEXT_MAX_AGE = 24 * 60 * 60 * 1000;
// A person's first message waits for this. A Biz read is three requests, about a second each on a slow day.
const START_DEADLINE = 4000;
const STATIC = 'Fyso Business, with this environment\'s own connection. Reads, proposals and the request work cycle are available; decisions stay with a person.';

/** How much text to ask Biz for so the engine cuts nothing, `reserved` being ours, or 0 when the engine's limit is too small for any. */
function summarySize(env, reserved = 0) {
  const set = Number(env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH);
  const size = Math.min(SUMMARY_MAX, (Number.isSafeInteger(set) && set > 0 ? set : ENGINE_LIMIT) - MARGIN - reserved);
  return size < SUMMARY_MIN ? 0 : size;
}
/** Biz, or the network to it, did not answer: the only failures a kept copy covers. Biz refusing is never one. */
function outage(error) {
  if (['connection_failed', 'refresh_busy', 'start_deadline'].includes(error.message)) return true;
  // From a Biz call, or from renewing the grant (auth.cjs `grant`).
  const status = error.status ?? error.grantStatus;
  return error.message === 'remote_unavailable' && (status === undefined || status === 429 || status >= 500);
}

const OWN_PROPOSALS_HINT = 'A bot reads only its own person\'s proposals: call listar_propuestas_contexto with de "mias" or without de. Whoever decides on proposals reads and decides them in Fyso Business.';
/**
 * Whether these arguments of `listar_propuestas_contexto` ask for the person's own proposals and nothing else. Biz cannot
 * tell a leader's bot from the leader, so anything but an absent `de` or exactly "mias" is refused here, never interpreted.
 */
function ownProposals(args) {
  if (args === undefined) return true;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  return !Object.hasOwn(args, 'de') || args.de === 'mias';
}

const DRAFT_FAILURES = {
  invalid_input: 'tipo is "consulta" or "posta", and para, titulo, texto and resumen all need text within their limits.',
  too_many_drafts: 'too many drafts wait for the person in Colaboración. Ask them to send or discard some first.',
  draft_not_saved: 'the draft could not be saved. Tell the person.',
};
/** Ask Biz for the starting context at `size`: `{text, generatedAt}`, or null when it has none to give. */
async function askContext(mcp, size) {
  const answer = await mcp.call('ver_resumen_contexto', {maximo_caracteres: size});
  if (typeof answer?.texto !== 'string' || !answer.texto.trim()) return null;
  const at = new Date(answer.generadoEn);
  return {text: answer.texto, generatedAt: (isNaN(at) ? new Date() : at).toISOString()};
}

/**
 * What a bot knows before the first message: the context `read` brings within the deadline; the last copy (`kept`) while
 * Biz does not answer; the fixed text otherwise. Never fails: a server that fails to start loses its tools too. A read that
 * outlasts the deadline goes on, so its copy (or its deletion) still lands.
 */
async function startText({size, deadline, read, kept}) {
  if (!size) return STATIC;
  const withText = ({text, generatedAt}, old) => [`Fyso Business, as this environment's person. On general questions cover all their departments; ask which only to write.`,
    ...(old ? [`Fyso Biz did not answer; this copy is from ${generatedAt}.`] : []), text.slice(0, size)].join('\n\n');
  let timer;
  try {
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('start_deadline')), deadline); });
    const live = await Promise.race([read(), late]);
    return live ? withText(live) : STATIC;
  } catch (error) {
    if (!outage(error)) return STATIC;
    try {
      const copy = kept();
      return copy ? withText(copy, true) : STATIC;
    } catch { return STATIC; }
  } finally { clearTimeout(timer); }
}

/**
 * A bot's name as Biz takes it in `_meta` (at most 80 UTF-16 units, no control, format or unassigned character), or its id
 * when nothing is left. A name Biz does not take would drop the bot's signature from what it writes.
 */
function signature(name, id) {
  const clean = String(name ?? '').replace(/\p{C}+/gu, ' ').replace(/\s+/g, ' ').trim();
  // A cut through a surrogate pair leaves half of it, itself a \p{C}.
  return clean.slice(0, 80).replace(/\p{Cs}$/u, '').trim() || id.slice(0, 80);
}

const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** This project's bots, as OpenMausBot lists them on the project's own port. */
function projectBots(env = process.env) {
  const port = env.FYSO_OMB_PORT || '';
  if (!/^[0-9]{1,5}$/.test(port) || +port < 1 || +port > 65535) throw Error('bots_unavailable');
  try {
    const listed = JSON.parse(require('./omb.cjs').ombExec(['bots', '--port', port, '--json'], {timeout: 10000, root: env.FYSO_ROOT || process.cwd()}));
    return (listed.bots || []).filter(bot => BOT_ID.test(bot?.id ?? '') && typeof bot.name === 'string').map(bot => ({id: bot.id, name: bot.name}));
  } catch { throw Error('bots_unavailable'); }
}

const WRITES_NOTES = new Set(['crear_nota', 'reemplazar_nota']);
/** `{id, nombre}` of this conversation's bot for Biz to sign a note with, or null where the platform cannot tell. */
function botSignature(origin, env) {
  try {
    const bot = origin && projectBots(env).find(item => item.id === origin.bot);
    return bot ? {id: bot.id, nombre: signature(bot.name, bot.id)} : null;
  } catch { return null; }
}

/**
 * Relay to Biz with the environment's own connection, rebuilding the client when the credential changes; retry once after a
 * 401. `start()` is the text initialize answers with. A note says which bot wrote it where that is known (`signed`).
 */
function upstream({env = process.env, credential = () => biz.token(env), connect = (origin, c) => biz.client(origin, c.token, fetch, {oauth: c.oauth}),
  grants = () => require('./auth.cjs').store({env}), origin = null, signed = () => botSignature(origin, env), deadline = START_DEADLINE} = {}) {
  let current = null, author;
  async function open() {
    const c = await credential();
    if (current?.token !== c.token) {
      const mcp = connect(env.FYSO_BIZ_URL || '', c);
      const entry = current = {token: c.token, ready: mcp.initialize().then(() => mcp)};
      entry.ready.catch(() => { if (current === entry) current = null; });
    }
    return current.ready;
  }
  const attempt = async use => {
    try { return await use(await open()); } catch (error) {
      if (error.message !== 'access_denied') throw error;
      // A revoked or rotated access token: Biz rejected it before running anything.
      current = null;
      return use(await open());
    }
  };
  const relay = (method, params) => {
    if (method === 'tools/call' && WRITES_NOTES.has(params?.name)) {
      // Asked again while unknown: one failed lookup must not leave the whole conversation unsigned.
      author ??= signed();
      if (author) params = {...params, _meta: {'fyso.biz/bot': author}};
    }
    return attempt(mcp => mcp.request(method, params));
  };
  /** What this environment adds to Biz's tools: preparing a draft for a teammate. Null while Biz has no collaboration. */
  relay.collaboration = () => collaboration.offer(env, origin);
  relay.start = (reserved = 0) => startText({size: summarySize(env, reserved), deadline,
    // A personal token is another connection than the one the copy belongs to.
    kept: () => env.BOT_FYSO_BIZ_TOKEN ? null : grants().keptStart(CONTEXT_MAX_AGE),
    read: async () => {
      // The copy is filed under the connection it was read with, and dropped when that is no longer the one in use.
      const store = env.FYSO_DATA && !env.BOT_FYSO_BIZ_TOKEN ? grants() : null, key = store?.startKey();
      let context;
      try { context = await attempt(mcp => askContext(mcp, summarySize(env, reserved))); } catch (error) {
        if (!outage(error)) store?.dropStart();
        throw error;
      }
      if (!context) store?.dropStart();
      else try { store?.keepStart(key, context); } catch { /* no copy for the next outage; this conversation has the text */ }
      return context;
    }});
  return relay;
}

/** This conversation's bot from the core, with its task where the core knows it, or null: an older framework has no turn origin. */
function pinnedOrigin({env = process.env, pid = process.pid, root = env.FYSO_ROOT || process.cwd()} = {}) {
  let core;
  try { core = require(path.join(root, 'framework/scripts/turn-origin.cjs')); } catch { return null; }
  try {
    const origin = core.origin({env, pid});
    return BOT_ID.test(origin?.bot ?? '') ? {bot: origin.bot, ...(BOT_ID.test(origin.task ?? '') && {task: origin.task})} : null;
  } catch { return null; }
}

async function listTools(relay, params) {
  const result = await relay('tools/list', params || {});
  return {...result, tools: (Array.isArray(result.tools) ? result.tools : []).filter(tool => ALLOWED.has(tool?.name))};
}

/** Handle one JSON-RPC message; returns the response, or null for notifications. */
async function handle(message, relay) {
  const {id, method, params} = message || {};
  if (id === undefined || id === null) return null;
  const reply = result => ({jsonrpc: '2.0', id, result});
  const fail = (code, text, data) => ({jsonrpc: '2.0', id, error: {code, message: text, ...(data && {data})}});
  try {
    if (method === 'initialize') {
      const asked = params?.protocolVersion, hint = relay.collaboration?.()?.hint;
      const text = relay.start ? await relay.start(hint ? hint.length + 2 : 0) : STATIC;
      return reply({protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: {tools: {}},
        serverInfo: {name: 'fyso-biz', version: '0.3.0'},
        instructions: hint ? `${hint}\n\n${text}` : text});
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') {
      const listed = await listTools(relay, params?.cursor ? {cursor: params.cursor} : {});
      const extra = !params?.cursor && relay.collaboration?.()?.tool;
      return reply(extra ? {...listed, tools: [...listed.tools, extra]} : listed);
    }
    if (method === 'tools/call') {
      const name = params?.name, team = name === collaboration.NAME && relay.collaboration?.();
      // Local: a draft for the person to review. Nothing reaches Biz from here.
      if (team) {
        try { return reply({content: [{type: 'text', text: team.prepare(params.arguments)}]}); } catch (error) {
          const code = ['invalid_input', 'too_many_drafts'].includes(error.message) ? error.message : 'draft_not_saved';
          return reply({isError: true, content: [{type: 'text', text: `${code}: ${DRAFT_FAILURES[code]}`}]});
        }
      }
      if (typeof name !== 'string' || !ALLOWED.has(name)) {
        return fail(INVALID, `Tool not available to project bots: ${String(name).slice(0, 100)}. This proxy allows reads, selected proposals and the request work cycle; decisions stay with a person in Fyso Business.`);
      }
      // Cloud requests are authorized and queued by Biz in the same call.
      // Do not let a proposal bypass the person's execution decision.
      if (name === 'crear_solicitud' && params.arguments?.ejecutor === 'fyso_cloud') {
        return fail(INVALID, 'Cloud execution requires a person in Fyso Business.');
      }
      if (name === 'listar_propuestas_contexto' && !ownProposals(params.arguments)) {
        return fail(INVALID, `Fyso Biz: own_proposals_only. ${OWN_PROPOSALS_HINT}`, {code: 'own_proposals_only', hint: OWN_PROPOSALS_HINT});
      }
      return reply(await relay('tools/call', {name, arguments: params.arguments || {}}));
    }
    return fail(NOT_FOUND, `Method not supported: ${String(method).slice(0, 100)}`);
  } catch (error) {
    if (error.rpc) return {jsonrpc: '2.0', id, error: error.rpc};
    const code = biz.ERRORS.includes(error.message) ? error.message : 'connection_failed';
    return fail(INTERNAL, `Fyso Biz: ${code}`);
  }
}

/** Newline-delimited JSON-RPC over stdio (the MCP stdio transport). */
function serve({input = process.stdin, output = process.stdout, relay = upstream()} = {}) {
  let buffer = '';
  const write = message => message && output.write(`${JSON.stringify(message)}\n`);
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buffer += chunk;
    let line;
    while ((line = buffer.indexOf('\n')) >= 0) {
      const text = buffer.slice(0, line).trim(); buffer = buffer.slice(line + 1);
      if (!text) continue;
      let message;
      try { message = JSON.parse(text); } catch { write({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}}); continue; }
      handle(message, relay).then(write, () => {});
    }
  });
}

function configureNetwork(net) {
  // The default address-family race can exhaust all reachable addresses before
  // a slow TLS connection opens. Keep the existing overall request deadline.
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < 3000) net.setDefaultAutoSelectFamilyAttemptTimeout(3000);
}

module.exports = {ALLOWED, CONTEXT_MAX_AGE, handle, listTools, upstream, pinnedOrigin, signature, serve, configureNetwork};
if (require.main === module) {
  configureNetwork(require('node:net'));
  // Pinned before stdin is read: the engine deletes the descriptor the origin comes from once the first turn settles.
  serve({relay: upstream({origin: pinnedOrigin()})});
}
