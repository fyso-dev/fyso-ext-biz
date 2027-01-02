const fs = require('node:fs');
const path = require('node:path');
const {projectAccess, reportOf} = require('./project-access.cjs');
const {relaySubject, subjectReader} = require('./mcp-relay.cjs');
const {store} = require('./auth.cjs');
const {isFrozen} = require('./managed-setup.cjs');
const {allows} = require('./department-capabilities.cjs');

const rpc = new Set(['initialize', 'ping', 'notifications/initialized', 'tools/list']);
// Biz's read tools; every other tool changes something. `cuidado` and a frozen project may only read.
const READ_TOOL = /^(?:listar|ver|buscar|obtener|explicar|vision|contexto$|solicitudes_disponibles$|como_trabajar)/;

// With the `mcp-relay` marker installed, the framework also asks this policy about calls that came over the relay.
function mcpPolicy({env = process.env, profiles, access = projectAccess({env}),
  relay = fs.existsSync(path.join(__dirname, 'mcp-relay')), owner = () => store({env}).profileAccessToken()}) {
  const subjectOf = subjectReader(token => access.identity(token));
  return async function check(req, res) {
    const reply = status => res.writeHead(status, {'Cache-Control': 'no-store'}).end();
    const enabled = env.FYSO_BIZ_ACCESS_ORGANIZATION;
    // Without managed access nothing is checked, which must never admit a relayed credential.
    if (!enabled) return reply(relay ? 403 : 204);
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4096) return reply(413);
        chunks.push(chunk);
      }
      const {principal, method, tool} = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (principal?.kind !== 'delegated' || principal.extension !== 'biz') return reply(403);
      // The relay credential stands for the account the link signed in as, with its grants as Biz reports them now.
      const bound = relay ? relaySubject(env, principal.digest) : null;
      let session;
      if (bound) {
        const accessToken = await owner();
        if (await subjectOf(accessToken) !== bound) return reply(403);
        session = {accessToken};
      } else session = await profiles.remote(principal.digest);
      if (!session) return reply(403);
      if (method === 'authenticate') return reply(204);

      const report = await reportOf(access, session.accessToken);
      const granted = new Set(report.capabilities);
      // Frozen means read-only: Biz sends no capabilities, so reads are allowed without them.
      const frozen = report.frozen === true || isFrozen(env);
      if (!allows(granted, 'app:mcp') && !frozen) return reply(403);
      if (rpc.has(method)) return reply(204);
      if (method !== 'tools/call' || typeof tool !== 'string' || !/^[a-z0-9_]{1,100}$/.test(tool)) return reply(403);
      const readOnly = frozen || report.policy?.preset === 'cuidado';
      if (readOnly && !READ_TOOL.test(tool)) return reply(403);
      if (frozen) return reply(204);
      return reply(allows(granted, `mcp:tool:${tool}`) ? 204 : 403);
    } catch {
      return reply(503);
    }
  };
}

module.exports = {mcpPolicy};
