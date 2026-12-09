const {projectAccess, reportOf} = require('./project-access.cjs');
const {isFrozen} = require('./managed-setup.cjs');
const {allows, PROJECT_WIDE_WORKFLOWS} = require('./department-capabilities.cjs');
const {scopeOf} = require('./viewer.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {addresses} = require('./auth.cjs');

const apiSignIn = '/api/ext/biz/profile/sign-in';
const apiLogin = '/api/ext/biz/profile/login';
const navigationSignIn = '/extensions/biz/sign-in';
const profileRoutes = new Map([
  [apiSignIn, ['GET']],
  [navigationSignIn, ['GET']],
  ['/api/panel-access', ['GET']],
  // GET goes straight to Biz (the policy's redirect); POST is the sign-in page's button.
  [apiLogin, ['GET', 'POST']],
  // The Fyso desktop app's panel sign-in in the person's browser (profile-session.cjs, handoff).
  ['/api/ext/biz/profile/handoff', ['POST']],
  ['/api/ext/biz/profile/handoff/claim', ['POST']],
  ['/extensions/biz/oauth/callback', ['GET']],
  ['/api/ext/biz/profile/status', ['GET']],
  ['/api/ext/biz/profile/bot-model', ['GET', 'POST']],
  ['/api/ext/biz/profile/logout', ['POST']],
  ['/api/ext/biz/profile/mcp-token', ['POST']],
  // Managed setup: the profile session is the credential; Biz decides what it may do.
  ['/api/ext/biz/profile/setup/status', ['GET']],
  ['/api/ext/biz/profile/setup/publication-pending', ['GET']],
  ...['preview', 'publish-preview', 'confirm', 'cancel', 'publish', 'merge', 'disconnect'].map(op => [`/api/ext/biz/profile/setup/${op}`, ['POST']]),
]);
const shell = /^\/(?:index\.html|assets\/[a-z0-9_./-]+|favicon\.[a-z0-9]+)?$/i;
const read = new Set(['GET', 'HEAD']);

// Where an unsigned person is sent: the automatic login, which goes straight to Biz. Firefox labels the
// redirect from `/` cross-site and the gateway refuses cross-site /api/*, so a framework with access API 2
// serves it outside /api/: its sign-in path, where `auto=1` makes the page start the login by itself (and a
// route that drops the query shows the page, which works as before).
function signInOf(root, returnTo) {
  let navigation = false;
  try {
    navigation = JSON.parse(fs.readFileSync(path.join(root, 'framework/panel/access-api.json'), 'utf8')).version >= 2;
  } catch { /* an older framework */ }
  const query = new URLSearchParams(navigation ? {auto: '1'} : {});
  if (returnTo) query.set('return_to', returnTo);
  const text = query.toString();
  return `${navigation ? navigationSignIn : apiLogin}${text ? `?${text}` : ''}`;
}

const exact = new Map([
  ['GET /api/ext/biz/profile/feedback', 'action:feedback:submit'],
  ['POST /api/ext/biz/profile/feedback', 'action:feedback:submit'],
  ['GET /api/omb/bots', 'action:bots:list'],
  ['GET /config/team.yaml', 'action:bots:read-team'],
  ['GET /config/observability.json', 'action:observability:read'],
  ['GET /config/bot-versioning.json', 'action:bots:read-versioning'],
  ['GET /config/skills.json', 'action:skills:list'],
  ['GET /api/dagu/dags', 'action:workflows:list'],
  ['GET /api/dagu/dag-runs', 'action:workflows:list-runs'],
  ['GET /api/ext/biz/mail/addresses', 'action:biz:read-mailboxes'],
  ['POST /api/ext/biz/mail/activate', 'action:biz:manage-mailboxes'],
  ['POST /api/ext/biz/mail/deactivate', 'action:biz:manage-mailboxes'],
  ['GET /api/ext/biz/status', 'action:biz:read-status'],
  ['GET /api/ext/biz/teams', 'action:biz:read-teams'],
  ['GET /api/ext/biz/context', 'action:biz:read-context'],
  ['GET /api/ext/biz/department', 'action:biz:read-context'],
  ['GET /api/ext/biz/objective', 'action:biz:read-objective'],
  ['GET /api/ext/biz/work', 'action:biz:read-work'],
  ['GET /api/ext/biz/requests', 'action:biz:read-work'],
  ['GET /api/ext/biz/request', 'action:biz:read-work'],
  ['POST /api/ext/biz/work', 'action:biz:create-work'],
  // Saving where each department's work goes. It needs what starting the workflow needs; the API checks which departments are the person's.
  ['POST /api/ext/biz/dispatch/config', 'workflow:ext-biz-dispatch-config:run'],
  ['GET /api/ext/biz/notes', 'action:biz:read-context'],
  // Sharing from the wiki: the pages and the note. The department check (Member or Lead there) is the API's own.
  ['GET /api/ext/biz/wiki', 'action:biz:share-context'],
  ['GET /api/ext/biz/wiki/page', 'action:biz:share-context'],
  ['POST /api/ext/biz/context/share', 'action:biz:share-context'],
  ['POST /api/ext/biz/logout', 'action:biz:disconnect-agent'],
  ['POST /api/composio/setup', 'action:connectors:configure'],
  ['GET /api/omb/connectors/catalog', 'action:connectors:read'],
  ['GET /api/omb/connectors/connected', 'action:connectors:read'],
  ['GET /api/omb/connectors/tools', 'action:connectors:read'],
  ['GET /api/omb/mcp/servers', 'action:connectors:read'],
  ['POST /api/connectors/mcp', 'action:connectors:manage'],
]);

const panelMetadata = new Set(['/config/project.json', '/config/apps.json', '/config/extensions.json']);
const dagName = '([a-z0-9][a-z0-9_.-]{0,127})';
const dag = new RegExp(`^/api/dagu/dags/${dagName}(?:/(dag-runs|start|enqueue))?$`);
const run = new RegExp(`^/api/dagu/dag-runs/${dagName}/[a-zA-Z0-9_-]{1,128}(?:/(outputs))?$`);
const catalogStart = '/api/dagu/dags/fyso-ext-catalog/start';
const catalogRuns = '/api/dagu/dags/fyso-ext-catalog/dag-runs';
const catalogRun = /^\/api\/dagu\/dag-runs\/fyso-ext-catalog\/[a-zA-Z0-9_-]{1,128}(?:\/outputs)?$/;
// These workflows run with the project's credential and take a department as a parameter the policy cannot read: the
// dispatch config one rewrites the whole map and `ext-biz-dispatch` hands every department's requests to the bots; the
// others read or run every department's data unscoped (`ext-biz-team` lists every team the project credential can see, and
// its earlier runs' outputs hold that list). A person limited to some departments uses the Biz API instead (api.cjs, e.g.
// GET /teams, which filters by scope): the policy refuses starting them, answering their tasks and reading their runs.
// `ext-biz-dispatch` keeps its schedule: Dagu's scheduler starts it inside Dagu, never through this gateway.
const projectWide = PROJECT_WIDE_WORKFLOWS;
// Dagu names a workflow by its file too (`<name>.yaml`), so the extension is part of the match, never a way around it.
// The name ends at a boundary: `ext-biz-dispatch` does not take in `ext-biz-dispatch-config` (nor any longer name).
const projectWideDag = new RegExp(`^/api/dagu/(?:dags|dag-runs)/(?:${projectWide.join('|')})(?:\\.ya?ml)?(?:/|$)`);
// Answering a waiting human task (human-requests' Pending page) acts on the run,
// so it needs the same permission as starting the workflow.
const humanTask = new RegExp(`^/api/dagu/dag-runs/${dagName}/[a-zA-Z0-9_-]{1,128}/human-tasks/(?:resume|[a-zA-Z0-9_.-]{1,128}/(?:complete|push-back))$`);
// Dagu's wiki (human-requests' people directory). The page id travels in the
// query string, which the policy does not see, so reads and writes are coarse.
const wiki = /^\/api\/dagu\/wiki(?:\/page)?$/;

function capability(method, path) {
  const fixed = exact.get(`${method} ${path}`);
  if (fixed) return fixed;
  const page = /^\/extensions\/([a-z0-9-]+)\/panel\//.exec(path);
  if (page && read.has(method)) return `page:extension:${page[1]}`;

  const workflow = dag.exec(path);
  if (workflow) {
    const [, name, operation] = workflow;
    if (method === 'POST' && ['start', 'enqueue'].includes(operation)) return `workflow:${name}:run`;
    if (method === 'GET' && (!operation || operation === 'dag-runs')) return `workflow:${name}:read`;
  }
  const task = humanTask.exec(path);
  if (task && method === 'POST') return `workflow:${task[1]}:run`;

  if (wiki.test(path)) {
    if (read.has(method)) return 'action:wiki:read';
    if (['POST', 'PATCH', 'DELETE'].includes(method)) return 'action:wiki:write';
  }

  const execution = run.exec(path);
  if (method === 'GET' && execution) {
    return `workflow:${execution[1]}:${execution[2] ? 'read-outputs' : 'read'}`;
  }

  if (method === 'POST' && /^\/api\/omb\/connectors\/[a-z][a-z0-9_-]{0,63}\/authorize$/.test(path)) {
    return 'action:connectors:authorize';
  }
  if (method === 'DELETE' && /^\/api\/omb\/connectors\/[a-z][a-z0-9_-]{0,63}\/accounts\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(path)) {
    return 'action:connectors:manage';
  }
  const server = /^\/api\/omb\/mcp\/servers\/[a-z][a-z0-9_-]{0,31}(?:\/(test|sign-in|sign-out)(?:\/([0-9a-f-]{36}))?)?$/.exec(path);
  if (server) {
    const [, operation, flow] = server;
    if (!operation && method === 'GET') return 'action:connectors:read';
    if (operation === 'test' && !flow && method === 'POST') return 'action:connectors:test';
    if ((operation === 'sign-in' && (flow ? ['GET', 'POST', 'DELETE'].includes(method) : method === 'POST')) ||
        (operation === 'sign-out' && !flow && method === 'POST')) return 'action:connectors:authorize';
  }
  if (['PATCH', 'DELETE'].includes(method) && /^\/api\/connectors\/mcp\/[a-z][a-z0-9_-]{0,31}$/.test(path)) {
    return 'action:connectors:manage';
  }
  const secrets = /^\/api\/extensions\/([a-z][a-z0-9-]{1,30})\/secrets$/.exec(path);
  if (secrets && method === 'POST') return `action:extension:${secrets[1]}:configure`;

  const extension = /^\/api\/ext\/([a-z][a-z0-9-]{1,30})\/([a-z0-9][a-z0-9_.-]{0,63})$/.exec(path);
  if (extension && extension[1] !== 'biz' && ['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
    return `action:extension:${extension[1]}:${method.toLowerCase()}:${extension[2]}`;
  }
  return null;
}

/**
 * The framework-freedom capability a panel action also needs, when Biz sends the person's
 * policy (`framework:*`). It narrows the action capability above, never widens it, and is
 * skipped for a Biz that sends no policy. Only the actions the panel exposes can be gated
 * here; machine access, shell, publishing and AI have no panel action (see docs/integration.md).
 * An MCP server may be a catalog one or any: the policy cannot tell them apart from the path,
 * so `catalog` is the floor and the framework core decides the rest.
 */
function frameworkRequirement(method, path) {
  const permission = capability(method, path);
  if (permission === 'action:connectors:manage') return 'framework:mcp_servers:catalog';
  return null;
}

// Hosts the framework itself serves (Caddyfile); an app file cannot claim them. `panel` is the
// panel branch below and `auth` never goes through this gate.
const frameworkHosts = new Map([['omb', 'app:omb'], ['dagu', 'app:dagu']]);
const reservedHosts = new Set(['panel', 'auth', 'omb', 'dagu', 'biz']);
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const APPS_TTL = 30 * 1000;

/**
 * Subdomain -> app capability for the apps installed in the project root: an app whose `url` host is
 * `<sub>.${FYSO_WEB_DOMAIN}` (framework/apps, project/apps/*, extensions/*, as in `inventoryOf`) maps
 * `<sub>` to `app:<id>`. The framework hosts (omb, dagu) are fixed and cannot be overridden.
 */
function appHostsOf(root, domain) {
  const hosts = new Map();
  const list = dir => { try { return fs.readdirSync(path.join(root, dir)); } catch { return []; } };
  const files = [
    ...list('framework/apps').filter(file => file.endsWith('.yaml')).map(file => `framework/apps/${file}`),
    ...list('project/apps').map(dir => `project/apps/${dir}/app.yaml`),
    ...list('extensions').map(dir => `extensions/${dir}/app.yaml`),
  ];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    const id = /^id:\s*["']?([A-Za-z0-9_-]+)["']?\s*(?:#.*)?$/m.exec(text)?.[1];
    const url = /^url:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/m.exec(text)?.[1];
    if (!id || !url) continue;
    let host;
    try { host = new URL(url.replace(/\$\{FYSO_WEB_DOMAIN\}/g, domain).replace(/\$\{[A-Z_]+\}/g, '0')).hostname.toLowerCase(); } catch { continue; }
    if (!host.endsWith(`.${domain}`)) continue;
    const sub = host.slice(0, -domain.length - 1);
    if (hostLabel.test(sub) && !reservedHosts.has(sub) && !hosts.has(sub)) hosts.set(sub, `app:${id}`);
  }
  return hosts;
}

/** `<sub>` of `<sub>.${domain}`, or null (also for the bare domain and nested subdomains). */
function subdomainOf(host, domain) {
  if (typeof host !== 'string' || !domain) return null;
  const name = host.toLowerCase();
  if (!name.endsWith(`.${domain.toLowerCase()}`)) return null;
  const sub = name.slice(0, -domain.length - 1);
  return hostLabel.test(sub) ? sub : null;
}

function projectPolicy({env = process.env, profiles, access = projectAccess({env}), root = process.cwd(), now = Date.now} = {}) {
  let appHosts = null, appHostsAt = 0;
  const hostCapability = sub => {
    if (!appHosts || now() - appHostsAt > APPS_TTL) { appHosts = appHostsOf(root, env.FYSO_WEB_DOMAIN); appHostsAt = now(); }
    return frameworkHosts.get(sub) ?? appHosts.get(sub) ?? null;
  };

  /**
   * Another host of the project (omb., dagu., docs., biz., an app's own). The UIs behind them have
   * their own per-request semantics, so any method and path is allowed when the person holds
   * `app:panel` and the host's app capability. The profile cookie is host-only on the panel and never
   * reaches these hosts, so the gateway's `Remote-User` finds the person's latest live profile session
   * (which was bound to that same user when it was created). No session: 403, and a sign-in
   * redirect to the panel for a navigation to `/`. A frozen project allows reads only.
   */
  async function appHost(req, res, {sub, method, path, reply}) {
    // The login for the agent's own Biz connection (`/login`, then Biz returns to `/callback`): it
    // changes state, so it needs the Biz page and is refused while frozen.
    const login = sub === 'biz';
    if (login && !(method === 'GET' && (path === '/login' || path === '/callback'))) return reply(403);
    // The agent's connection is the project's single grant (bots, Biz page reads): only a Biz administrator sets it.
    const permission = login ? 'action:biz:connect-agent' : hostCapability(sub);
    if (!permission) return reply(403);
    const session = await profiles.forUser?.(req.headers['remote-user']) ?? null;
    if (!session) {
      if (method === 'GET' && path === '/') {
        // The person comes back to this host once signed in.
        try {
          const page = new URL(addresses(env).page);
          const back = new URL('/', page.origin);
          back.hostname = `${sub}.${env.FYSO_WEB_DOMAIN}`;
          return res.writeHead(303, {'Cache-Control': 'no-store', Location: new URL(signInOf(root, back.href), page).href}).end();
        } catch { /* no public address */ }
      }
      return reply(403);
    }
    try {
      const report = await reportOf(access, session.accessToken);
      // The Dagu UI's own API is not modeled here: a viewer limited to some departments could start any workflow
      // through it, or read project-wide results. Checked before the frozen read-only allowance.
      if (sub === 'dagu' && !env.FYSO_BIZ_ACCESS_PROJECT && scopeOf(report)) return reply(403);
      if (report.frozen === true || isFrozen(env)) return reply(!login && read.has(method) ? 204 : 403);
      const granted = new Set(report.capabilities);
      return reply(granted.has('app:panel') && allows(granted, permission) ? 204 : 403);
    } catch {
      return reply(503);
    }
  }

  return async function check(req, res) {
    const configured = env.FYSO_BIZ_ACCESS_ORGANIZATION;
    const reply = status => res.writeHead(status, {'Cache-Control': 'no-store'}).end();
    if (!configured) return reply(204);
    if (!req.headers['remote-user']) return reply(401);
    const host = req.headers['x-fyso-policy-host'];
    const panel = host === `panel.${env.FYSO_WEB_DOMAIN}`;
    const sub = panel ? null : subdomainOf(host, env.FYSO_WEB_DOMAIN);
    if (!panel && !sub) return reply(403);
    const method = req.headers['x-forwarded-method'];
    const path = req.headers['x-fyso-policy-path'] || '';
    if (path.includes('%') || path.includes('\\') || path.includes('//') ||
        path.split('/').some(segment => segment === '.' || segment === '..')) return reply(403);
    if (!panel) return appHost(req, res, {sub, method, path, reply});
    // Opening the session renews its token; a session Biz ended reads as none, so `/` signs in again.
    const session = await profiles.current(req);
    if (method === 'GET' && path === '/' && !session) {
      return res.writeHead(303, {'Cache-Control': 'no-store', Location: signInOf(root)}).end();
    }
    if (method === 'POST' && path === '/api/session/logout') {
      profiles.revoke(req);
      return reply(204);
    }
    if (profileRoutes.get(path)?.includes(method)) return reply(204);

    if (!session) return reply(403);
    // The Marketplace starts a read-only lookup and polls its result through Dagu.
    const catalogLookup = (method === 'POST' && path === catalogStart) ||
      (method === 'GET' && (path === catalogRuns || catalogRun.test(path)));
    const entryOnly = catalogLookup || (read.has(method) && (shell.test(path) || panelMetadata.has(path) || path === '/api/session'));
    const permission = entryOnly ? null : capability(method, path);
    if (!permission && !entryOnly) return reply(403);
    try {
      const report = await reportOf(access, session.accessToken);
      // The viewer is limited to some departments (viewer.cjs: never in project mode): those workflows are unscoped.
      // Checked before the frozen read-only allowance, so a frozen limited viewer cannot read them either.
      if (projectWideDag.test(path) && !env.FYSO_BIZ_ACCESS_PROJECT && scopeOf(report)) return reply(403);
      // A frozen project (the person lost access) is read-only, as the `cuidado` preset: Biz says so
      // (`frozen`) or the last sync recorded it, so it holds while Biz cannot be reached.
      // Biz sends `capabilities: []` when frozen, so reads are allowed here without them.
      if (report.frozen === true || isFrozen(env)) return reply(read.has(method) ? 204 : 403);
      const granted = new Set(report.capabilities);
      const required = report.policy && !entryOnly ? frameworkRequirement(method, path) : null;
      return reply(granted.has('app:panel') && (entryOnly || allows(granted, permission)) && (!required || allows(granted, required)) ? 204 : 403);
    } catch {
      return reply(503);
    }
  };
}

module.exports = {projectPolicy, frameworkRequirement};
