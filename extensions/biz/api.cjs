// Same-origin panel API (framework D79): the gateway forwards /api/ext/biz/<path> to this
// handler on a private socket, behind the project's web login. Reads only, plus logout;
// downloading a team stays a Dagu workflow because it commits to the repository.
const biz = require('./biz.cjs'), auth = require('./auth.cjs'), shared = require('./context-share.cjs');

const SESSION_TTL = 10 * 60 * 1000;
// Errors after which a fresh MCP session (and a refreshed token) may succeed.
const RETRY = new Set(['remote_unavailable', 'access_denied', 'invalid_response']);

const MAIL_ACTIONS = ['activate', 'deactivate', 'reset'];
// What Biz receives for a mailbox action. Names come from this project's OpenMausBot and
// configuration, not from the browser: Biz builds the readable address from them
// (<agent>-<project>-<code>@…). `null`: the bot does not exist here.
function mailboxRequest(action, bot, info, env = process.env) {
  if (action === 'deactivate') return {bot};
  if (!info || (action === 'activate' && !info.thread)) return null;
  const names = {name:info.name, project:env.FYSO_PROJECT_NAME || env.FYSO_PROJECT || undefined};
  return action === 'activate' ? {bot, thread:info.thread, ...names} : {bot, ...names};
}

async function updateMailbox(req, send, action, env) {
  if (!req.headers['content-type']?.startsWith('application/json')) return send(415,{error:'invalid_input'});
  try {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2048) return send(400,{error:'invalid_input'});
    }
    const {bot} = JSON.parse(raw);
    if (typeof bot !== 'string' || !bot) return send(400,{error:'invalid_bot'});
    const info = action === 'deactivate' ? null : await botInfo(bot, env.FYSO_OMB_PORT);
    const payload = mailboxRequest(action, bot, info, env);
    if (!payload) return send(400,{error:'invalid_bot'});
    return send(200, await require('./email.cjs').remote(action, payload, env));
  } catch {
    return send(502,{error:'agent_mail_unavailable'});
  }
}

async function botInfo(bot, port) {
  if (!/^[0-9]{1,5}$/.test(port || '') || +port < 1 || +port > 65535) throw Error('missing_project_port');
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const [command, args] = require('./omb.cjs').omb(['bots','--port',port,'--json']);
  const {stdout} = await exec(command,args,{timeout:10000,windowsHide:true});
  const found = JSON.parse(stdout).bots.find(item=>item.id === bot);
  return found ? {thread:found.activeTaskId, name:found.name} : null;
}

// Viewer scope (viewer.cjs): `null` serves everything (managed access off, administrators, local callers); otherwise only the
// departments of the signed-in person, and writes only where they are Leader or Member.
const allowed = (scope, id) => !scope || scope.departments.has(id);
const writable = (scope, id) => !scope || scope.departments.get(id)?.write === true;
const refuse = () => Error('department_not_allowed');
// A person with no department at all (an empty scope) reaches none of the department routes, and Biz is not contacted.
const SCOPED_ROUTES = new Set(['GET /teams', 'GET /context', 'GET /department', 'GET /objective', 'GET /work', 'GET /requests', 'GET /request', 'GET /notes', 'GET /wiki', 'GET /wiki/page']);
// The departments the person may see, with their role, instead of every department the connection reaches.
function scopedContext(data, scope) {
  if (data.department && !allowed(scope, data.department)) throw refuse();
  const rows = data.departments.filter(d => allowed(scope, d.id)).map(d => ({...d, role:scope.departments.get(d.id).role, write:scope.departments.get(d.id).write}));
  return {...data, departments:rows};
}

function api({env = process.env, transport = fetch, now = Date.now, viewer = async () => null, root = process.cwd(), scan = shared.scanText} = {}) {
  // One MCP session and tool catalog reused across reads: initialize + tools/list cost
  // two round trips that each panel read paid before.
  let cached;
  const open = () => {
    if (cached && now() - cached.at < SESSION_TTL) return cached.session;
    const session = (async () => {
      const credential = await biz.token(env);
      const mcp = biz.client(env.FYSO_BIZ_URL || '', credential.token, transport, {oauth:credential.oauth});
      await mcp.initialize();
      const tools = await mcp.tools();
      return {origin:mcp.origin, call:mcp.call, initialize:async () => {}, tools:async () => tools};
    })();
    cached = {at:now(), session};
    session.catch(() => { if (cached?.session === session) cached = undefined; });
    return session;
  };
  const reset = () => { cached = undefined; };
  const withMcp = async read => {
    try { return await read(await open()); }
    catch (error) {
      if (!RETRY.has(error.message)) throw error;
      reset();
      return read(await open());
    }
  };
  const routes = {
    'GET /mail/addresses': () => require('./email.cjs').remote('addresses', undefined, env),
    // When the people sync is configured, the outcome of its last run (people-sync.cjs) as well.
    'GET /status': () => ({...biz.statusOf(env), ...require('./people-sync.cjs').status(env)}),
    // Asked live on every call, never from the cached session, so a revocation shows at once.
    'GET /access': () => biz.access(env, {transport, open: async () => {
      const credential = await biz.token(env);
      return biz.client(env.FYSO_BIZ_URL || '', credential.token, transport, {oauth:credential.oauth});
    }}),
    // A viewer sees only the Biz teams of their departments (viewer.cjs `teams`: Biz team ids); an empty scope never gets here.
    'GET /teams': async (query, scope) => {
      const data = await biz.overview(env, () => open()).catch(error => {
        if (RETRY.has(error.message)) { reset(); return biz.overview(env, () => open()); }
        throw error;
      });
      if (!scope || !Array.isArray(data.teams)) return data;
      const mine = new Set([...scope.departments.values()].flatMap(d => d.teams || []));
      return {...data, teams:data.teams.filter(team => mine.has(team.id))};
    },
    'GET /context': async (query, scope) => {
      let department = query.get('department') || '';
      if (scope) {
        if (department && !allowed(scope, department)) throw refuse();
        // One department of the person: open it, as Biz does for a single department.
        if (!department && scope.departments.size === 1) department = [...scope.departments.keys()][0];
      }
      // The requests of the summary are the viewer's departments' too, not every one the connection reaches.
      const data = await withMcp(mcp => biz.context(mcp, department, {departments:scope ? new Set(scope.departments.keys()) : null}));
      return scope ? scopedContext(data, scope) : data;
    },
    // A department's levers, people (when Biz offers them) and the local bots of its teams.
    'GET /department': async (query, scope) => {
      const id = query.get('department') || '';
      if (!allowed(scope, id)) throw refuse();
      return withMcp(mcp => biz.department(mcp, id, {root, teamIds:scope?.departments.get(id)?.teams}));
    },
    'GET /objective': async (query, scope) => {
      const id = query.get('id') || '', department = query.get('department') || '';
      // Refused before Biz is contacted, so a forbidden department is never a connection failure.
      if (!allowed(scope, department)) throw refuse();
      return withMcp(async mcp => {
        // The plan has no department of its own: the panel names it and Biz's context says whether the objective is its.
        if (scope && !await biz.objectiveIn(mcp, department, id)) throw refuse();
        return biz.vision(mcp, id);
      });
    },
    'GET /work': (query, scope) => withMcp(async mcp => {
      const result = await mcp.call('solicitudes_disponibles');
      if (!Array.isArray(result.solicitudes) || typeof result.agente !== 'string') throw Error('invalid_response');
      const available = result.solicitudes.filter(r => r.agenteDestino === result.agente && allowed(scope, r.departamentoId || r.departamento_id)).slice(0,100).map(r => ({id:r.id, title:r.titulo}));
      const status = require('./dispatch.cjs').status(env);
      if (!scope) return {...status, available, identity:result.agente};
      // Handoffs and skipped requests carry a department; those of other departments, or recorded without one, are not this person's.
      const mine = item => typeof item.department === 'string' && item.department !== '' && allowed(scope, item.department);
      return {...status, departments:Object.fromEntries(Object.entries(status.departments).filter(([id]) => allowed(scope, id))),
        entries:status.entries.filter(mine), skipped:status.skipped.filter(mine), available, identity:result.agente};
    }),
    // Requests of one department (or every one the viewer reads), each with its state; detail comes from GET /request.
    'GET /requests': async (query, scope) => {
      const department = query.get('department') || '';
      if (department && !allowed(scope, department)) return {requests:[], truncated:false};
      return withMcp(mcp => biz.requests(mcp, {department, departments:scope ? new Set(scope.departments.keys()) : null}));
    },
    'GET /request': async (query, scope) => {
      const result = await withMcp(mcp => biz.request(mcp, query.get('id') || '', {origin:require('./auth.cjs').origin(env.FYSO_BIZ_URL || '')}));
      // A request of a department the viewer does not read is as absent as one Biz does not show.
      if (!allowed(scope, result.department)) throw Object.assign(Error('tool_denied'), {bizCode:'not_found'});
      return result;
    },
    // Shared context: the notes of a department and of the organization, with who wrote them (Biz: buscar_contexto, ver_nota).
    'GET /notes': async (query, scope) => {
      const department = query.get('department') || '';
      if (department && !allowed(scope, department)) throw refuse();
      // Without a department, a viewer reads the notes of their own departments and the organization's, nothing else.
      const names = scope && !department ? new Set([...scope.departments.values()].map(d => d.name).filter(Boolean)) : null;
      return withMcp(async mcp => shared.listNotes(mcp, {department, departments:names, query:query.get('q') || '', type:query.get('type') || ''}, await mcp.tools()))
        .catch(error => { if (error.message === 'invalid_input') return {error:'invalid_input'}; throw error; });
    },
    // The project wiki (project/wiki/), the pages a person may share from.
    'GET /wiki': () => ({pages:shared.listPages(env)}),
    'GET /wiki/page': query => { const page = shared.readPage(query.get('path'), env); return page ? shared.proposal(page) : {error:'page_not_found'}; },
    'POST /logout': () => { auth.store({env}).logout(); reset(); return biz.statusOf(env); },
  };
  // A viewer that cannot be resolved sees nothing rather than everything.
  const scopeOf = async request => { try { return await viewer(request); } catch { return {departments:new Map()}; } };
  // One wiki fact becomes a Biz note, written with this project's own Biz session as the viewer's action.
  // Never retried: after an ambiguous answer the note may exist.
  const shareNote = async (req, send) => {
    let writing = false;
    try {
      let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 20000) throw Error('invalid_input'); }
      const data = shared.parseShare(JSON.parse(body));
      if (!writable(await scopeOf(req), data.department)) return send(200, {error:'department_not_allowed'});
      if (!shared.readPage(data.path, env)) return send(200, {error:'page_not_found'});
      scan([data.title, data.text, data.why], env.FYSO_ROOT || process.cwd());
      const mcp = await open();
      if (!(await mcp.tools()).some(tool => tool.name === 'crear_nota')) throw Error('context_not_supported');
      writing = true;
      const result = await mcp.call('crear_nota', {tipo:data.type, titulo:data.title, cuerpo:data.text, ...(data.why && {porque:data.why}), alcance:'departamento', departamento_id:data.department});
      if (!result || typeof result.id !== 'string') throw Error('uncertain');
      send(200, {id:result.id, type:result.tipo || data.type});
    } catch (error) {
      if (writing && error.message === 'tool_denied' && shared.SHARE_REFUSALS.includes(error.bizCode)) send(200, {error:'refused', code:error.bizCode});
      else if (writing) send(200, {error:'uncertain'});
      else send(200, {error:['invalid_input','secret_detected','secret_scan_failed','context_not_supported'].includes(error.message) ? error.message : 'operation_failed'});
    }
  };
  // Who receives each department's requests (project/biz-dispatch.json). The body travels through here, not through Dagu, because only
  // here is the viewer known: a person changes the departments they write in, and the default bot is for administrators.
  let configuring = Promise.resolve();
  const configureRouting = async (req, send) => {
    try {
      if (!req.headers['content-type']?.startsWith('application/json')) throw Error('invalid_input');
      let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 20000) throw Error('invalid_input'); }
      const data = JSON.parse(body);
      if (typeof data?.target !== 'string' || !data.departments || typeof data.departments !== 'object' || Array.isArray(data.departments) || typeof data.revision !== 'string') throw Error('invalid_input');
      const scope = await scopeOf(req);
      if (scope && !scope.departments.size) throw refuse();
      // One at a time, as the workflow's max_active_runs: each reads the file the previous one committed.
      const run = configuring.then(() => require('./dispatch-config.cjs').configure(env, {scope, request:{target:data.target, departments:data.departments, revision:data.revision}}));
      configuring = run.catch(() => {});
      send(200, await run);
    } catch (error) {
      send(200, {error:['invalid_input', 'invalid_bot', 'uncommitted_changes', 'invalid_config_file', 'department_not_allowed', 'config_changed', 'config_busy'].includes(error.message) ? error.message : 'operation_failed'});
    }
  };
  return async (req, res) => {
    const url = new URL(req.url, 'http://local');
    const route = routes[`${req.method} ${url.pathname}`];
    const send = (status, body) => {
      res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
      res.end(JSON.stringify(body));
    };
    const mailAction = url.pathname.startsWith('/mail/') && url.pathname.slice(6);
    if (req.method === 'POST' && MAIL_ACTIONS.includes(mailAction)) {
      return updateMailbox(req, send, mailAction, env);
    }
    if (req.method === 'POST' && url.pathname === '/work') {
      let creating = false;
      try {
        let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 20000) throw Error('invalid_input'); }
        const data = JSON.parse(body);
        const valid = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 10000;
        if (!valid(data.title) || !valid(data.instructions) || !valid(data.department) || (data.kr && !valid(data.kr)) || (data.lever && !valid(data.lever)) || (data.kr && data.lever)) throw Error('invalid_input');
        if (data.destination !== undefined && !DESTINATIONS.includes(data.destination)) throw Error('invalid_input');
        // The gateway checked the capability; which departments the person writes in is checked here (viewer.cjs).
        const scope = await scopeOf(req);
        if (!writable(scope, data.department)) throw refuse();
        const mcp = await open();
        // The department, objective, KR and lever must agree, for administrators too: Biz resolves a lever or KR by itself, not by the department sent.
        if ((data.kr || data.lever) && !(typeof data.objective === 'string' && await biz.anchorBelongs(mcp, {department:data.department, objective:data.objective, kr:data.kr, lever:data.lever}))) throw refuse();
        // `mine`: this environment's own agent. `department`: no destination, so an agent of a person who is Member or
        // Leader of the department takes it (Biz decides who; fyso-business #663).
        let destination = {};
        if (data.destination !== 'department') {
          const identity = await mcp.call('solicitudes_disponibles');
          if (!valid(identity.agente) || identity.agente.length > 120) throw Error('invalid_input');
          destination = {agente_destino:identity.agente};
        }
        const args = {ejecutor:'agente', ...destination, titulo:data.title.trim(), instrucciones:data.instructions.trim(), ...(data.lever ? {palanca_id:data.lever} : data.kr ? {key_result_id:data.kr} : {departamento_id:data.department})};
        // Never retry a business mutation after an ambiguous response.
        creating = true;
        const result = await mcp.call('crear_solicitud', args);
        if (!result || typeof result.id !== 'string') throw Error('uncertain');
        send(200, {id:result.id});
      } catch (error) {
        // A refusal Biz coded is a definite answer (nothing was created), never an uncertain write.
        if (creating && error.message === 'tool_denied' && WORK_REFUSALS.includes(error.bizCode)) send(200, {error:'refused', code:error.bizCode});
        else send(200, {error:['invalid_input', 'tool_denied', 'department_not_allowed'].includes(error.message) ? error.message : 'uncertain'});
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/context/share') return shareNote(req, send);
    if (req.method === 'POST' && url.pathname === '/dispatch/config') return configureRouting(req, send);
    if (!route) { send(404, {error:'not_found'}); return; }
    try {
      const scope = await scopeOf(req);
      if (scope && !scope.departments.size && SCOPED_ROUTES.has(`${req.method} ${url.pathname}`)) throw refuse();
      send(200, await route(url.searchParams, scope));
    }
    catch (error) {
      // Same structured failure the Dagu workflows print; never internal details.
      const code = error.bizCode === 'acceso_denegado' ? error.bizCode : biz.ERRORS.includes(error.message) ? error.message : 'operation_failed';
      send(200, {error:code, ...(error.bot && {bot:error.bot}), ...(url.pathname === '/teams' && {connection:biz.statusOf(env)})});
    }
  };
}

const DESTINATIONS = ['mine', 'department'];
// Refusals `crear_solicitud` answers with a code (fyso-business src/mcp/build-server.ts and mensajes-agente-destino.ts).
const WORK_REFUSALS = ['palanca_disparo_unico','palanca_no_aprobada','palanca_cortada','not_found','objetivo_pausado','acceso_denegado','key_result_inexistente','departamento_inexistente','departamento_requerido',
  'destino_invalido','destino_retirado','ejecutor_requerido','parametro_invalido','parametro_requerido','agente_desconocido','agente_ambiguo','agente_sin_alcance','agentes_oauth_no_disponibles'];
module.exports = {api, mailboxRequest, WORK_REFUSALS};
