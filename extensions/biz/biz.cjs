// Thin read-only MCP adapter. Business rules and authorization remain in Biz.
const LIMIT = 100;
const auth = require('./auth.cjs');
// Personal `fyb_` tokens use /api/mcp; OAuth grants use the provider's /mcp route.
function endpoint(origin, oauth = false) {
  return `${auth.origin(origin)}${oauth ? '/mcp' : '/api/mcp'}`;
}
function client(origin, token, transport = fetch, {oauth = false} = {}) {
  const url = endpoint(origin, oauth);
  if (!token || /[\r\n]/.test(token)) throw Error('missing_token');
  let id = 0, session, protocol = '2025-03-26';
  // Retain only a short machine code. A provider's error description may echo credentials.
  const bizCode = value => {
    if (typeof value !== 'string' || !value) return undefined;
    return /^[a-z][a-z0-9_-]{0,63}$/.test(value) && !value.includes(token) && !value.startsWith('fyb_')
      ? value : '[redacted]';
  };
  async function rpc(method, params, notification = false) {
    let response; const requestId = notification ? undefined : ++id;
    try {
      response = await transport(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(30000), headers:{
        'Content-Type':'application/json', Accept:'application/json, text/event-stream',
        Authorization:`Bearer ${token}`, ...(session ? {'Mcp-Session-Id':session} : {}),
        'MCP-Protocol-Version':protocol,
      }, body:JSON.stringify({jsonrpc:'2.0', ...(!notification && {id:requestId}), method, params})});
    } catch { throw Error('connection_failed'); }
    if (!response.ok) {
      const error = Object.assign(Error(response.status === 401 || response.status === 403 ? 'access_denied' : 'remote_unavailable'),
        {status: response.status});
      // HTTP failures keep their status even if the proxy's body is empty, malformed or unreadable.
      const reader = response.body?.getReader();
      try {
        let text = '';
        const decoder = new TextDecoder();
        while (reader) {
          const {done, value} = await reader.read();
          if (done) break;
          text += decoder.decode(value, {stream:true});
          if (text.length > 4096) break;
        }
        const body = JSON.parse(text);
        error.bizCode = bizCode(body?.error?.code ?? body?.error);
      } catch { /* the status is still available */ }
      finally { await reader?.cancel().catch(() => {}); }
      throw error;
    }
    session = response.headers.get('mcp-session-id') || session;
    if (notification) { await response.body?.cancel(); return; }
    // Read JSON and SSE responses with a size bound and a request timeout.
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const chunk = await reader.read().catch(() => { throw Error('connection_failed'); });
      if (chunk.done) break;
      text += decoder.decode(chunk.value, {stream:true});
      if (text.length > 4_000_000) { await reader.cancel(); throw Error('response_too_large'); }
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        for (const frame of text.split(/\r?\n\r?\n/).slice(0,-1)) {
          const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
          if (!data) continue;
          let message; try { message = JSON.parse(data); } catch { throw Error('invalid_response'); }
          if (message.id === requestId) { await reader.cancel(); return unwrap(message); }
        }
      }
    }
    try { return unwrap(JSON.parse(text)); } catch(e) { if (e.message === 'remote_error') throw e; throw Error('invalid_response'); }
  }
  const unwrap = message => {
    // The JSON-RPC error stays attached for callers that relay it (mcp-proxy.cjs).
    // Biz refuses with its code first (`acceso_denegado: …`); keep only that code, as for a denied tool.
    if (message.error) throw Object.assign(Error('remote_error'), {rpc:message.error,
      bizCode: bizCode(/^([a-z][a-z0-9_-]{0,63})(?=:|$)/.exec(String(message.error?.message ?? ''))?.[1])});
    if (!('result' in message)) throw Error('invalid_response');
    return message.result;
  };
  return {
    origin:new URL(url).origin,
    async initialize() {
      const result = await rpc('initialize', {protocolVersion:protocol, capabilities:{}, clientInfo:{name:'fyso-biz-extension',version:'0.1.0'}});
      protocol = result.protocolVersion;
      await rpc('notifications/initialized', {}, true);
    },
    /** One raw JSON-RPC request, for callers that relay results unchanged. */
    request:(method, params) => rpc(method, params),
    async tools() {
      const all = []; let cursor;
      for (let page=0;page<20;page++) {
        const result = await rpc('tools/list', cursor ? {cursor} : {});
        if (!Array.isArray(result.tools)) throw Error('invalid_response');
        all.push(...result.tools); cursor = result.nextCursor;
        if (!cursor) return all;
      }
      throw Error('incomplete_catalog');
    },
    async call(name, args = {}) {
      const result = await rpc('tools/call', {name, arguments:args});
      // Keep Biz's own error code (for example `version_conflict`) for the caller, never as output.
      if (result.isError) {
        const detail = list(result.content).filter(c=>c.type === 'text').map(c=>String(c.text)).join('\n').slice(0,500);
        const code = /^([a-z][a-z0-9_-]{0,63})(?=:|$)/.exec(detail)?.[1];
        throw Object.assign(Error('tool_denied'), {detail, bizCode: bizCode(code)});
      }
      if (result.structuredContent) return result.structuredContent;
      try { return JSON.parse(result.content.filter(c=>c.type === 'text').map(c=>c.text).join('\n')); }
      catch { throw Error('invalid_response'); }
    },
  };
}
const list = value => Array.isArray(value) ? value : [];
const string = value => typeof value === 'string' ? value.slice(0,500) : '';
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
// Mirrors Biz's progresKr/calcularAvanceObjetivo (src/modules/objetivos/calcular-avance.ts): a fraction in [0,1].
// No baseline yet (initial or current null) means no measurable progress, exactly as in Biz.
function krProgress(initial, current, target) {
  if (initial === null || current === null || target === null) return 0;
  if (initial === 0 && target === 1) return current >= 1 ? 1 : 0;
  const range = target - initial;
  if (range === 0) return current >= target ? 1 : 0;
  return Math.max(0, Math.min(1, (current - initial) / range));
}
const named = item => ({id:string(item.id), name:string(item.nombre || item.titulo)});
const state = item => ({...named(item), status:string(item.estado)});
async function collect(mcp, department = '') {
  await mcp.initialize();
  const tools = await mcp.tools(), names = new Set(tools.map(t=>t.name));
  if (!names.has('contexto')) throw Error('context_not_supported');
  const context = await mcp.call('contexto', department ? {departamento_id:department} : {});
  const selected = context.departamento?.id || '';
  // Biz lists the available departments only while none is chosen. With one chosen, ask for the list again so the person can
  // move to another department instead of finding the picker replaced by the one they are in.
  let available = list(context.departamentos_disponibles);
  if (selected && !available.length) {
    try { available = list((await mcp.call('contexto', {})).departamentos_disponibles); } catch { /* the chosen department stays */ }
  }
  const departments = available.map(named);
  if (context.departamento && !departments.some(d => d.id === selected)) departments.push(named(context.departamento));
  if (department && selected !== department) throw Error('department_mismatch');
  const warnings = [], capabilities = {};
  // Optional reads stay separate from core context. A denied tool never empties
  // an otherwise healthy context or fabricates an empty supported capability.
  const optional = async (key, name, args = {}) => {
    if (!names.has(name)) {capabilities[key] = 'unavailable'; return null;}
    try { const data = await mcp.call(name,args); capabilities[key]='available'; return data; }
    catch {capabilities[key]='failed'; warnings.push(key); return null;}
  };
  const requests = await optional('requests','listar_solicitudes');
  capabilities.levers = tools.some(t=>t.name === 'vision_objetivo' && t.annotations?.readOnlyHint === true) ? 'available' : 'unavailable';
  capabilities.alignment = names.has('vision_objetivo') ? 'available' : 'unavailable';
  const rawRequests = [...list(requests?.local),...list(requests?.cloud)].filter(r=> !selected || (r.departamentoId || r.departamento_id) === selected);
  const kpis = list(context.kpis);
  // Biz's `contexto` summarizes an objective with the number of its key results; `listar_objetivos` carries the key results
  // themselves (initial, current and target values), which the progress is computed from.
  let objectives = list(context.objetivos);
  if (selected && objectives.some(o => !Array.isArray(o.keyResults)) && names.has('listar_objetivos')) {
    const full = new Map(list(await optional('objectives', 'listar_objetivos', {departamento_id:selected, estado:'activo'})).map(o => [o?.id, o]));
    objectives = objectives.map(o => Array.isArray(o.keyResults) ? o : {...o, keyResults:list(full.get(o.id)?.keyResults)});
  }
  return {
    collectedAt:new Date().toISOString(), organization:string(context.organizacion), url:mcp.origin, departments, department:selected,
    capabilities, warnings, toolCount:tools.length,
    truncated:[kpis,objectives,rawRequests].some(items=>items.length>LIMIT) || objectives.some(o=>list(o.keyResults).length>LIMIT),
    kpis:kpis.slice(0,LIMIT).map(k=>({...state(k),value:number(k.valor_actual), unit:string(k.unidad), target:number(k.umbral), targetMax:number(k.umbral_max), operator:string(k.operador), window:number(k.ventana_dias), measuredAt:string(k.medido_en)})),
    objectives:objectives.slice(0,LIMIT).map(o=>{
      const all = list(o.keyResults).map(kr=>({...state(kr),kpiId:string(kr.kpi_id),initial:number(kr.valor_inicial),value:number(kr.valor_actual),target:number(kr.meta)}))
        .map(kr=>({...kr,progress:krProgress(kr.initial,kr.value,kr.target)}));
      return {...state(o), progress:all.length ? all.reduce((sum,kr)=>sum+kr.progress,0)/all.length : 0, keyResults:all.slice(0,LIMIT)};
    }),
    requests:rawRequests.slice(0,LIMIT).map(r=>({...state(r),status:string(r.estado || r.status),krId:string(r.keyResultId || r.key_result_id),executor:string(r.executor)})),
  };
}
async function vision(mcp, objectiveId) {
  if (!objectiveId || objectiveId.length > 200) throw Error('invalid_objective');
  await mcp.initialize();
  const tools = await mcp.tools();
  if (!tools.some(t=>t.name === 'vision_objetivo' && t.annotations?.readOnlyHint)) throw Error('vision_not_supported');
  const data = await mcp.call('vision_objetivo',{objetivo_id:objectiveId});
  if (data.objetivo?.id !== objectiveId) throw Error('objective_mismatch');
  return normalizeVision(data);
}
// Biz's `disparo` (vision_objetivo): `recurrente` carries `repeticion.tipo` (diaria, semanal, mensual) and `cuando`, the
// same schedule in words (fyso-business src/mcp/disparo-para-agente.ts). Nothing is invented when Biz sends less.
function recurrenceOf(disparo) {
  if (disparo?.tipo !== 'recurrente') return null;
  const kind = disparo.repeticion?.tipo;
  return {kind:['diaria','semanal','mensual'].includes(kind) ? kind : '', text:string(disparo.cuando)};
}
// `cambioPendiente` (src/modules/trabajo-por-objetivo/tipos.ts): a reinforcement (the fields it would change) or a cut, with the agent's reason.
function pendingOf(change) {
  if (change?.tipo !== 'refuerzo' && change?.tipo !== 'corte') return null;
  const fields = change.campos && typeof change.campos === 'object' ? change.campos : {};
  return {type:change.tipo === 'corte' ? 'cut' : 'reinforce', reason:string(change.porque),
    ...(change.tipo === 'refuerzo' && {fields:{name:string(fields.titulo), description:string(fields.queHace), hypothesis:string(fields.hipotesis),
      trigger:fields.disparo?.tipo === 'unico' ? 'single' : fields.disparo?.tipo === 'recurrente' ? 'recurring' : '', recurrence:recurrenceOf(fields.disparo)}})};
}
// `aprendizajes` of a palanca (src/modules/trabajo-por-objetivo/leer-plan.ts AprendizajeDelPlan), newest first.
const learning = a => ({id:string(a.id), requestId:string(a.solicitudId), tried:string(a.queSeProbo), expected:string(a.queSeEsperaba), measured:string(a.queSeMidio),
  conclusion:string(a.conclusion), author:string(a.autor), agent:string(a.autorAgente), at:string(a.creadoEn)});
const LEARNINGS = 10;
function normalizeVision(data) {
  return {objectiveId:string(data.objetivo.id), name:string(data.objetivo.nombre), paused:data.objetivo.pausado === true,
    pending:data.pendiente === true,
    checkin:data.checkin ? {status:string(data.checkin.estado), expectedAt:string(data.checkin.esperadoEn)} : null,
    levers:list(data.palancas).slice(0,LIMIT).map(p=>({...state(p), name:string(p.nombre || p.titulo || p.descripcion),
      krId:string(p.keyResultId || p.key_result_id),
      // Biz's `disparo`: `unico` (one request, made by the approval) or `recurrente`. '' when this Biz does not say.
      trigger:p.disparo?.tipo === 'unico' ? 'single' : p.disparo?.tipo === 'recurrente' ? 'recurring' : '',
      recurrence:recurrenceOf(p.disparo),
      description:string(p.queHace), hypothesis:string(p.hipotesis), assignment:string(p.asignacion?.a), assignee:string(p.asignacion?.nombre),
      pendingChange:pendingOf(p.cambioPendiente), cutReason:string(p.motivoCorte),
      // `proximaRonda` is only present on a recurring approved or reinforced palanca.
      nextRound:p.proximaRonda?.fecha ? {at:string(p.proximaRonda.fecha), automatic:p.proximaRonda.laCreaElAgendador === true} : null,
      learnings:list(p.aprendizajes).slice(0,LEARNINGS).map(learning),
      requests:list(p.ultimasSolicitudes).slice(0,10).map(r=>({...state(r), executor:string(r.ejecutor), createdAt:string(r.creadaEn), round:string(r.rondaPrevista)}))})),
    decisions:list(data.decisionesAbiertas).slice(0,LIMIT).map(d=>({...state(d),name:string(d.pregunta || d.titulo || d.descripcion)})),
    truncated:list(data.palancas).length>LIMIT || list(data.decisionesAbiertas).length>LIMIT || list(data.palancas).some(p=>list(p.ultimasSolicitudes).length>10 || list(p.aprendizajes).length>LEARNINGS),
  };
}
// People of a department, only when Biz offers `listar_personas_departamento` (release item B4; absent today).
const PEOPLE_ROLES = new Set(['lider', 'miembro', 'lectura']);
const personRole = value => { const id = string(value?.id ?? value); return PEOPLE_ROLES.has(id) ? id : id ? 'custom' : ''; };
const person = p => ({id:string(p.id || p.persona_id), name:string(p.nombre), role:personRole(p.rol)});
const MAX_OBJECTIVES_READ = 20;
/**
 * What the department view adds to the context: the levers of its objectives (one `vision_objetivo` per objective, each
 * normalized as in the objective plan), the people when Biz offers them, and the local bots of its Biz teams (`teamIds`,
 * from the project's team sync state). Optional reads never fail the whole read.
 */
async function department(mcp, id, {root = process.cwd(), teamIds} = {}) {
  if (!id || id.length > 200) throw Error('unknown_department');
  await mcp.initialize();
  const tools = await mcp.tools(), names = new Set(tools.map(t=>t.name));
  if (!names.has('contexto')) throw Error('context_not_supported');
  const warnings = [];
  const context = await mcp.call('contexto', {departamento_id:id});
  if (context.departamento?.id !== id) throw Error('department_mismatch');
  const leversSupported = tools.some(t=>t.name === 'vision_objetivo' && t.annotations?.readOnlyHint === true);
  const levers = [];
  if (leversSupported) {
    for (const o of list(context.objetivos).slice(0,MAX_OBJECTIVES_READ)) {
      try {
        const plan = normalizeVision(await mcp.call('vision_objetivo', {objetivo_id:string(o.id)}));
        for (const lever of plan.levers) levers.push({...lever, objectiveId:plan.objectiveId, objectiveName:plan.name});
      } catch { warnings.push('levers'); }
    }
  }
  let people = {supported:false, list:[]};
  if (names.has('listar_personas_departamento')) {
    try {
      const result = await mcp.call('listar_personas_departamento', {departamento_id:id});
      people = {supported:true, list:list(result.personas).slice(0,LIMIT).map(person)};
    } catch { people = {supported:true, list:[]}; warnings.push('people'); }
  }
  let ids = teamIds;
  if (!ids && names.has('departamentos_framework')) {
    try {
      const found = list((await mcp.call('departamentos_framework', {})).departamentos).find(d=>string(d.departamento_id) === id);
      ids = list(found?.equipos).map(t=>string(t.equipo_id));
    } catch { warnings.push('bots'); }
  }
  return {department:id, levers, leversSupported, people, bots:localBots(root, ids ?? []), warnings:[...new Set(warnings)],
    truncated:list(context.objetivos).length > MAX_OBJECTIVES_READ};
}
/** The bots the project holds for those Biz teams, from `project/biz-teams.json` (team sync state). */
function localBots(root, teamIds) {
  const wanted = new Set(teamIds), found = [];
  const state = require('./teams-sync.cjs').readState(root);
  for (const [team, record] of Object.entries(state.departments)) {
    if (!wanted.has(string(record?.equipoId))) continue;
    for (const bot of list(record.bots)) found.push({name:string(bot), team});
  }
  return found;
}
/** Whether the KR or lever the panel asked to anchor work on belongs to the objective, and the objective to the department. */
async function anchorBelongs(mcp, {department:id, objective, kr, lever}) {
  await mcp.initialize();
  const found = list((await mcp.call('contexto', {departamento_id:id})).objetivos).find(o=>o.id === objective);
  if (!found) return false;
  if (kr) {
    // `contexto` only counts the key results of an objective; `listar_objetivos` lists them.
    const keyResults = Array.isArray(found.keyResults) ? found.keyResults
      : list(list(await mcp.call('listar_objetivos', {departamento_id:id, estado:'activo'})).find(o=>o?.id === objective)?.keyResults);
    return keyResults.some(k=>k.id === kr);
  }
  if (lever) return list((await mcp.call('vision_objetivo', {objetivo_id:objective})).palancas).some(p=>p.id === lever);
  return true;
}
/** Whether an objective is one of a department's. */
async function objectiveIn(mcp, id, objective) {
  return anchorBelongs(mcp, {department:id, objective});
}
module.exports = {client, collect, endpoint, vision, normalizeVision, krProgress, department, anchorBelongs, objectiveIn};
// --- Requests of a department (`listar_solicitudes`, `ver_solicitud`) --------------------------------------------
// States the panel shows: pending, in_progress, question (waits for a person), done, failed.
const WAITING = new Set(['blocked', 'awaiting_feedback']);
const first = (...values) => values.find(value => typeof value === 'string' && value) || '';
function lastUpdate(updates) {
  return list(updates).filter(u => u && typeof u === 'object').reduce((latest, u) =>
    !latest || Date.parse(u.ocurrioEn) >= Date.parse(latest.ocurrioEn) ? u : latest, null);
}
/** One state from Biz's task state and the executor's last reported status (a pending task has no live execution). */
function requestState({estado, supervisor, attention}) {
  if (estado === 'done') return 'done';
  if (estado === 'failed' || estado === 'cancelled') return 'failed';
  if (estado === 'pending' || estado === 'draft' || !estado) return 'pending';
  if (estado === 'awaiting_acceptance' || attention === true || WAITING.has(supervisor)) return 'question';
  return supervisor === 'failed' ? 'failed' : 'in_progress';
}
/** Biz's own page for a request, where a person answers or decides. */
const requestLink = (origin, id) => `${origin}/trabajo?solicitud=${encodeURIComponent(id)}`;
function normalizeRequest(r) {
  const updates = list(r.supervisorUpdates), last = lastUpdate(updates);
  const state = requestState({estado:string(r.estado || r.status), supervisor:string(last?.estado || r.supervisorStatus), attention:r.needsAttention});
  return {id:string(r.id), title:string(r.titulo), state, department:first(r.departamentoId, r.departamento_id), krId:first(r.keyResultId, r.key_result_id),
    leverId:first(r.palancaId, r.palanca_id), agent:first(r.agenteNombre, r.agenteDestino?.nombre), requestedBy:string(r.solicitadoPor),
    createdAt:string(r.createdAt), updatedAt:string(r.supervisorUpdatedAt || last?.ocurrioEn || r.createdAt)};
}
/**
 * The requests Biz lists for this connection, newest first. `departments` (a Set of ids, or null for all) narrows them
 * to the departments the viewer may read; `department` to one. Planning tasks, hidden and department-less ones are left out.
 */
async function requests(mcp, {department = '', departments = null} = {}) {
  await mcp.initialize();
  const data = await mcp.call('listar_solicitudes');
  const all = [...list(data.local), ...list(data.cloud)].filter(r => r && typeof r === 'object' && r.oculta !== true && r.runnerTaskKind !== 'plan_objetivo').map(normalizeRequest)
    .filter(r => r.id && r.department && (!departments || departments.has(r.department)) && (!department || r.department === department));
  all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {requests:all.slice(0, LIMIT), truncated:all.length > LIMIT};
}
const evidenceOf = value => {
  const text = string(value);
  try { const url = new URL(text); if (['https:', 'http:'].includes(url.protocol)) return {name:decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) || url.hostname), url:url.href}; } catch { /* a plain name */ }
  return {name:text};
};
/** One request with its progress (`ver_solicitud`): steps oldest first, evidence and whether it waits for a person. */
async function request(mcp, id, {origin = ''} = {}) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id || '')) throw Error('invalid_request');
  await mcp.initialize();
  const data = await mcp.call('ver_solicitud', {solicitud_id:id});
  if (data.id !== id) throw Error('request_mismatch');
  const waiting = requestState({estado:string(data.estado), supervisor:string(data.estadoSupervisor)}) === 'question';
  return {id, department:string(data.departamentoId), state:requestState({estado:string(data.estado), supervisor:string(data.estadoSupervisor)}), waiting,
    agent:first(data.tomadaPor, data.agenteDestino), objective:data.objetivo ? string(data.objetivo.nombre) : '', requestedBy:string(data.solicitadaPor),
    createdAt:string(data.creadaEn),
    steps:list(data.actividad).slice(0, 50).map(a => ({at:string(a.ocurrioEn), status:string(a.estado), text:string(a.mensaje)})).reverse(),
    plan:list(data.plan?.pasos).slice(0, 50).map(p => ({title:string(p.titulo), status:string(p.estado)})),
    evidence:list(data.evidencia).slice(0, 50).map(evidenceOf), link:requestLink(origin, id)};
}
Object.assign(module.exports, {requests, request, normalizeRequest, requestState, requestLink});

const ERRORS = ['invalid_origin','missing_token','access_denied','remote_unavailable','connection_failed','response_too_large','invalid_response','remote_error','tool_denied','incomplete_catalog','context_not_supported','context_sync_busy','department_mismatch',
  'not_connected','oauth_not_supported','refresh_busy','teams_not_supported','unsupported_format','invalid_export','invalid_team_file','name_conflict','no_model','team_conflict','uncommitted_changes','secret_detected','secret_scan_failed','unsafe_path','name_taken',
  'templates_not_supported','publish_not_supported','unknown_department','version_conflict','conflict','no_package','departamento_requerido','acceso_denegado','unexpected_response',
  'invalid_request','request_mismatch','proposals_not_supported','department_not_allowed','linked_to_biz','not_renamed','not_published','biz_http_error','operation_failed'];
// A personal token (sops) wins; otherwise the grant from the panel's OAuth login.
async function token(env = process.env, {transport = fetch} = {}) {
  if (env.BOT_FYSO_BIZ_TOKEN) return {token:env.BOT_FYSO_BIZ_TOKEN, oauth:false};
  return {token:await auth.store({env, transport}).accessToken(), oauth:true};
}
async function teams(mcp, {root = process.cwd()} = {}) {
  await mcp.initialize();
  if (!(await mcp.tools()).some(t=>t.name === 'listar_equipos')) throw Error('teams_not_supported');
  // Matched by Biz team id: synchronized departments and older downloads alike (teams-sync.cjs).
  const result = await mcp.call('listar_equipos'), local = require('./teams-sync.cjs').links(root);
  return {teams:list(result.equipos).slice(0,LIMIT).map(e=>({id:string(e.id), slug:string(e.slug), name:string(e.nombre), description:string(e.descripcion), version:number(e.version), agents:number(e.agentes), skills:number(e.skills),
    localVersion:local[string(e.id)]?.version ?? null, department:local[string(e.id)]?.department ?? null, ...(local[string(e.id)]?.managed && {managed:true})}))};
}
async function prepareTeam(mcp, teamId, {root = process.cwd(), scan} = {}) {
  if (!teamId || teamId.length > 200) throw Error('invalid_export');
  await mcp.initialize();
  if (!(await mcp.tools()).some(t=>t.name === 'exportar_equipo')) throw Error('teams_not_supported');
  const team = require('./team.cjs'), fs = require('node:fs'), path = require('node:path');
  const plan = team.plan(await mcp.call('exportar_equipo', {equipo_id:teamId}));
  const current = fs.readFileSync(path.join(root, 'project/bots/team.yaml'), 'utf8');
  const proposed = team.proposeTeam(current, plan);
  const commit = team.writeFiles(plan, {root, scan});
  return {team:{...plan.source.equipo}, bots:plan.bots.map(b=>({name:b.name, title:b.title})), skills:plan.skillNames, commit,
    teamB64:Buffer.from(proposed).toString('base64'), teamBaseB64:Buffer.from(current).toString('base64')};
}
module.exports.teams = teams; module.exports.prepareTeam = prepareTeam; module.exports.token = token;
// How this project is connected, without contacting Biz.
function statusOf(env = process.env) {
  const state = env.BOT_FYSO_BIZ_TOKEN ? {connected:true, method:'token'} : {...auth.store({env}).status(), method:'oauth'};
  let login = null; try { login = auth.addresses(env).login; } catch { /* no gateway address */ }
  return {...state, url:auth.origin(env.FYSO_BIZ_URL || ''), login};
}
// With no department asked and only one available, open it in the same call.
async function context(mcp, department = '') {
  const first = await collect(mcp, department);
  return !department && !first.department && first.departments.length === 1 ? collect(mcp, first.departments[0].id) : first;
}
// Teams carry the connection, so the page needs one read to show either.
async function overview(env = process.env, open = async () => { const c = await token(env); return client(env.FYSO_BIZ_URL || '', c.token, fetch, {oauth:c.oauth}); }) {
  const connection = statusOf(env);
  if (!connection.connected) return {connection};
  return {connection, ...(await teams(await open()))};
}
Object.assign(module.exports, {statusOf, context, overview, ERRORS});
// `panel` reads the operation from the workflow parameter, from a fixed list only.
const PANEL_OPS = ['status','logout','teams','team-prepare','team-sync','team-publish','team-propose','team-rename'];
const commandOf = argv => argv[2] === 'panel' ? (PANEL_OPS.includes(process.env.FYSO_BIZ_OP) ? process.env.FYSO_BIZ_OP : 'status') : argv[2];
const sync = require('./teams-sync.cjs');
function publishDepartment(mcp, env = process.env, root = process.cwd()) {
  return sync.publish({mcp, root, department:env.FYSO_BIZ_LOCAL_DEPARTMENT || '', departmentId:env.FYSO_BIZ_DEPARTMENT_ID || ''});
}
module.exports.publishDepartment = publishDepartment;
/**
 * The structured code of a failed panel action. `connection_failed` is what the client itself throws for a network
 * failure; anything else that is not a coded error is not "could not reach Biz": an HTTP error keeps its status, the
 * rest is `operation_failed`. The detail names what Biz answered: the HTTP status and Biz's own code (`bizCode`).
 */
function failureOf(error, {panel = false} = {}) {
  if (panel && error?.bizCode === 'acceso_denegado') return {code:'acceso_denegado', detail:''};
  const http = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599;
  const code = ERRORS.includes(error?.message) ? error.message : http ? 'biz_http_error' : 'operation_failed';
  const said = [code === 'biz_http_error' ? `HTTP ${error.status}` : null, error?.bizCode].filter(Boolean).join(', ');
  return {code, detail: said ? ` (${said})` : ''};
}
/**
 * How to authorize again, for the failure that needs it: Biz refused the project's OAuth grant with `reauthorize_required`
 * (its embedded credential expired). The grant is replaced at the project's login (auth.cjs `addresses`); a personal token
 * has no such page. Null for every other failure, which keeps its code alone.
 */
function reauthorizeHint(error, env = process.env) {
  if (error?.message !== 'access_denied' || error.bizCode !== 'reauthorize_required' || env.BOT_FYSO_BIZ_TOKEN) return null;
  let login = null; try { login = auth.addresses(env).login; } catch { /* no gateway address */ }
  return `Fyso Biz: the project's authorization expired. Authorize again at ${login || 'the Fyso Biz page of the panel'} (Connect to Fyso Business), then run this command again.`;
}
Object.assign(module.exports, {failureOf, reauthorizeHint});

/**
 * Whether this environment's own connection still reaches Biz, asked live (GET /access on the panel socket; the desktop
 * app reads it). The agent's connection answers through MCP: Biz refuses a person who is not admin and has no
 * departments (`acceso_denegado`), and with the legacy project binding lists the project only while the person keeps a
 * level there. Without an agent connection, the managed-access grant answers through the access report (`frozen`: no
 * departments). Only Biz's explicit refusals mean lost access; anything else, a timeout included, is `unreachable`.
 */
async function access(env = process.env, {open, transport = fetch, deadline = 15000} = {}) {
  const checkedAt = new Date().toISOString();
  const verdict = (answer, extra = {}) => ({access:answer, checkedAt, ...extra});
  const unreachable = error => verdict('unreachable', {error:failureOf(error).code});
  // A refusal Biz names (`reauthorize_required`) travels as `reason`; the verdict set stays closed.
  const revoked = error => verdict('revoked', error?.bizCode === 'reauthorize_required' ? {reason:'reauthorize_required'} : {});
  async function agent() {
    const project = env.FYSO_BIZ_ACCESS_PROJECT || '';
    try {
      const mcp = await open();
      await mcp.initialize();
      if (!project) return verdict('connected');
      const result = await mcp.call('proyectos_framework', {proyecto_id:project});
      // Legacy project binding: Biz lists only the projects where the person still has a level.
      return verdict(list(result.proyectos).some(p => p?.proyecto_id === project) ? 'connected' : 'no_access');
    } catch (error) {
      if (error.message === 'access_denied') return revoked(error);
      if (error.message === 'remote_error' && error.bizCode === 'acceso_denegado') return verdict('no_access');
      return unreachable(error);
    }
  }
  async function managed(store) {
    try {
      const report = await require('./project-access.cjs').projectAccess({env, transport}).fetchReport(await store.profileAccessToken());
      if (report.reauthorizeRequired) return verdict('revoked', {reason:'reauthorize_required'});
      return verdict(report.frozen ? 'no_access' : 'connected');
    } catch (error) {
      if (error.message === 'not_connected') return verdict('not_connected');
      if (error.message === 'access_denied' || [401, 403].includes(error.status)) return revoked(error);
      return unreachable(error);
    }
  }
  const store = auth.store({env, transport});
  const ask = statusOf(env).connected ? agent() : store.profileStatus().connected ? managed(store) : verdict('not_connected');
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(unreachable(Error('connection_failed'))), deadline); timer.unref?.(); });
  try { return await Promise.race([ask, late]); } finally { clearTimeout(timer); }
}
Object.assign(module.exports, {access});
if (require.main === module) (async()=>{
  const command = commandOf(process.argv);
  if (command === 'status') { console.log(JSON.stringify(statusOf())); return; }
  if (command === 'logout') { auth.store().logout(); console.log(JSON.stringify({connected:false})); return; }
  if (command === 'teams') { console.log(JSON.stringify(await overview())); return; }
  // Restoring the Biz name only reads the project: no Biz session needed.
  if (command === 'team-rename') { console.log(JSON.stringify(sync.restoreName({root:process.cwd(), equipoId:process.env.FYSO_BIZ_TEAM || ''}))); return; }
  const credential = await token();
  const mcp = client(process.env.FYSO_BIZ_URL || '', credential.token, fetch, {oauth:credential.oauth});
  if (command === 'check') {
    await mcp.initialize();
    const tools = await mcp.tools();
    if (!tools.some(t=>t.name === 'contexto')) throw Error('context_not_supported');
    await mcp.call('contexto');
    console.log(JSON.stringify({ok:true,toolCount:tools.length}));
  } else if (command === 'context-sync') {
    const {syncContext} = require('./context-sync.cjs');
    console.log(JSON.stringify(await syncContext({mcp, credential})));
  } else if (command === 'vision') console.log(JSON.stringify(await vision(mcp,process.env.FYSO_BIZ_OBJECTIVE)));
  else if (command === 'team-prepare') {
    const {execFileSync} = require('node:child_process');
    const overwrite = process.env.FYSO_BIZ_OVERWRITE === '1';
    // A team published from a project carries the full native package (framework D82).
    let pulled = null;
    try { pulled = await sync.pull({mcp, root:process.cwd(), equipoId:process.env.FYSO_BIZ_TEAM, overwrite}); }
    catch (error) { if (!['no_package','templates_not_supported'].includes(error.message)) throw error; }
    if (pulled) { console.log(JSON.stringify({...pulled, full:true})); return; }
    const prepared = await prepareTeam(mcp, process.env.FYSO_BIZ_TEAM, {
      scan:dir=>execFileSync('gitleaks',['dir',dir,'--no-banner','--redact'],{stdio:['ignore','ignore','inherit']})});
    // Keep the sync state on the same Biz team id when it holds this department.
    try { await sync.legacyPulled({root:process.cwd(), equipoId:prepared.team.id, version:prepared.team.version}); } catch { /* older framework: nothing to record */ }
    console.log(JSON.stringify(prepared));
  }
  else if (command === 'team-sync') console.log(JSON.stringify(await sync.status({mcp, root:process.cwd()})));
  else if (command === 'team-publish') console.log(JSON.stringify(await publishDepartment(mcp)));
  else if (command === 'team-propose') console.log(JSON.stringify(await sync.propose({mcp, root:process.cwd(),
    department:process.env.FYSO_BIZ_LOCAL_DEPARTMENT || '', equipoId:process.env.FYSO_BIZ_TEAM || '',
    message:process.env.FYSO_BIZ_MESSAGE || '', overwrite:process.env.FYSO_BIZ_OVERWRITE === '1'})));
  else console.log(JSON.stringify(await context(mcp, process.env.FYSO_BIZ_DEPARTMENT || '')));
})().catch(error=>{
  const {code, detail} = failureOf(error, {panel: true});
  console.error(`Fyso Biz: ${code}${error.bot ? ` (${error.bot})` : detail}`);
  const again = reauthorizeHint(error);
  if (again) console.error(again);
  // Panel actions read a structured failure from the output.
  if (['teams','team-prepare','team-sync','team-publish','team-propose','team-rename','status','logout'].includes(commandOf(process.argv))) console.log(JSON.stringify({error:code, ...(error.bot && {bot:error.bot}), ...(commandOf(process.argv) === 'teams' && {connection:statusOf()})}));
  else process.exitCode=1;
});
