const fs = require('node:fs'), path = require('node:path');

const SERVER = 'fyso-biz';
const REQUIRED = ['tomar_solicitud', 'ver_solicitud', 'registrar_avance', 'cerrar_solicitud'];

function nativeApi(env, request) {
  const port = env.FYSO_OMB_PORT;
  if (!/^\d+$/.test(port || '') || +port < 1 || +port > 65535) throw Error('missing_project_port');
  return async (route, body) => {
    const response = await request(`http://127.0.0.1:${port}${route}`, {redirect:'error', signal:AbortSignal.timeout(5000),
      ...(body && {method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)})});
    if (!response.ok) throw Error('native_dispatch_access_unavailable');
    return response.json();
  };
}

/** Recheck this extension's existing native registration after the agent authorizes. */
async function refreshNativeBiz(env = process.env, request = fetch) {
  if (!env.FYSO_DATA || !env.FYSO_OMB_PORT) return;
  let projectId;
  try { projectId = fs.readFileSync(path.join(env.FYSO_DATA, 'omb', 'environment-id'), 'utf8').trim(); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const api = nativeApi(env, request);
  if (!projectId || (await api('/.well-known/openmausbot/environment')).environmentId !== projectId) return;
  const {servers} = await api('/api/mcp/servers');
  const server = servers.find(row => row.name === SERVER);
  if (server?.enabled === true && server.offFor?.length && server.envKeys?.some(key => /^FYSO_PROJECT_MCP_[A-F0-9]{64}$/.test(key))) {
    await api(`/api/mcp/servers/${SERVER}`, {enabled:true});
  }
}

function recipients({bots, groups}, target) {
  if (target.kind === 'bot') return bots.filter(bot => bot.id === target.target && !bot.hidden);
  const room = groups?.find(group => group.id === target.target && !group.dm);
  const responder = room?.defaultResponder;
  if (!['member', 'auto', 'everyone'].includes(responder?.kind)) return [];
  // The dispatcher does not address bots in a room. Auto may route to any active member.
  return bots.filter(bot => !bot.hidden && room.memberIds?.includes(bot.id) &&
    (responder.kind !== 'member' || bot.id === responder.botId));
}

function allowsBizTools(bot) {
  if (Array.isArray(bot.mcpServers) && !bot.mcpServers.includes(SERVER)) return false;
  const scope = bot.toolScope;
  const matches = (selectors, tool) => selectors?.some(entry => entry === `mcp:${SERVER}:*` || entry === `mcp:${SERVER}:${tool}`);
  return REQUIRED.every(tool => (!scope?.allow || matches(scope.allow, tool)) && !matches(scope?.deny, tool));
}

/** Resolve eligibility before reserving a send. Read the native state once per dispatch pass. */
function dispatchAccess(env = process.env, request = fetch, tools = async () => []) {
  let inventory;
  const api = nativeApi(env, request);
  const load = async () => {
    const [fleet, {servers}, exposed] = await Promise.all([api('/api/bots?messages=0'), api('/api/mcp/servers'), tools()]);
    const names = new Set(exposed.map(tool => tool.name));
    return {fleet, server:servers.find(row => row.name === SERVER), requiredExposed:REQUIRED.every(name => names.has(name))};
  };
  return async target => {
    try {
      const {fleet, server, requiredExposed} = await (inventory ||= load());
      if (!requiredExposed) return false;
      const bots = recipients(fleet, target);
      // Older frameworks supply project MCP only through the engine's stdio configuration.
      if (!server && !fs.existsSync(path.join(env.FYSO_ROOT, 'framework', 'scripts', 'project-mcp.cjs'))) {
        return bots.length > 0 && bots.every(allowsBizTools);
      }
      return bots.length > 0 && server?.enabled === true && bots.every(bot =>
        (!server.bot || server.bot === bot.id) && !server.offFor?.includes(bot.id) && allowsBizTools(bot));
    } catch { return false; }
  };
}

module.exports = {dispatchAccess, refreshNativeBiz};
