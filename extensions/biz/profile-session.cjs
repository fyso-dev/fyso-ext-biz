const {feedback} = require('./feedback.cjs');
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {addresses, dataDir, loopbackRedirect, origin, store} = require('./auth.cjs');
const {profileStore} = require('./profile-store.cjs');
const {projectAccess, reportOf} = require('./project-access.cjs');
const {isFrozen} = require('./managed-setup.cjs');
const {allows, concrete} = require('./department-capabilities.cjs');
const {bizManaged, bizIdentity, publicSignIn} = require('./web-identity.cjs');

const LOGIN_TTL = 10 * 60 * 1000;
// A session Biz gave no refresh token lasts as long as its access token, at most this.
const SESSION_TTL = 60 * 60 * 1000;
// Upper bound of a panel session, and of its cookie. Biz ends it sooner by refusing a renewal.
const SESSION_MAX = 30 * 24 * 60 * 60 * 1000;
// A session nobody used for this long ends (and its grant is revoked), whatever its absolute limit.
const SESSION_IDLE = 7 * 24 * 60 * 60 * 1000;
// Use is recorded (and stored) at most this often: the idle limit is that precise, and the store is not written per request.
const TOUCH_EVERY = 10 * 60 * 1000;
// Renew the access token this long before it expires, or at half its life if that is shorter.
const REFRESH_AHEAD = 5 * 60 * 1000;
const AUTHORIZATION_PATH = '/oauth/authorize';
const LOGIN_FAILURES = new Set([
  'access_denied', 'biz_access_unavailable', 'connection_failed', 'invalid_biz_profile',
  'invalid_callback', 'invalid_profile_token', 'oauth_not_supported', 'remote_unavailable',
]);
// Biz could not be reached or answered with an outage: retry, never a local sign-in.
const BIZ_UNAVAILABLE = new Set(['biz_access_unavailable', 'connection_failed', 'oauth_not_supported', 'remote_unavailable']);
const random = () => randomBytes(32).toString('base64url');

const messages = {
  en: {title: 'Sign in with Fyso Biz', description: 'Use your Fyso Biz account to access this project.', button: 'Continue with Fyso Biz',
    retry: 'Try again', again: 'Sign in again', another: 'Use another Fyso Biz account', logout: 'Sign out of the local account',
    localDescription: 'This environment uses Fyso Biz accounts only.'},
  es: {title: 'Ingresá con Fyso Biz', description: 'Usá tu cuenta de Fyso Biz para acceder a este proyecto.', button: 'Continuar con Fyso Biz',
    retry: 'Reintentar', again: 'Ingresar de nuevo', another: 'Usar otra cuenta de Fyso Biz', logout: 'Cerrar la sesión local',
    localDescription: 'Este entorno usa solo cuentas de Fyso Biz.'},
};
// The action each refusal offers. Never a local login: a Biz environment has one way in.
const retries = new Set(['biz_unavailable', 'sign_in_failed', 'invalid_state']);
const again = new Set(['identity_mismatch', 'sign_in_refused', 'reauthorize_required', 'access_denied', 'panel_access_denied']);
// Refusals of the account itself: signing in again as the same person cannot help, another Biz account can. The page offers that as
// its own action (`/profile/switch-account`), which ends the refused session first instead of being bound to its subject.
const another = new Set(['identity_mismatch', 'panel_access_denied']);
// Why a sign-in ended without a session. The page shows it instead of redirecting again, so a refusal never loops.
const errors = {
  en: {
    access_denied: 'Fyso Biz did not authorize the sign-in.',
    reauthorize_required: 'Your Fyso Biz authorization expired. Sign in again to restore access.',
    panel_access_denied: 'Your Fyso Biz account does not have access to this project\'s panel. Sign in with an account that has it.',
    identity_mismatch: 'This Fyso Biz account is not the person signed in to this project. Sign in with the same account.',
    sign_in_refused: 'This Fyso Biz account cannot open a session here.',
    invalid_state: 'The sign-in expired or was started in another browser. Start it again.',
    sign_in_failed: 'The sign-in could not be completed. Try again.',
    biz_unavailable: 'Fyso Biz could not be reached to finish the sign-in. Try again in a moment.',
    local_session_refused: 'This environment only accepts Fyso Biz sign-in, and you are signed in with a local account. Sign out of it to continue with Fyso Biz.',
  },
  es: {
    access_denied: 'Fyso Biz no autorizó el ingreso.',
    reauthorize_required: 'Tu autorización de Fyso Biz venció. Ingresá de nuevo para recuperar el acceso.',
    panel_access_denied: 'Tu cuenta de Fyso Biz no tiene acceso al panel de este proyecto. Ingresá con una cuenta que lo tenga.',
    identity_mismatch: 'Esta cuenta de Fyso Biz no es la persona que ingresó a este proyecto. Ingresá con la misma cuenta.',
    sign_in_refused: 'Esta cuenta de Fyso Biz no puede abrir una sesión acá.',
    invalid_state: 'El ingreso venció o se inició en otro navegador. Empezalo de nuevo.',
    sign_in_failed: 'No se pudo terminar el ingreso. Probá de nuevo.',
    biz_unavailable: 'No se pudo contactar a Fyso Biz para terminar el ingreso. Probá de nuevo en un momento.',
    local_session_refused: 'Este entorno solo acepta el ingreso con Fyso Biz y ingresaste con una cuenta local. Cerrá esa sesión para continuar con Fyso Biz.',
  },
};
const emailLike = value => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const DEFAULT_RETURN = '/#/extensions/biz/overview';

// The sign-in page is self-contained: it is shown before the person has a panel session, so it
// loads nothing from the panel. Fyso's product tokens (the panel's values) in both themes, the
// mark inlined, and the one stylesheet admitted by its hash, so the policy needs no 'unsafe-inline'.
const SIGN_IN_CSS = `:root{--bg:#f5f5f6;--surface:#fff;--text:#26252d;--mute:#6b6a75;--line:rgba(38,37,45,.12);--accent:#6e1fff;--accent-hover:#5a14d6;--focus:#6e1fff;--shadow:0 1px 2px rgba(10,10,15,.06),0 8px 24px -16px rgba(10,10,15,.18);--mark:none;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--err:#ff8a80;--bg:#0e0e12;--surface:#26252d;--text:#fff;--mute:#9c9ba5;--line:rgba(255,255,255,.10);--accent-hover:#8f55ff;--focus:#e0d0ff;--shadow:none;--mark:brightness(0) invert(1)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:400 14px/21px "Gilroy",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:400px;background:var(--surface);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);padding:28px;display:flex;flex-direction:column;gap:14px}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:15px;line-height:20px}
.brand img{width:28px;height:auto;filter:var(--mark)}
h1{margin:6px 0 0;font:700 20px/26px "Demo","Gilroy",ui-sans-serif,system-ui,sans-serif;letter-spacing:-.015em}
p{margin:0;color:var(--mute)}
p.error{color:var(--err)}
form{margin:6px 0 0}
button{appearance:none;width:100%;height:40px;padding:0 18px;border:0;border-radius:999px;background:var(--accent);color:#fff;font:inherit;font-weight:700;cursor:pointer;transition:background 220ms cubic-bezier(.6,0,.2,1)}
button:hover{background:var(--accent-hover)}
button.secondary{background:transparent;color:var(--text);box-shadow:inset 0 0 0 1px var(--line)}
button.secondary:hover{background:var(--line)}
button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
a.button{display:flex;align-items:center;justify-content:center;height:40px;padding:0 18px;border-radius:999px;background:var(--accent);color:#fff;font-weight:700;text-decoration:none}
a.button:hover{background:var(--accent-hover)}
a.button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
@media (prefers-reduced-motion:reduce){button{transition:none}}`;
const SIGN_IN_CSS_HASH = createHash('sha256').update(SIGN_IN_CSS).digest('base64');
let markUri;
/** The Fyso mark the extension's panel already ships, inlined; absent if the file is not there. */
function mark() {
  if (markUri === undefined) {
    try { markUri = `data:image/png;base64,${require('node:fs').readFileSync(path.join(__dirname, 'panel', 'fyso-mark.png')).toString('base64')}`; }
    catch { markUri = ''; }
  }
  return markUri;
}

// `returnTo` (already validated by the caller) rides the form's action, so the manual button comes back to where the person was sent from.
function signInPage(req, res, bizOrigin, {status = 200, error, logout, returnTo = null} = {}) {
  const language = /^en\b/i.test(req.headers['accept-language'] || '') ? 'en' : 'es';
  const text = messages[language];
  const reason = Object.hasOwn(errors.en, error) ? errors[language][error] : '';
  // The reauthorization asks Biz for consent again; a local session can only leave (the web login's sign-out,
  // after which its autoRedirect sends the person to Biz).
  const label = retries.has(error) ? text.retry : again.has(error) ? text.again : text.button;
  const query = new URLSearchParams();
  if (error === 'reauthorize_required') query.set('consent', '1');
  if (returnTo) query.set('return_to', returnTo);
  const action = `/api/ext/biz/profile/login${query.toString() ? `?${query}` : ''}`;
  const switchQuery = returnTo ? `?${new URLSearchParams({return_to: returnTo})}` : '';
  const other = another.has(error)
    ? `<form method="post" action="/api/ext/biz/profile/switch-account${switchQuery}"><button class="secondary" type="submit">${text.another}</button></form>`
    : '';
  const next = error === 'local_session_refused' && logout
    ? `<p><a class="button" href="${logout}">${text.logout}</a></p>`
    : error === 'local_session_refused' ? ''
    : `<form method="post" action="${action}"><button type="submit">${label}</button></form>${other}`;
  // The form's navigation is 303 to Biz, then to the callback, then to `returnTo`; Chrome applies form-action to every hop, so when
  // `returnTo` is an address on another origin (already validated by the caller) that exact origin is allowed too.
  const formAction = new Set(["'self'", bizOrigin]);
  if (returnTo && /^https?:\/\//i.test(returnTo)) formAction.add(new URL(returnTo).origin);
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${SIGN_IN_CSS_HASH}'; img-src data:; form-action ${[...formAction].join(' ')}; frame-ancestors 'none'; base-uri 'none'`,
  });
  const logo = mark();
  res.end(`<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${text.title}</title><style>${SIGN_IN_CSS}</style><main><div class="brand">${logo ? `<img src="${logo}" alt="">` : ''}Fyso</div><h1>${text.title}</h1>${reason ? `<p class="error" role="alert">${reason}</p>` : ''}<p>${error === 'local_session_refused' ? text.localDescription : text.description}</p>
${next}</main></html>`);
}


/** Every value the browser sends under this name: a host-only cookie and a domain one may share it. */
const cookieValues = (req, name) => (req.headers.cookie || '').split(/;\s*/)
  .filter(part => part.startsWith(`${name}=`)).map(part => part.slice(name.length + 1));
const cookieValue = (req, name) => cookieValues(req, name)[0];

// The routes a person without a session needs (their public list, web-identity.cjs, is the same routes through the gateway).
const SIGN_IN_ROUTES = new Set(['/profile/sign-in', '/profile/login', '/profile/switch-account', '/profile/callback', '/profile/handoff', '/profile/handoff/claim', '/profile/status']);
// What a header value may carry: no control characters, UTF-8 bytes (Node writes a header string as Latin-1).
const headerText = value => Buffer.from(String(value).replace(/[\u0000-\u001f\u007f]/g, ''), 'utf8').toString('latin1');
// The routes a browser navigates to (or submits the sign-in page to): a failure there is shown as the sign-in page.
const BROWSER_ROUTES = new Set(['GET /profile/sign-in', 'GET /profile/login', 'POST /profile/login', 'POST /profile/switch-account', 'GET /profile/callback']);
const OFFLOADED_SETUP_ROUTES = new Set(['preview', 'confirm', 'publish-preview', 'publish', 'merge']);
const {botModel} = require('./bot-model.cjs');
const SETUP_OPS = new Map([['status', 'GET'], ['publication-pending', 'GET'], ['preview', 'POST'], ['publish-preview', 'POST'], ['confirm', 'POST'], ['cancel', 'POST'], ['publish', 'POST'], ['merge', 'POST'], ['disconnect', 'POST']]);
// Statuses of the codes the setup answers with; anything else is an unexpected failure.
const SETUP_STATUS = {setup_not_installed: 409, stale_base: 409, merge_conflict: 409, no_access: 403, not_connected: 409, reauthorize_required: 409, frozen: 403, access_required: 403, admin_required: 403, preview_changed: 409, preview_stale: 409, preview_required: 400, framework_update_required: 409, publish_failed: 502, unexpected_response: 502,
  busy: 409, not_renewable: 409, dist_failed: 502, key_unavailable: 502, state_unavailable: 503};

function profileSessions({env = process.env, auth = store({env}), access = projectAccess({env}), now = Date.now, managedSetup, native,
  sessionStore = profileStore({dir: env.FYSO_DATA ? path.join(dataDir(env), 'profile') : null, now}),
  log = message => console.error(message)} = {}) {
  const submitFeedback = feedback({env, access});
  const pending = new Map();
  const sessions = new Map(); // cookie index -> unlocked session
  const remoteTokens = new Map(); // remote token digest -> cookie index
  const secure = env.FYSO_WEB_SCHEME === 'https';
  // One authority per environment: Biz-managed access is the extension's own session (`/session/check`).
  const managed = bizManaged(env);
  // The binding of a sign-in in progress stays host-only. The managed session covers every host of the environment
  // (`Domain=<web domain>`: OpenMausBot, Dagu and the apps get the same person), so it cannot be `__Host-`, which
  // forbids a Domain; `__Secure-` over https. Never the web login's cookie name.
  const shared = managed && Boolean(env.FYSO_WEB_DOMAIN);
  const bindingCookie = secure ? '__Host-fyso_biz_profile_state' : 'fyso_biz_profile_state';
  const sessionCookie = secure ? (shared ? '__Secure-fyso_biz_profile' : '__Host-fyso_biz_profile') : 'fyso_biz_profile';
  const cookie = (name, value, ms, {domain = false} = {}) =>
    `${name}=${value}; Path=/;${domain ? ` Domain=${env.FYSO_WEB_DOMAIN};` : ''} HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}${secure ? '; Secure' : ''}`;
  // Before an environment was Biz-managed its session cookie was host-only on the panel, and over http it has the
  // shared cookie's name. A browser keeps both and sends the older first, so each time the shared one is written the
  // host-only one is expired.
  const hostOnlyCookie = secure ? '__Host-fyso_biz_profile' : 'fyso_biz_profile';
  const sessionSetCookies = (value, ms) => [cookie(sessionCookie, value, ms, {domain: shared}), ...(shared ? [cookie(hostOnlyCookie, '', 0)] : [])];
  const respond = (res, status, headers = {}) => res.writeHead(status, {'Cache-Control': 'no-store', ...headers}).end();
  const enabled = Boolean(env.FYSO_BIZ_ACCESS_ORGANIZATION);
  const webIdentity = req => bizIdentity(env, req.headers);
  // Development only: renew this many seconds before expiry, to exercise rotation without waiting.
  const ahead = Number(env.FYSO_BIZ_PROFILE_REFRESH_AHEAD) * 1000;

  // Persist before the new refresh token is used. A store that cannot be written keeps the
  // session in memory only: it lasts until the environment stops.
  function persist(session) {
    try { sessionStore.write(session); } catch (error) { log(`Fyso Biz: panel session not saved (${error.code || 'error'})`); }
  }

  function end(session) {
    if (session.ended) return;
    session.ended = true;
    sessions.delete(session.index);
    for (const [digest, index] of remoteTokens) if (index === session.index) remoteTokens.delete(digest);
    sessionStore.remove(session.index);
    access.invalidate?.(session.accessToken);
  }

  // The grant the managed setup keeps (auth.sharedProfile) is renewed there, never revoked from here.
  const handedOver = session => auth.profileRef?.() === session.index;

  function live(session) {
    if (!session || session.ended) return null;
    if (session.endsAt <= now()) { end(session); return null; }
    // A record from before use was kept starts its idle time at the first look.
    session.lastSeenAt ??= now();
    if (now() - session.lastSeenAt > SESSION_IDLE) {
      // Nobody used it for a week: it ends and its grant goes with it, unless the managed setup keeps that grant.
      const shared = handedOver(session);
      end(session);
      if (session.refreshToken && !shared) Promise.resolve(auth.revokeProfile?.({clientId: session.clientId, refreshToken: session.refreshToken})).catch(() => {});
      return null;
    }
    return session;
  }

  /** Records that the person is using the session (at most every TOUCH_EVERY: memory, and the store when it keeps it). */
  function touch(session) {
    if (session && !session.ended && now() - session.lastSeenAt >= TOUCH_EVERY) {
      session.lastSeenAt = now();
      if (session.refreshToken || handedOver(session)) persist(session);
    }
    return session;
  }

  // v0.8.x used a host-only cookie. It is read during upgrades so existing managed sessions survive the switch to the
  // shared-domain cookie used by D115 (`carryOver` then moves them to it).
  const sessionSecrets = req => [...new Set([sessionCookie, ...(shared ? [hostOnlyCookie] : [])])].flatMap(name => cookieValues(req, name));

  /** The session this browser's cookie opens, without asking Biz. A stale cookie never hides a live one. */
  function fromCookie(req) {
    for (const secret of sessionSecrets(req)) {
      const session = fromSecret(secret);
      if (session) return session;
    }
    return null;
  }

  function fromSecret(secret) {
    const index = sessionStore.cookieIndex(secret);
    if (!index) return null;
    let session = sessions.get(index);
    if (!session) {
      session = sessionStore.fromCookie(secret);
      if (session) sessions.set(index, session);
    }
    return live(session);
  }

  /**
   * The headers that move a session opened before the environment was Biz-managed to the shared cookie: its host-only
   * one opens the panel but never reaches the other hosts, so OpenMausBot would ask for a sign-in inside its frame. The
   * panel asks for its access on every load, so the answer repeats until the browser has the shared cookie. Such a
   * session may also lack the person's name and email, which the web login used to supply: Biz is asked for them.
   */
  async function carryOver(req, session) {
    if (!shared || !session || session.shared) return {};
    const secret = sessionSecrets(req).find(value => sessionStore.cookieIndex(value) === session.index);
    if (!secret) return {};
    if (!session.name && !session.email) {
      const identity = await Promise.resolve().then(() => access.identity(session.accessToken)).catch(() => null);
      if (identity?.subject === session.subject && (identity.name || identity.email)) {
        Object.assign(session, {name: identity.name, email: identity.email});
        if (!session.ended && (session.refreshToken || handedOver(session))) persist(session);
      }
    }
    return session.ended ? {} : {'Set-Cookie': sessionSetCookies(secret, session.endsAt - now())};
  }

  // Single flight: concurrent calls share one renewal, so a rotating refresh token is spent once.
  async function renew(session) {
    // Biz asking to authorize again (its report) is not renewed away: Biz would keep renewing the grant, and the
    // policy refuses that state. The session ends with its current access token and the panel signs in again, as
    // before sessions lasted. An unreadable report changes nothing here.
    const report = await reportOf(access, session.accessToken).catch(() => null);
    if (report?.reauthorizeRequired) {
      if (session.endsAt > session.accessExpiresAt) { session.endsAt = session.accessExpiresAt; persist(session); }
      return;
    }
    let token;
    try {
      const shared = await auth.sharedProfile?.(session.index);
      // The setup renews its grant in its last minute; until then it hands back the token the session has.
      if (shared?.accessToken === session.accessToken) return;
      if (shared) token = {accessToken: shared.accessToken, expiresAt: shared.expiresAt, refreshToken: session.refreshToken, lifetime: session.accessLifetime};
      // Without a refresh token (Biz sent none) the session ends with its access token (`endsAt`).
      else if (session.refreshToken) token = await auth.refreshProfile({clientId: session.clientId, refreshToken: session.refreshToken});
      else return;
    } catch (error) {
      // Biz refused the renewal: this person must sign in again. Anything else is an outage.
      if (error.message === 'access_denied') end(session);
      return;
    }
    if (session.ended) return;
    access.invalidate?.(session.accessToken);
    Object.assign(session, {accessToken: token.accessToken, refreshToken: token.refreshToken || session.refreshToken,
      accessExpiresAt: token.expiresAt, accessLifetime: token.lifetime || session.accessLifetime});
    persist(session);
  }

  /**
   * A live session with an access token renewed ahead of expiry, or null once Biz refused the renewal.
   * Outages never end it: the current token is kept and the Biz calls behind it fail as before.
   */
  async function fresh(session) {
    if (!live(session)) return null;
    const margin = ahead > 0 ? ahead : Math.min(REFRESH_AHEAD, (session.accessLifetime || 0) / 2);
    if (session.accessExpiresAt - now() > margin) return session;
    session.renewing ??= renew(session).finally(() => { session.renewing = null; });
    await session.renewing;
    return live(session);
  }

  /**
   * Whether a session is this gateway user's. In a Biz-managed environment it is also the same Biz subject, and
   * the user is a Biz web login: a session bound to a local user (or to a subject another login now carries) is none.
   */
  // Managed sessions are tied to Biz's subject, which also lets pre-D115 Biz grants survive the authority migration
  // when the same Biz identity signs in. Local identities still cannot open them because webIdentity requires this org.
  const owns = (session, user, req) => managed
    ? session.subject === user && webIdentity(req) !== null
    : session.user === user;

  /** The signed-in person of this browser and gateway user, with a usable access token, or null. */
  async function current(req) {
    const session = fromCookie(req);
    return session && owns(session, req.headers['remote-user'], req) ? touch(await fresh(session)) : null;
  }

  function revoke(req) {
    const session = fromCookie(req);
    if (session && owns(session, req.headers['remote-user'], req)) {
      const shared = handedOver(session);
      end(session);
      if (session.refreshToken && !shared) auth.revokeProfile?.({clientId: session.clientId, refreshToken: session.refreshToken}).catch(() => {});
    }
    const binding = cookieValue(req, bindingCookie);
    if (binding) {
      for (const [state, entry] of pending) {
        if (entry.binding === binding && entry.user === req.headers['remote-user']) pending.delete(state);
      }
    }
  }

  /**
   * Where a sign-in may send the person back to: a path of the panel's own origin, or an address on the
   * panel's scheme and port at the panel or any host of the project (`<app>.<domain>`), which is where the
   * policy sent them from. Anything else (another site, userinfo, a backslash, the sign-in routes
   * themselves) is null and the panel's overview is used.
   */
  function returnTarget(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\u0000-\u001f\u007f\\]/.test(raw)) return null;
    try {
      const page = new URL(addresses(env).page);
      const target = new URL(raw, page.origin);
      const domain = env.FYSO_WEB_DOMAIN.toLowerCase();
      const host = target.hostname.toLowerCase();
      if (target.protocol !== page.protocol || target.port !== page.port || target.username || target.password ||
          (host !== page.hostname.toLowerCase() && !host.endsWith(`.${domain}`))) return null;
      if (/^\/(?:api\/ext\/biz\/profile|extensions\/biz\/(?:sign-in|oauth))(?:\/|$)/.test(target.pathname)) return null;
      return target.origin === page.origin ? `${target.pathname}${target.search}${target.hash}` : target.href;
    } catch { return null; }
  }

  /**
   * Start the `framework_access` sign-in for this gateway user: a 303 to Biz's authorization page.
   * With `handoff`, the Fyso desktop app's loopback redirect (`http://127.0.0.1:<port>/callback`),
   * the app opens that page in the person's browser instead, where their Biz session already is,
   * receives the code on its loopback and brings it back to the callback below from its own window,
   * which holds the binding cookie. The answer is the page's address, as JSON.
   * With `replacing` (the request of a person who has a session), that session ends once Biz's page is known, and the 303 clears
   * its cookie together with setting the binding: the sign-in that follows is `user`'s (null in a managed environment, where
   * the callback arrives anonymous), not bound to the session it replaces.
   */
  async function startLogin(res, user, handoff = null, returnTo = null, consent = false, replacing = null) {
    const request = handoff
      ? await auth.beginLoopbackProfile(handoff)
      : await auth.beginProfile(new URL('/extensions/biz/oauth/callback', addresses(env).page).href);
    const destination = new URL(request.url);
    const bizOrigin = origin(env.FYSO_BIZ_URL || '');
    if (destination.origin !== bizOrigin ||
        destination.protocol !== new URL(bizOrigin).protocol ||
        destination.pathname !== AUTHORIZATION_PATH) {
      throw new Error('invalid_authorization_url');
    }
    if (consent) destination.searchParams.set('prompt', 'consent');
    const location = `${bizOrigin}${AUTHORIZATION_PATH}?${destination.searchParams.toString()}`;
    const binding = random();
    pending.set(request.state, {request, user, binding, returnTo, expiresAt: now() + LOGIN_TTL});
    const bound = cookie(bindingCookie, binding, LOGIN_TTL);
    if (!handoff) {
      // A failure above leaves the session as it was; from here the person is committed to choosing the account.
      if (replacing) revoke(replacing);
      res.writeHead(303, {'Cache-Control': 'no-store', Location: location, 'Set-Cookie': replacing ? [...sessionSetCookies('', 0), bound] : bound}).end();
      return;
    }
    res.writeHead(200, {'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Set-Cookie': bound});
    res.end(JSON.stringify({url: location, state: request.state}));
  }

  /**
   * `GET /profile/login`: straight to Biz, no page to click. A browser that already holds this gateway
   * user's session goes on to `return_to` instead, so a host that lost track of it (after a restart) finds it again.
   */
  async function automaticLogin(req, res, url, user) {
    const target = returnTarget(url.searchParams.get('return_to'));
    if (await current(req)) { respond(res, 303, {Location: target || DEFAULT_RETURN}); return; }
    await startLogin(res, user, null, target);
  }

  /** Logs a sign-in that failed and returns what the page tells the person: Biz being down is told apart from a refusal, so they retry, and nothing falls back to a local login. */
  function loginFailure(stage, error) {
    const reason = LOGIN_FAILURES.has(error?.message) ? error.message : 'unexpected_error';
    const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? `, HTTP ${error.status}` : '';
    log(`Fyso Biz: panel sign-in failed (${stage}: ${reason}${status})`);
    return BIZ_UNAVAILABLE.has(error?.message) ? 'biz_unavailable' : 'sign_in_failed';
  }

  // The long operations run in a worker thread (setup-offload.cjs): this process also answers the readiness probe.
  const setupOf = () => (managedSetup ??= require('./setup-offload.cjs').offload(require('./managed-setup.cjs').setup({env, access}), {env}));

  async function finishLogin(req, res, url, user) {
    // A sign-in that ends without a session shows the page with the reason and never redirects again.
    // The page's actions come back to where this sign-in was going (set once the callback is known to be this browser's own).
    let returnTo = null;
    const refuse = (status, error) => signInPage(req, res, origin(env.FYSO_BIZ_URL || ''), {status, error, returnTo});
    const state = url.searchParams.get('state');
    const entry = pending.get(state);
    if (!entry || entry.user !== user || entry.binding !== cookieValue(req, bindingCookie)) {
      refuse(400, 'invalid_state');
      return;
    }
    pending.delete(state);
    returnTo = entry.returnTo;
    if (url.searchParams.has('error')) { refuse(403, 'access_denied'); return; }
    const fail = (stage, error) => refuse(502, loginFailure(stage, error));

    let token;
    try {
      token = await auth.finishProfile(entry.request, url.searchParams.get('code'));
    } catch (error) {
      return fail('token_exchange', error);
    }
    let opened;
    try {
      opened = await openSession(req, user, token);
    } catch (error) {
      return fail('profile_validation', error);
    }
    if (opened.error) { refuse(403, opened.error); return; }
    respond(res, 303, {Location: entry.returnTo || DEFAULT_RETURN, 'Set-Cookie': [cookie(bindingCookie, '', 0), ...opened.cookies]});
    opened.after();
  }

  /**
   * The panel grant the Fyso desktop app left when it created this environment opens this window's
   * session (auth.claimPanelGrant), with the same checks as the callback. 404 when there is none or the window's
   * `X-Fyso-Grant-Claim` secret is missing or wrong (the grant stays).
   */
  async function claimGrant(req, res, user) {
    const token = await auth.claimPanelGrant?.(req.headers['x-fyso-grant-claim']);
    if (!token) { respond(res, 404); return; }
    const opened = await openSession(req, user, token);
    if (opened.error) { respond(res, 403); return; }
    respond(res, 204, {'Set-Cookie': opened.cookies});
    opened.after();
  }

  /** A panel session for this gateway user from a `framework_access` grant, or `{error}` (a code of `errors`) when it may not open one. */
  async function openSession(req, user, token) {
    let opened;
    try { opened = await openSessionChecked(req, user, token); } catch (error) { discard(token); throw error; }
    if (opened.error) discard(token);
    return opened;
  }

  /** A grant that opened no session is of no use to anyone: revoked at Biz, best effort. */
  function discard(token) {
    if (token?.refreshToken) Promise.resolve(auth.revokeProfile?.({clientId: token.clientId, refreshToken: token.refreshToken})).catch(() => {});
  }

  async function openSessionChecked(req, user, token) {
    const identity = await access.identity(token.accessToken);
    if (token.expiresAt - now() < 1000) return {error: 'sign_in_refused'};
    // A Biz-managed environment names the person by the profile token itself (its organization was checked above). Nobody
    // is signed in yet (`user` null) or the session that is stays: a grant of another subject never merges into it, the
    // person signs out first. A local web login (Remote-User without a Biz identity) never opens one.
    if (managed && user !== null) {
      if (!webIdentity(req)) return {error: 'local_session_refused'};
      if (identity.subject !== user) return {error: 'identity_mismatch'};
    }
    // A web login whose user is an email address (another provider) must be the same person Biz signed in. A Biz
    // that sends no email in the profile cannot be checked this way, and keeps the checks above.
    if (emailLike(user) && typeof identity.email === 'string' && identity.email &&
        identity.email.toLowerCase() !== user.toLowerCase()) {
      return {error: 'identity_mismatch'};
    }
    // Without a refresh token the session cannot outlive its access token.
    const endsAt = token.refreshToken ? now() + SESSION_MAX : Math.min(now() + SESSION_TTL, token.expiresAt);

    revoke(req);
    const secret = random();
    access.invalidate?.(token.accessToken);
    const session = sessionStore.create(secret, {user: managed ? identity.subject : user, subject: identity.subject,
      name: identity.name, email: identity.email, clientId: token.clientId,
      accessToken: token.accessToken, refreshToken: token.refreshToken || '', accessExpiresAt: token.expiresAt,
      accessLifetime: token.lifetime, endsAt, lastSeenAt: now(), ...(shared && {shared: true})});
    sessions.set(session.index, session);
    if (token.refreshToken) persist(session);
    // A sync paused (or a frozen project) is resumed with the new grant, once the response is out: the grant only
    // replaces the project's when Biz says this person may connect the agent (managed-setup `reauthorized`), then the
    // sync runs. The kept grant is this session's from now on (`ref`): the session renews through it.
    const grant = Object.defineProperty(token, 'ref', {value: session.index});
    return {
      cookies: sessionSetCookies(secret, endsAt - now()),
      after: () => {
        // A team sync an extension update left waiting for this consent runs once the grant is kept (never twice, never blocking).
        const deliverPending = () => { try { require('./managed-teams-pending.cjs').resume({env}); } catch { /* the sync workflow delivers it */ } };
        setImmediate(async () => {
          try {
            if (await setupOf().reauthorized?.(grant) === true) await setupOf().sync();
          } catch { /* the sign-in itself succeeded; sync records its own failures */ }
          finally { access.invalidate?.(token.accessToken); }
          deliverPending();
        });
      },
    };
  }

  async function issueRemoteToken(req, res) {
    const session = await current(req);
    if (!secure || !session || !await access.can(session.accessToken, 'app:mcp')) {
      respond(res, 403);
      return;
    }
    const keep = Boolean(session.refreshToken) || handedOver(session);   // read first: a failed read changes nothing
    const secret = random();
    const digest = createHash('sha256').update(secret).digest('hex');
    for (const [known, index] of remoteTokens) if (index === session.index) remoteTokens.delete(known);
    sessionStore.attachRemote(session, digest);
    remoteTokens.set(digest, session.index);
    if (keep) persist(session);
    res.writeHead(200, {'Cache-Control': 'no-store', 'Content-Type': 'application/json'});
    res.end(JSON.stringify({token: `fyso-ext-biz.${secret}`, expiresAt: session.endsAt}));
  }

  function expireSessions() {
    for (const [state, entry] of pending) if (entry.expiresAt <= now()) pending.delete(state);
    // A session whose kept grant cannot be read now is not ended: the next request looks again.
    for (const session of sessions.values()) try { live(session); } catch { /* retryable */ }
  }

  /** A failed read of persisted state (`state_unavailable`) or a client registration of unknown outcome (`registration_pending`) is retryable: 503. Anything else unexpected: 502. */
  const failedStatus = error => ['state_unavailable', 'registration_pending'].includes(error?.message) ? 503 : 502;

  /**
   * Managed setup (managed-setup.cjs). The person's own session is the credential: connecting keeps
   * its profile grant for the distribution commands and the sync; cancel and disconnect remove it.
   */
  async function setupRoute(req, res, op) {
    const session = await current(req);
    const json = (status, body) => {
      res.writeHead(status, {'Cache-Control': 'no-store', 'Content-Type': 'application/json'});
      res.end(JSON.stringify(body));
    };
    if (!session) return respond(res, 403);
    setupOf();
    try {
      if (op === 'publication-pending') {
        const report = await reportOf(access, session.accessToken).catch(() => null);
        if (report?.admin !== true || report.reauthorizeRequired || !managedSetup.status().connected) {
          return json(200, {pending: false});
        }
        const pending = await managedSetup.publicationPending().catch(() => false);
        return json(200, {pending});
      }
      if (op === 'status') {
        const [report, identity] = await Promise.all([
          reportOf(access, session.accessToken).catch(() => null),
          Promise.resolve().then(() => access.identity(session.accessToken)).catch(() => null),
        ]);
        if (report && !report.reauthorizeRequired) managedSetup.noteReport?.(report);
        const web = webIdentity(req);
        const name = web?.subject === identity?.subject ? web?.name ?? '' : '';
        const account = identity?.subject === session.subject
          ? {name: identity.name || name, organization: identity.organization}
          : undefined;
        return json(200, {...managedSetup.status(), account, bizVersion: report?.setup?.version ?? null, admin: report?.admin === true, offered: report?.setup ?? null, remoteFrozen: report?.frozen === true, noAccess: report?.frozen === true && !managedSetup.status().version});
      }
      if (op === 'preview' || op === 'publish-preview') {
        // The worker keeps the grant under the setup lock, before the distribution commands read it. A grant it
        // already keeps for this session is renewed there: handing over the session's copy again would replace it.
        const {accessToken, refreshToken, clientId, accessExpiresAt: expiresAt, index: ref} = session;
        const grant = handedOver(session) ? undefined : {accessToken, refreshToken, clientId, expiresAt, ref};
        if (op === 'preview') return json(200, await managedSetup.preview({grant}));
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 2048) return json(400, {error: 'invalid_input'}); }
        let body;
        try { body = JSON.parse(raw || '{}'); } catch { return json(400, {error: 'invalid_input'}); }
        return json(200, await managedSetup.publishPreview({grant, saveSnapshot: body?.saveSnapshot === true}));
      }
      if (op === 'confirm') {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 2048) return json(400, {error: 'invalid_input'}); }
        const {digest} = JSON.parse(raw || '{}');
        return json(200, await managedSetup.apply({digest: typeof digest === 'string' ? digest : ''}));
      }
      if (op === 'publish') {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 2048) return json(400, {error: 'invalid_input'}); }
        let body;
        try { body = JSON.parse(raw || '{}'); } catch { return json(400, {error: 'invalid_input'}); }
        return json(200, await managedSetup.publish({version: typeof body?.version === 'string' ? body.version : '', digest: typeof body?.digest === 'string' ? body.digest : ''}));
      }
      if (op === 'merge') {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 65536) return json(400, {error: 'invalid_input'}); }
        const {ours, theirs} = JSON.parse(raw || '{}');
        return json(200, await managedSetup.mergeAndPublish({ours, theirs}));
      }
      access.invalidate?.(session.accessToken);
      return json(200, managedSetup.disconnect());
    } catch (error) {
      json(SETUP_STATUS[error.message] || 502, {error: SETUP_STATUS[error.message] ? error.message : 'setup_failed', ...(error.files ? {files: error.files} : {}), ...(typeof error.detail === 'string' && error.detail ? {detail: error.detail.slice(0, 500)} : {})});
    } finally {
      if (OFFLOADED_SETUP_ROUTES.has(op)) access.invalidate?.(session.accessToken);
    }
  }

  /** The web login's own sign-out, on the auth host (where a local session of another gateway might still exist). */
  function webLogout() {
    const auth = new URL(addresses(env).page);
    auth.hostname = `auth.${env.FYSO_WEB_DOMAIN}`;
    return `${auth.origin}/logout`;
  }

  /**
   * `GET /session/check` (session.caddy, a `forward_auth` of the gateway's managed mode): who this browser is, for every
   * request of the environment. The gateway sends the original method, host and URI, and the browser's cookies.
   * - A live session of this organization: 204 with `Remote-User` (the session's Biz subject, also what its remote MCP
   *   token reports), `Remote-Groups` (the organization) and `Remote-Name`/`Remote-Email` when Biz gave them.
   * - No session, on the sign-in routes of the panel host (web-identity.cjs): 204 with `X-Fyso-Session-Public: biz`
   *   and no person. The policy still runs after it.
   * - Otherwise what the client should see: a redirect to the sign-in page for a page, 401 `sign_in_required` for an API.
   *   What the person may do once signed in (denied, Biz unavailable, consent expired) is the policy's answer.
   */
  async function sessionCheck(req, res) {
    if (!managed) { respond(res, 404); return; }
    const given = name => typeof req.headers[name] === 'string' ? req.headers[name] : '';
    expireSessions();
    const found = fromCookie(req);
    // A session of a local user (or another subject) is none here: the person signs in with Fyso Business.
    const session = found && found.user === found.subject ? touch(await fresh(found)) : null;
    if (session) {
      respond(res, 204, {
        'Remote-User': headerText(session.subject), 'Remote-Groups': headerText(env.FYSO_BIZ_ACCESS_ORGANIZATION),
        ...(session.name && {'Remote-Name': headerText(session.name)}), ...(session.email && {'Remote-Email': headerText(session.email)}),
      });
      return;
    }
    const method = given('x-forwarded-method') || 'GET', uri = given('x-forwarded-uri') || '/';
    const path = uri.split(/[?#]/)[0];
    let host = '';
    try { host = new URL(`http://${given('x-forwarded-host')}`).hostname.toLowerCase(); } catch { /* no host: not the panel */ }
    if (host && host === `panel.${String(env.FYSO_WEB_DOMAIN).toLowerCase()}` && publicSignIn(method, path)) {
      respond(res, 204, {'X-Fyso-Session-Public': 'biz'});
      return;
    }
    if (method !== 'GET' || /^\/(?:api|config)\//.test(path)) {
      res.writeHead(401, {'Cache-Control': 'no-store', 'Content-Type': 'application/json'});
      res.end(JSON.stringify({state: 'sign_in_required'}));
      return;
    }
    // A page of the panel, or of another host of the environment (the person comes back to it once signed in).
    let location = '/extensions/biz/sign-in';
    try {
      const page = new URL(addresses(env).page);
      const back = new URL(uri, page.origin);
      if (host !== page.hostname.toLowerCase()) { back.hostname = host; location = new URL(location, page).href; }
      const target = back.origin === page.origin ? `${back.pathname}${back.search}` : back.href;
      if (target !== '/') location += `?${new URLSearchParams({return_to: target})}`;
    } catch { /* no public address: the relative page */ }
    respond(res, 303, {Location: location});
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const setupOp = /^\/profile\/setup\/([a-z-]+)$/.exec(url.pathname)?.[1];
    if (setupOp && SETUP_OPS.get(setupOp) === req.method) {
      if (!enabled) { respond(res, 404); return true; }
      if (typeof req.headers['remote-user'] !== 'string' || !req.headers['remote-user']) { respond(res, 401); return true; }
      if (managed && !webIdentity(req)) { respond(res, 403); return true; }
      expireSessions();
      try { await setupRoute(req, res, setupOp); } catch (error) { if (!res.headersSent) respond(res, failedStatus(error)); }
      return true;
    }
    if (!['/profile/bot-model', '/profile/sign-in', '/profile/login', '/profile/switch-account', '/profile/handoff', '/profile/handoff/claim', '/profile/callback', '/profile/logout', '/profile/status', '/profile/mcp-token', '/profile/feedback', '/profile/access'].includes(url.pathname)) return false;
    if (!enabled) {
      respond(res, url.pathname === '/profile/access' ? 204 : 404);
      return true;
    }

    // In a managed environment a person without a session reaches the sign-in routes with no `Remote-User` at all
    // (`/session/check` lets them through as public); everything else needs the session's subject.
    const anonymous = managed && !req.headers['remote-user'] && SIGN_IN_ROUTES.has(url.pathname);
    const user = anonymous ? null : req.headers['remote-user'];
    if (!anonymous && (typeof user !== 'string' || !user)) { respond(res, 401); return true; }
    expireSessions();

    try {
      // A local session never opens a Biz-managed environment: navigations get the state page that says so (and
      // offers the web login's sign-out), the API routes 403. Nothing here signs in, redirects or falls back to local.
      if (managed && !anonymous && !webIdentity(req)) {
        if (BROWSER_ROUTES.has(`${req.method} ${url.pathname}`)) {
          signInPage(req, res, origin(env.FYSO_BIZ_URL || ''), {status: 403, error: 'local_session_refused', logout: webLogout()});
          return true;
        }
        if (['/profile/handoff', '/profile/handoff/claim', '/profile/mcp-token', '/profile/feedback', '/profile/bot-model'].includes(url.pathname)) {
          respond(res, 403);
          return true;
        }
      }
      if (url.pathname === '/profile/feedback') {
        await submitFeedback(req, res, url, await current(req));
        return true;
      }
      switch (req.method + ' ' + url.pathname) {
      case 'GET /profile/sign-in': {
        // With an `error` the page explains it and never goes on by itself (that is what stops a redirect loop).
        const error = url.searchParams.get('error');
        // Someone the web login just signed in with Fyso Business goes straight on to Biz, and so does anyone the
        // policy sent with `auto=1` (the navigation path of a framework whose route cannot carry /login): the page
        // would only ask them to choose Fyso Business again.
        if (error === null && (managed || url.searchParams.get('auto') === '1')) { await automaticLogin(req, res, url, user); break; }
        // The login answers 303 to Biz, and the callback to the return target; Chrome applies form-action to every redirect, so the Biz
        // origin and the validated return origin (when it is not the panel's own) must be allowed (never a wildcard).
        signInPage(req, res, origin(env.FYSO_BIZ_URL || ''), {error, returnTo: returnTarget(url.searchParams.get('return_to'))});
        break;
      }
      case 'GET /profile/login':
        await automaticLogin(req, res, url, user);
        break;
      case 'POST /profile/login':
        await startLogin(res, user, null, returnTarget(url.searchParams.get('return_to')), url.searchParams.get('consent') === '1');
        break;
      case 'POST /profile/switch-account':
        // The remedy for a refused account (panel_access_denied, identity_mismatch): end the current session and ask Biz
        // for whichever account the person picks. In a managed environment nobody is signed in by the time the callback
        // arrives, so the login is not bound to a user; elsewhere it stays the web login's user.
        await startLogin(res, managed ? null : user, null, returnTarget(url.searchParams.get('return_to')), false, req);
        break;
      case 'POST /profile/handoff': {
        const redirect = loopbackRedirect(url.searchParams.get('redirect_uri'));
        if (!redirect) { respond(res, 400); break; }
        await startLogin(res, user, redirect);
        break;
      }
      case 'POST /profile/handoff/claim':
        await claimGrant(req, res, user);
        break;
      case 'GET /profile/callback':
        await finishLogin(req, res, url, user);
        break;
      case 'GET /profile/bot-model':
      case 'POST /profile/bot-model': {
        const session = await current(req);
        if (!session) { respond(res, 403); break; }
        const report = await reportOf(access, session.accessToken);
        await botModel(req, res, url, {env, report});
        break;
      }
      case 'POST /profile/logout':
        revoke(req);
        respond(res, 204, {'Set-Cookie': sessionSetCookies('', 0)});
        break;
      case 'POST /profile/mcp-token':
        await issueRemoteToken(req, res);
        break;
      case 'GET /profile/access': {
        // A native helper's bearer (D113) has the person's own report, like their panel session.
        const person = await current(req);
        const session = person ?? await native?.current(req) ?? null;
        const report = session ? await reportOf(access, session.accessToken)
          : {capabilities: [], admin: false, departments: [], policy: null, reauthorizeRequired: false};
        // Keep the framework's exact-match response and resolve Teams' known workflow IDs
        // with the gateway matcher, including wildcard grants in legacy project mode.
        const capabilities = new Set(concrete(report.capabilities));
        for (const workflow of ['ext-biz-team', 'fyso-bots-plan', 'fyso-bots-apply']) {
          const permission = `workflow:${workflow}:run`;
          if (report.frozen !== true && !isFrozen(env) && capabilities.has('app:panel') &&
              allows(report.capabilities, permission)) capabilities.add(permission);
          else capabilities.delete(permission);
        }
        res.writeHead(200, {'Cache-Control': 'no-store', 'Content-Type': 'application/json', ...await carryOver(req, person)});
        const remoteCredentialPath = secure && allows(report.capabilities, 'app:mcp')
          ? '/api/ext/biz/profile/mcp-token' : undefined;
        // `departments`, `admin` and `policy` feed the panel's "Your departments" tab; they are display data only.
        res.end(JSON.stringify({capabilities: [...capabilities], remoteCredentialPath, admin: report.admin,
          departments: report.departments, policy: report.policy,
          ...(report.reauthorizeRequired ? {reauthorizeRequired: true} : {})}));
        break;
      }
      case 'GET /profile/status':
        res.writeHead(200, {'Cache-Control': 'no-store', 'Content-Type': 'application/json'});
        // The person behind the session: their Biz subject and the email and name Biz sent for that same subject (never
        // another person's): in a managed environment the ones the session kept from Biz (the gateway's headers reach this
        // process as Latin-1), otherwise those of the web login that opened it.
        const session = await current(req);
        const web = session && webIdentity(req);
        const email = (managed && session?.email) || web?.email, name = (managed && session?.name) || web?.name;
        res.end(JSON.stringify(session
          ? {connected: true, subject: session.subject, ...(email && {email}), ...(name && {name})}
          : {connected: false}));
        break;
      default:
        respond(res, 405);
      }
    } catch (error) {
      // Browser sign-in receives a retryable page; API callers retain the appropriate retry status.
      if (BROWSER_ROUTES.has(`${req.method} ${url.pathname}`) && !res.headersSent) {
        signInPage(req, res, origin(env.FYSO_BIZ_URL || ''), {status: failedStatus(error), error: loginFailure('start', error)});
      } else respond(res, failedStatus(error));
    }
    return true;
  }

  /** The session a remote MCP token (its digest) belongs to, with a usable access token, or null. */
  async function remote(digest) {
    const index = remoteTokens.get(digest);
    let session = index && sessions.get(index);
    if (!session) {
      session = sessionStore.fromRemote(digest);
      if (!session) return null;
      session = sessions.get(session.index) || session;
      sessions.set(session.index, session);
      remoteTokens.set(digest, session.index);
    }
    return touch(await fresh(session));
  }

  /**
   * The most recent live profile session of a web user, for requests that cannot carry the profile
   * cookie (outside a managed environment it is host-only on the panel, so other app hosts never receive it).
   * The gateway's `Remote-User` is the credential; the session was bound to that user when it was created.
   * Only sessions opened since this process started are known: a stored one needs its cookie first.
   * Not for a managed environment's policy: there the cookie covers every host and one subject may hold several
   * live sessions (a grant each), so which one answers must be the one the request's cookie opens (`current`).
   */
  async function forUser(user) {
    if (typeof user !== 'string' || !user) return null;
    let found = null;
    // The policy has checked the Biz web login; the session must be of that same Biz subject.
    for (const session of sessions.values()) if (session.user === user && (!managed || session.subject === user) && live(session)) found = session;
    return found && touch(await fresh(found));
  }

  /** The access report of a web user's latest live profile session (departments and roles), or null without one. */
  async function report(user) {
    const session = await forUser(user);
    return session ? reportOf(access, session.accessToken) : null;
  }

  return {handle, sessionCheck, current, forUser, remote, revoke, report};
}

module.exports = {profileSessions};
