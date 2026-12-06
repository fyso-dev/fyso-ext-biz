// A member may choose the native model of an agent from a team they can use.
const fs = require('node:fs'), path = require('node:path');
const {readState} = require('./teams-sync.cjs');
const {isFrozen} = require('./managed-setup.cjs');

function canSelectModel(report, state, bot) {
  if (!report?.capabilities?.includes('app:panel') || report.frozen || report.reauthorizeRequired || !bot?.section) return false;
  const record = state.departments?.[bot.section];
  const departments = (report.departments ?? []).filter(d => d.role?.levels?.agentes >= 1);
  if (record) {
    return !record.pending && (record.bots ?? []).includes(bot.name) &&
      departments.some(d => d.teams?.some(team => team.id === record.equipoId));
  }
  return departments.some(d => d.name === bot.section);
}

async function botModel(req, res, url, {env, report}) {
  const send = (status, body) => res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end(JSON.stringify(body));
  const id = url.searchParams.get('bot') ?? '';
  if (!/^[a-z0-9_-]{1,128}$/i.test(id)) return send(400, {error: 'invalid_input'});
  if (!env.FYSO_DATA || !env.FYSO_ROOT || isFrozen(env) || !report?.departments?.length) return send(403, {error: 'access_denied'});
  const port = Number(env.FYSO_OMB_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return send(503, {error: 'model_unavailable'});
  try {
    const token = fs.readFileSync(path.join(env.FYSO_DATA, 'caddy', 'omb-session'), 'utf8').trim();
    const headers = {Authorization: `Bearer ${token}`};
    const native = (route, init) => fetch(`http://127.0.0.1:${port}${route}`, {
      headers, redirect: 'error', signal: AbortSignal.timeout(10000), ...init,
    });
    const roster = await native('/api/bots?messages=0');
    if (!roster.ok) return send(503, {error: 'model_unavailable'});
    const bot = (await roster.json()).bots?.find(item => item.id === id);
    if (!canSelectModel(report, readState(env.FYSO_ROOT), bot)) return send(403, {error: 'access_denied'});
    if (req.method === 'GET') return send(200, {allowed: true});
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2048) return send(400, {error: 'invalid_input'});
    }
    let body;
    try { body = JSON.parse(raw); } catch { return send(400, {error: 'invalid_input'}); }
    const {instanceId, model} = body ?? {};
    if (!body || Object.keys(body).length !== 2 || typeof instanceId !== 'string' || typeof model !== 'string' ||
        !/^[a-z0-9_-]{1,100}$/i.test(instanceId) || !model.trim() || model.length > 240) return send(400, {error: 'invalid_input'});
    const result = await native(`/api/bots/${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: {...headers, 'Content-Type': 'application/json'},
      body: JSON.stringify({modelSelection: {instanceId, model}, requireAvailableModel: true, keepThreadModels: true}),
    });
    if (!result.ok) return send(result.status === 409 ? 409 : 422, {error: 'model_unavailable'});
    return send(200, {ok: true});
  } catch {
    return send(503, {error: 'model_unavailable'});
  }
}

module.exports = {botModel, canSelectModel};
