// Login routes for Fyso Biz, behind the project's web login (Caddy `fyso_login`).
// GET /login starts PKCE; GET /callback stores the grant and returns to the panel page.
const http = require('node:http'), crypto = require('node:crypto');
const {store, addresses} = require('./auth.cjs');

const TTL = 10 * 60 * 1000, COOKIE = 'fyso_biz_login';

function server({env = process.env, auth = store({env}), now = Date.now, resume = () => require('./managed-teams-pending.cjs').resume({env}),
  refreshDispatch = () => require('./native-dispatch-access.cjs').refreshNativeBiz(env)} = {}) {
  const pending = new Map();
  const sweep = () => { for (const [key, value] of pending) if (now() - value.at > TTL) pending.delete(key); };
  const page = (res, status, key) => {
    res.writeHead(status, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    // Plain status page; the panel page explains the error in the person's language.
    res.end(`<!doctype html><meta charset="utf-8"><title>Fyso Biz</title><p>Fyso Biz: ${key}</p><p><a href="${addresses(env).page}">Fyso</a></p>`);
  };
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    try {
      if (req.method === 'GET' && url.pathname === '/health') { res.writeHead(204).end(); return; }
      if (req.method === 'GET' && url.pathname === '/login') {
        sweep();
        const request = await auth.begin(addresses(env).callback);
        const binding = crypto.randomBytes(24).toString('base64url');
        pending.set(request.state, {...request, binding, at: now()});
        res.writeHead(302, {Location: request.url, 'Cache-Control': 'no-store',
          'Set-Cookie': `${COOKIE}=${binding}; Path=/callback; HttpOnly; SameSite=Lax; Max-Age=600`});
        res.end(); return;
      }
      if (req.method === 'GET' && url.pathname === '/callback') {
        const state = url.searchParams.get('state') || '', entry = pending.get(state);
        pending.delete(state);
        const cookie = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
        if (!entry || now() - entry.at > TTL || !cookie || cookie !== entry.binding) { page(res, 400, 'invalid_callback'); return; }
        if (url.searchParams.get('error')) { page(res, 400, 'access_denied'); return; }
        await auth.finish(entry, url.searchParams.get('code'));
        // OAuth is available now. Clear any native startup failure cached before consent, independently of the response.
        void Promise.resolve().then(refreshDispatch).catch(() => {});
        // A team sync an extension update left waiting for this consent runs now (once; it never blocks the sign-in).
        try { resume(); } catch { /* the next consent or the sync workflow delivers it */ }
        res.writeHead(302, {Location: addresses(env).page, 'Cache-Control': 'no-store',
          'Set-Cookie': `${COOKIE}=; Path=/callback; HttpOnly; SameSite=Lax; Max-Age=0`});
        res.end(); return;
      }
      res.writeHead(404).end();
    } catch (error) {
      const known = ['invalid_origin', 'connection_failed', 'oauth_not_supported', 'registration_failed', 'registration_pending', 'access_denied', 'remote_unavailable', 'invalid_callback'];
      page(res, 502, known.includes(error.message) ? error.message : 'connection_failed');
    }
  });
}

/** The panel API on the private socket the framework routes /api/ext/biz/ to (D79). */
function listenPrivate(handler, socket) {
  const fs = require('node:fs');
  // Owner-only from the first instant: the socket is created under this umask.
  fs.rmSync(socket, {force: true});
  const previous = process.umask(0o177);
  const private_ = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(204).end(); return; }
    handler(req, res);
  });
  return new Promise((resolve, reject) => private_.once('error', reject).listen(socket, () => {
    process.umask(previous); fs.chmodSync(socket, 0o600);
    // `mise run down` stops this process with a signal; a socket left behind makes the
    // installer read the project's port block as busy.
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { fs.rmSync(socket, {force: true}); process.exit(0); });
    resolve(private_);
  }));
}

/**
 * The same panel API on authenticated loopback, where the framework has no Unix sockets (native
 * Windows): `FYSO_EXT_LISTEN` is `127.0.0.1:<port>` and every request but GET /health must carry
 * `X-Fyso-Ext-Token: <FYSO_EXT_TOKEN>`, which only the gateway and the desktop app hold. The
 * header never reaches the handler.
 */
function listenLoopback(handler, address, token) {
  const match = /^127\.0\.0\.1:(\d{4,5})$/.exec(address || '');
  const port = Number(match?.[1]);
  if (!match || port < 1024 || port > 65535) return Promise.reject(Error('FYSO_EXT_LISTEN must be 127.0.0.1:<port>'));
  if (typeof token !== 'string' || token.length < 32) return Promise.reject(Error('FYSO_EXT_TOKEN is required with FYSO_EXT_LISTEN'));
  const expected = Buffer.from(token);
  const private_ = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(204).end(); return; }
    const given = Buffer.from(String(req.headers['x-fyso-ext-token'] || ''));
    delete req.headers['x-fyso-ext-token'];
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) { res.writeHead(401).end(); return; }
    handler(req, res);
  });
  return new Promise((resolve, reject) => private_.once('error', reject).listen({host: '127.0.0.1', port, exclusive: true}, () => resolve(private_)));
}

/** The panel API's routes: the gateway's checks (policy, session, MCP), then the profile routes, then the reads. */
function panelHandler({api, profiles, policy, mcp, collaboration}) {
  return async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'POST' && pathname === '/mcp-access/check') return mcp(req, res);
    if (req.method === 'GET' && pathname === '/project-access/check') return policy(req, res);
    // The managed session (session.caddy): who this browser is, for every request of the environment.
    if (req.method === 'GET' && pathname === '/session/check') return profiles.sessionCheck(req, res);
    if (pathname.startsWith('/colaboracion') && await collaboration?.handle(req, res)) return;
    if (!await profiles.handle(req, res)) await api(req, res);
  };
}

module.exports = {server, listenPrivate, listenLoopback, panelHandler};
if (require.main === module) {
  const port = Number(process.env.FYSO_EXT_BIZ_PORT);
  if (!port) { console.error('FYSO_EXT_BIZ_PORT is required'); process.exit(1); }
  require("./email.cjs").startReceiver();
  server().listen(port, '127.0.0.1', () => console.log(`Fyso Biz login on 127.0.0.1:${port}`));
  // Older frameworks do not pass a socket; the panel then reads through Dagu. Native Windows
  // passes an authenticated loopback address instead (FYSO_EXT_LISTEN).
  const socket = process.env.FYSO_EXT_SOCKET, loopback = process.env.FYSO_EXT_LISTEN;
  if (socket || loopback) {
    // Native sign-in (D113): the bearer sessions of desktop helpers, beside the panel's cookie sessions.
    const native = require('./native-sign-in.cjs').nativeSessions();
    const profiles = require('./profile-session.cjs').profileSessions({native});
    const api = require('./api.cjs').api({viewer: require('./viewer.cjs').viewerScope({profiles})});
    const policy = require('./project-policy.cjs').projectPolicy({profiles, native});
    const mcp = require('./mcp-policy.cjs').mcpPolicy({profiles});
    let collaboration = null;
    // Everything else here works without it.
    try { collaboration = require('./collaboration.cjs').collaboration(); } catch { console.error('Fyso Biz collaboration: not started'); }
    const panel = panelHandler({api, profiles, policy, mcp, collaboration});
    const handler = async (req, res) => {
      if (await native.handle(req, res)) return;
      return panel(req, res);
    };
    (loopback ? listenLoopback(handler, loopback, process.env.FYSO_EXT_TOKEN) : listenPrivate(handler, socket))
      .then(() => { console.log(`Fyso Biz panel API on ${loopback || socket}`); collaboration?.start(); process.once('exit', () => collaboration?.stop()); }, error => { console.error(`Fyso Biz panel API: ${error.message}`); process.exit(1); });
  }
}
