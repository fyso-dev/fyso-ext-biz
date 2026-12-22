// OAuth 2.1 client for Fyso Biz: dynamic registration, PKCE login and refresh.
// Tokens live only in this project's runtime data (.data/ext/biz/), never in git,
// browser storage, URLs or workflow parameters.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const {writePrivate, preparePrivate, syncDirectory} = require('./atomic-write.cjs');
const {lockPrivate} = require('./private-lock.cjs');
const {readText} = require('./read-state.cjs');

const AGENT_SCOPE = 'mcp';
const PROFILE_SCOPE = 'framework_access';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
// A native app's redirect (RFC 8252 §7.3): registered without a port, used with the one the app
// listens on. Only the Fyso desktop app's panel sign-in uses it (profile-session.cjs, handoff).
const LOOPBACK_CALLBACK = 'http://127.0.0.1/callback';
// How long a panel grant the desktop app left at creation may wait for the panel to open.
const PANEL_GRANT_TTL = 24 * 60 * 60 * 1000;
const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/callback$/;

/** The app's loopback redirect, or null: `http://127.0.0.1:<port>/callback`, port 1024–65535. */
function loopbackRedirect(value) {
  const port = typeof value === 'string' ? Number(LOOPBACK_REDIRECT.exec(value)?.[1]) : NaN;
  return port >= 1024 && port <= 65535 ? value : null;
}

/** Biz origin: HTTPS, or HTTP only on a loopback host for local development. */
function origin(value) {
  let url;
  try { url = new URL(value); } catch { throw Error('invalid_origin'); }
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if ((url.protocol !== 'https:' && !local) || url.username || url.password || url.search || url.hash || !['/', ''].includes(url.pathname)) throw Error('invalid_origin');
  return url.origin;
}

function dataDir(env = process.env) {
  if (!env.FYSO_DATA) throw Error('project environment required');
  return path.join(env.FYSO_DATA, 'ext', 'biz');
}

/** Public addresses of this project's gateway (D62: the scheme comes from the provider). */
function addresses(env = process.env) {
  const scheme = env.FYSO_WEB_SCHEME || 'http';
  if (!env.FYSO_WEB_DOMAIN || !['http', 'https'].includes(scheme)) throw Error('project environment required');
  const port = scheme === 'https' ? '' : `:${env.FYSO_HTTP_PORT}`;
  const host = app => `${scheme}://${app}.${env.FYSO_WEB_DOMAIN}${port}`;
  return {callback: `${host('biz')}/callback`, login: `${host('biz')}/login`, page: `${host('panel')}/#/extensions/biz/overview`};
}

const unavailable = cause => Object.assign(Error('state_unavailable'), {cause});
/**
 * The JSON in a state file. Null when the file is absent (ENOENT) or what was read is not JSON. Any other
 * read error (EIO, EACCES, ...) throws `state_unavailable` with the original as `cause`: a failed read is
 * retryable, never "not connected" nor a reason to register or write again.
 */
function readJson(file) {
  let text;
  try { text = readText(file); } catch (cause) { throw unavailable(cause); }
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}
/**
 * Registrations in this process, by client file + origin + callback (so by environment, across `store()` instances):
 * `registering` serializes them; `issued` keeps a client_id Biz issued whose file could not be saved, so the retry in the
 * same process saves that same client instead of registering another one. A restart loses `issued`, so a registration
 * also leaves a durable pending file (`<client>.pending.json`) before Biz is called, see `client()`.
 */
const registering = new Map(), issued = new Map();

async function json(response) {
  let body = null;
  try { body = await response.json(); } catch { /* handled below */ }
  return body;
}

function store({env = process.env, transport = fetch, now = Date.now} = {}) {
  const dir = dataDir(env), tokensFile = path.join(dir, 'oauth.json'), profileFile = path.join(dir, 'profile-oauth.json');
  const bizOrigin = () => origin(env.FYSO_BIZ_URL || '');
  const contextKey = saved => {
    if (!saved?.accessToken || typeof saved.origin !== 'string') return null;
    const identity = [saved.origin, saved.clientId, saved.contextGrantId || saved.connectedAt || 'legacy'];
    return `oauth-${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
  };
  function discardContext(saved) {
    const key = contextKey(saved);
    const directory = path.join(dir, 'context');
    if (key && fs.existsSync(directory)) {
      fs.rmSync(path.join(directory, key), {recursive:true, force:true});
      syncDirectory(directory);
    }
  }
  /**
   * The last starting context of the agent grant (mcp-proxy.cjs), for when Biz does not answer. It lives in the folder of
   * that grant (`contextKey`), so a new connection or a logout deletes it, and is private like the grant next to it.
   */
  const startFile = key => path.join(dir, 'context', key, 'start.json');
  const startKey = () => { const saved = readJson(tokensFile); return saved?.origin === bizOrigin() && !saved.contextRevoked ? contextKey(saved) : null; };
  /** Keep a context read with the grant `key` names; false when that grant is no longer the connection. */
  function keepStart(key, {text, generatedAt}) {
    return mutateAgent(() => {
      if (!key || startKey() !== key) return false;
      writePrivate(startFile(key), {text, generatedAt, savedAt: now()});
      return true;
    });
  }
  function keptStart(maxAge) {
    const key = startKey(), saved = key && readJson(startFile(key));
    return saved && now() - saved.savedAt <= maxAge ? {text: saved.text, generatedAt: saved.generatedAt} : null;
  }
  function dropStart() {
    const key = startKey();
    if (key) fs.rmSync(startFile(key), {force: true});
  }
  function mutateAgent(fn) {
    const release = lockPrivate(path.join(dir, 'agent-grant.lock'), {now, busy:'refresh_busy'});
    try { return fn(); } finally { release(); }
  }
  function retireContext(saved) {
    if (!contextKey(saved)) return;
    // Fence publication durably before deletion. Keep the reference until cleanup succeeds.
    if (!saved.contextRevoked) writePrivate(tokensFile, {...saved, contextRevoked:true});
    discardContext(saved);
  }
  async function metadata() {
    const base = bizOrigin();
    let response;
    try { response = await transport(`${base}/.well-known/oauth-authorization-server`, {redirect: 'error', signal: AbortSignal.timeout(15000)}); }
    catch { throw Error('connection_failed'); }
    const meta = response.ok ? await json(response) : null;
    if (!meta?.authorization_endpoint || !meta.token_endpoint || !meta.registration_endpoint) throw Error('oauth_not_supported');
    // Every endpoint must belong to the configured origin.
    for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
      if (new URL(meta[key]).origin !== base) throw Error('oauth_not_supported');
    }
    if (!(meta.code_challenge_methods_supported || []).includes('S256')) throw Error('oauth_not_supported');
    return meta;
  }

  /**
   * A public client registered once per Biz origin and callback address. The desktop app's loopback
   * client has its own file, so it never replaces the panel's web callback client. One registration at
   * a time per file, even across `store()` instances. Everything local that can fail (reading the file,
   * preparing the folder) is done before Biz is called.
   *
   * Biz's registration (RFC 7591) has no idempotency key and no way to look a client up, so a client Biz issued
   * and this process lost cannot be found again. Before asking Biz, a durable pending file
   * (`client.json` -> `client.pending.json`, same name pattern for the other client files) records the attempt:
   * - a pending file with a `clientId` (Biz issued it, the client file could not be saved) is saved as the client, no Biz call;
   * - a pending file without one (the outcome of an earlier call is unknown) throws `registration_pending` and never
   *   registers again; removing it is a manual decision (docs/integration.md);
   * - a pending file that cannot be written is `state_unavailable`: Biz is not called;
   * - reading and reserving the pending file happen under a lock folder (`client.pending.lock`, created with mkdir, released before
   *   Biz is called), so two processes on one data folder never both register: the one that finds the lock taken throws
   *   `registration_pending` (Biz is not called), and the one that takes it afterwards finds the pending file. The lock is never
   *   removed automatically: one left by a crash is like a pending file of unknown outcome and is removed by hand (docs/integration.md);
   * - a refusal by Biz (4xx other than 408/429) issued nothing and removes the pending file; a network error, a timeout,
   *   a 5xx or an answer without client_id keeps it.
   * If saving fails after Biz issued the client, the id is kept in memory (`issued`) and added to the pending file,
   * and `state_unavailable` is thrown, so the retry (in this process or after a restart) saves it rather than registering again.
   */
  function client(meta, redirectUri, scope, file) {
    const name = file || (redirectUri === LOOPBACK_CALLBACK ? 'profile-loopback-client.json' : scope === PROFILE_SCOPE ? 'profile-client.json' : 'client.json');
    const clientFile = path.join(dir, name), key = JSON.stringify([clientFile, bizOrigin(), redirectUri]);
    if (!registering.has(key)) registering.set(key, register(meta, redirectUri, scope, clientFile, key).finally(() => registering.delete(key)));
    return registering.get(key);
  }

  async function register(meta, redirectUri, scope, clientFile, key) {
    const bizUrl = bizOrigin(), pendingFile = path.join(dir, `${path.basename(clientFile, '.json')}.pending.json`);
    // Best effort: once the client file is valid it is found first, so a leftover pending file is harmless.
    const clearPending = () => { try { fs.rmSync(pendingFile, {force: true}); } catch { /* found after the client file next time */ } };
    const saveClient = clientId => {
      try { writePrivate(clientFile, {origin: bizUrl, redirectUri, clientId}); } catch (cause) { return cause; }
      issued.delete(key);
      clearPending();
      return null;
    };
    const saved = readJson(clientFile);
    if (saved?.origin === bizUrl && saved.redirectUri === redirectUri && saved.clientId) { issued.delete(key); clearPending(); return saved.clientId; }
    try { preparePrivate(dir); } catch (cause) { throw unavailable(cause); }   // never ask Biz for a client that cannot be kept
    let clientId = issued.get(key), pending = null;
    if (!clientId) {
      // Read, decide and reserve (the pending file) are exclusive across processes: without it two processes that both found no
      // pending file would both call Biz, and only the last client saved could redeem a code. A directory, because mkdir is atomic.
      // All of it is synchronous and released before Biz is called; the next process then finds the pending file.
      const lock = path.join(dir, `${path.basename(clientFile, '.json')}.pending.lock`);
      try { fs.mkdirSync(lock, {mode: 0o700}); }
      catch (cause) { throw cause?.code === 'EEXIST' ? Error('registration_pending') : unavailable(cause); }   // Biz is not called
      try {
        // Another process may have finished between the first read and the lock.
        const current = readJson(clientFile);
        if (current?.origin === bizUrl && current.redirectUri === redirectUri && current.clientId) { issued.delete(key); clearPending(); return current.clientId; }
        const earlier = readJson(pendingFile);
        // Present but unreadable as a record: what it held is unknown, so it blocks like one without a client_id.
        if (earlier === null ? fs.existsSync(pendingFile) : (typeof earlier !== 'object' || Array.isArray(earlier))) throw Error('registration_pending');
        if (earlier?.origin === bizUrl && earlier.redirectUri === redirectUri) {
          if (typeof earlier.clientId !== 'string' || !earlier.clientId) throw Error('registration_pending');
          const cause = saveClient(earlier.clientId);
          if (cause) throw unavailable(cause);
          return earlier.clientId;
        }
        // Another environment configuration's leftover (never a matching one): replaced by this attempt.
        pending = {origin: bizUrl, redirectUri, nonce: crypto.randomUUID(), startedAt: new Date(now()).toISOString()};
        try { writePrivate(pendingFile, pending); } catch (cause) {   // durable before Biz can issue anything
          clearPending();   // a failure after the rename (cleanup, folder sync) must not leave a record of a call that was never made
          throw unavailable(cause);
        }
      } finally {
        try { fs.rmdirSync(lock); } catch { /* a leftover lock folder is removed by hand, like the pending file */ }
      }
      let response;
      try {
        response = await transport(meta.registration_endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({client_name: `Fyso ${scope === PROFILE_SCOPE ? 'sign-in' : 'project'} ${env.FYSO_PROJECT || ''}`.trim(), redirect_uris: [redirectUri],
            grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none'})});
      } catch { throw Error('connection_failed'); }   // the outcome is unknown: the pending file stays
      const body = response.ok ? await json(response) : null;
      if (!body?.client_id) {
        // A definite refusal issued nothing; 408, 429, 5xx and an answer without client_id leave the outcome unknown.
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) clearPending();
        throw Error('registration_failed');
      }
      clientId = body.client_id;
      issued.set(key, clientId);
    }
    const cause = saveClient(clientId);
    if (cause) {
      // Remember the id across a restart; failing to is no worse than before.
      try { writePrivate(pendingFile, {...(pending || {origin: bizUrl, redirectUri}), clientId}); } catch { /* the id stays in memory */ }
      throw unavailable(cause);
    }
    return clientId;
  }

  /** Authorization request for the browser; the verifier stays with the caller. */
  async function begin(redirectUri, scope = AGENT_SCOPE, registered = redirectUri) {
    const meta = await metadata(), clientId = await client(meta, registered, scope);
    const verifier = crypto.randomBytes(32).toString('base64url'), state = crypto.randomBytes(24).toString('base64url');
    const url = new URL(meta.authorization_endpoint);
    url.search = new URLSearchParams({response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope,
      state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'}).toString();
    if (scope === PROFILE_SCOPE && env.FYSO_BIZ_ACCESS_ORGANIZATION) {
      url.searchParams.set('organization', env.FYSO_BIZ_ACCESS_ORGANIZATION);
    }
    return {url: url.toString(), state, verifier, clientId, redirectUri, scope, origin: bizOrigin()};
  }

  async function grant(meta, params) {
    let response;
    try {
      response = await transport(meta.token_endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams(params).toString()});
    } catch { throw Error('connection_failed'); }
    const body = await json(response);
    if (!response.ok) {
      // Only a definite OAuth rejection ends the session. Gateways can send generic 4xx responses.
      const refused = response.status >= 400 && response.status < 500 && response.status !== 429 &&
        (body?.error === 'invalid_grant' || body?.error === 'invalid_client');
      if (refused) throw new Error('access_denied');
      throw Object.assign(new Error('remote_unavailable'), {grantStatus: response.status});
    }
    if (!body?.access_token || String(body.token_type).toLowerCase() !== 'bearer') throw new Error('remote_unavailable');
    return body;
  }
  const save = (body, clientId, previous = {}, file = tokensFile) => writePrivate(file, {
    origin: bizOrigin(), clientId, accessToken: body.access_token,
    refreshToken: body.refresh_token || previous.refreshToken || null,
    expiresAt: now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
    connectedAt: previous.connectedAt || new Date(now()).toISOString(),
    ...(file === tokensFile && {contextGrantId: previous.contextGrantId || (previous.accessToken ? previous.connectedAt || 'legacy' : crypto.randomUUID())}),
    ...(previous.ref && {ref: previous.ref}),
  });

  async function exchange(pending, code, scope) {
    if (pending.scope !== scope || pending.origin !== bizOrigin() ||
        !code || typeof code !== 'string' || code.length > 2000) throw Error('invalid_callback');
    return grant(await metadata(), {grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri,
      client_id: pending.clientId, code_verifier: pending.verifier});
  }

  async function finish(pending, code) {
    const body = await exchange(pending, code, AGENT_SCOPE);
    mutateAgent(() => {
      retireContext(readJson(tokensFile));
      save(body, pending.clientId);
    });
  }

  function profileGrant(body, clientId, previousRefreshToken = null) {
    const seconds = Number(body.expires_in);
    if (!Number.isFinite(seconds) || seconds <= 0) throw Error('invalid_profile_token');
    const grant = {accessToken: body.access_token, expiresAt: now() + seconds * 1000};
    // What only the panel session and an explicit connect keep (saveProfile); invisible to everything that just reads the token.
    Object.defineProperties(grant, {refreshToken: {value: body.refresh_token || previousRefreshToken}, clientId: {value: clientId},
      lifetime: {value: seconds * 1000}});
    return grant;
  }

  /**
   * The public native client of this environment (D113): registered once at Biz with the loopback
   * redirect, kept in `native-client.json` and reused. Concurrent first calls register once (`client`
   * serializes per environment), and a failed read or save is `state_unavailable`, never a second client.
   */
  function nativeClientId() {
    let saved;
    try { saved = readJson(path.join(dir, 'native-client.json')); } catch (error) { return Promise.reject(error); }   // never register on a failed read
    if (saved?.origin === bizOrigin() && saved.redirectUri === LOOPBACK_CALLBACK && saved.clientId) return Promise.resolve(saved.clientId);
    return metadata().then(meta => client(meta, LOOPBACK_CALLBACK, PROFILE_SCOPE, 'native-client.json'));
  }

  /** Exchange the code a native app got at its loopback redirect, with that app's PKCE verifier. */
  async function finishNative({code, verifier, redirectUri}) {
    if (!loopbackRedirect(redirectUri) || typeof code !== 'string' || !code || code.length > 2000 ||
        typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw Error('invalid_callback');
    const clientId = await nativeClientId();
    const body = await grant(await metadata(), {grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier});
    return profileGrant(body, clientId);
  }

  async function finishProfile(pending, code) {
    return profileGrant(await exchange(pending, code, PROFILE_SCOPE), pending.clientId);
  }

  /**
   * The panel session grant the Fyso desktop app left when it created this environment
   * (`.data/ext/biz/panel-grant.json`): the person authorized it in the same browser tab as the
   * agent's connection, so opening the panel in the app needs no second trip to the browser.
   * Only the app's window holds the file's `claimSecret` (random, >= 32 chars) and presents it: without the right one
   * nothing happens and the file stays. One use: with it, the file is removed before anything else. Null when there is
   * none, the secret is missing or wrong, it is not for this Biz, or it is older than a day; an access token about to
   * expire is renewed first.
   */
  async function claimPanelGrant(presented) {
    const file = path.join(dir, 'panel-grant.json');
    const saved = readJson(file);
    if (!saved || typeof saved.claimSecret !== 'string' || saved.claimSecret.length < 32 || typeof presented !== 'string') return null;
    const digest = (value) => crypto.createHash('sha256').update(value).digest();
    if (!crypto.timingSafeEqual(digest(saved.claimSecret), digest(presented))) return null;
    fs.rmSync(file, {force: true});
    const left = typeof saved.connectedAt === 'string' ? Date.parse(saved.connectedAt) : NaN;
    if (saved.origin !== bizOrigin() || typeof saved.clientId !== 'string' || !saved.clientId ||
        typeof saved.accessToken !== 'string' || !Number.isFinite(left) || now() - left > PANEL_GRANT_TTL) return null;
    const refreshToken = typeof saved.refreshToken === 'string' && saved.refreshToken ? saved.refreshToken : null;
    if (!(saved.expiresAt - now() > 60000)) return refreshToken ? refreshProfile({clientId: saved.clientId, refreshToken}) : null;
    const grant = {accessToken: saved.accessToken, expiresAt: saved.expiresAt};
    Object.defineProperties(grant, {refreshToken: {value: refreshToken}, clientId: {value: saved.clientId},
      lifetime: {value: saved.expiresAt - now()}});
    return grant;
  }

  /** Spend a panel session's rotating refresh token once; the caller stores the new one before using it. */
  async function refreshProfile({clientId, refreshToken}) {
    const body = await grant(await metadata(), {grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId});
    return profileGrant(body, clientId, refreshToken);
  }

  /** RFC 7009, best effort: ends the grant in Biz where it offers a revocation endpoint. */
  async function revokeProfile({clientId, refreshToken}) {
    try {
      const meta = await metadata();
      if (!meta.revocation_endpoint || new URL(meta.revocation_endpoint).origin !== bizOrigin()) return false;
      const response = await transport(meta.revocation_endpoint, {method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId}).toString()});
      return response.ok;
    } catch { return false; }
  }

  /**
   * Keep a profile grant (`framework_access`) so headless runs (the sync workflow, the
   * distribution's token command) can renew it. Only the person's explicit connect does this.
   */
  function saveProfile(grant) {
    if (!grant?.accessToken || !grant.refreshToken) throw Error('not_renewable');
    writePrivate(profileFile, {origin: bizOrigin(), clientId: grant.clientId, accessToken: grant.accessToken,
      refreshToken: grant.refreshToken, expiresAt: grant.expiresAt, connectedAt: new Date(now()).toISOString(),
      ...(typeof grant.ref === 'string' && grant.ref && {ref: grant.ref})});
  }

  /**
   * Biz keeps only the current and the previous refresh token of a grant, so a grant has one owner. Once a panel
   * session hands its grant to the explicit connect (`ref`, the session's index), the saved grant is the owner and the
   * session renews through it; null when the saved grant is not that session's.
   */
  const profileRef = () => readJson(profileFile)?.ref ?? null;
  async function sharedProfile(ref) {
    if (!ref || profileRef() !== ref) return null;
    const accessToken = await profileAccessToken();
    const saved = readJson(profileFile);
    return saved?.ref === ref && saved.accessToken === accessToken ? {accessToken, expiresAt: saved.expiresAt} : null;
  }

  // One refresh at a time: Biz rotates refresh tokens.
  async function locked(fn) {
    const lock = path.join(dir, 'refresh.lock');
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    for (let i = 0; ; i++) {
      try { fs.mkdirSync(lock); break; } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try { if (now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; } } catch { continue; }
        if (i > 100) throw Error('refresh_busy');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    try { return await fn(); } finally { fs.rmdirSync(lock); }
  }

  /**
   * A valid access token of the agent grant, or of the profile grant, refreshed when it expires within a minute.
   * `force` renews it even when it has not expired: Biz refused it (HTTP 401) before its time. `stale` is the token
   * Biz refused; when the saved grant already holds another one (a renewal that finished meanwhile, under the same
   * lock) that one is the answer, so a rotating refresh token is spent once. Rejected by Biz (`access_denied`) means
   * the person has to authorize again.
   */
  const accessToken = () => renewed(tokensFile);
  const profileAccessToken = () => renewed(profileFile);
  const refreshAccessToken = stale => renewed(tokensFile, {force: true, stale});
  const refreshProfileAccessToken = stale => renewed(profileFile, {force: true, stale});
  async function renewed(file, {force = false, stale = null} = {}) {
    const current = () => {
      const saved = readJson(file);
      return saved?.origin === bizOrigin() && saved.accessToken ? saved : null;
    };
    const usable = saved => saved.expiresAt - now() > 60000 && (!force || (stale !== null && saved.accessToken !== stale));
    let saved = current();
    if (!saved) throw Error('not_connected');
    if (usable(saved)) return saved.accessToken;
    return locked(async () => {
      saved = current();
      if (!saved) throw Error('not_connected');
      if (usable(saved)) return saved.accessToken;
      if (!saved.refreshToken) throw Error('not_connected');
      const stillCurrent = candidate => candidate?.accessToken === saved.accessToken &&
        contextKey(candidate) === contextKey(saved) && Boolean(candidate.contextRevoked) === Boolean(saved.contextRevoked);
      let body;
      try { body = await grant(await metadata(), {grant_type: 'refresh_token', refresh_token: saved.refreshToken, client_id: saved.clientId}); }
      catch (error) {
        if (file === tokensFile && error.message === 'access_denied') mutateAgent(() => {
          const candidate = current();
          if (stillCurrent(candidate)) retireContext(candidate);
        });
        throw error;
      }
      if (file === tokensFile) mutateAgent(() => {
        const candidate = current();
        if (!stillCurrent(candidate)) throw Error('not_connected');
        if (candidate.contextRevoked) retireContext(candidate);
        const previous = candidate.contextRevoked ? {...candidate, contextGrantId:crypto.randomUUID()} : candidate;
        save(body, previous.clientId, previous);
      });
      else save(body, saved.clientId, saved, file);
      return body.access_token;
    });
  }

  function status() {
    const saved = readJson(tokensFile);
    return saved?.origin === bizOrigin() && saved.accessToken
      ? {connected: true, connectedAt: saved.connectedAt, renewable: !!saved.refreshToken} : {connected: false};
  }
  function logout() {
    mutateAgent(() => {
      retireContext(readJson(tokensFile));
      fs.rmSync(tokensFile, {force: true});
    });
  }
  const profileStatus = () => {
    const saved = readJson(profileFile);
    return {connected: saved?.origin === bizOrigin() && Boolean(saved.accessToken && saved.refreshToken)};
  };
  // A profile grant is on disk for this Biz, whether or not it can still be renewed (profileStatus needs a refresh token too).
  const profileSaved = () => {
    const saved = readJson(profileFile);
    return saved?.origin === bizOrigin() && Boolean(saved.accessToken);
  };
  // When the stored profile grant was connected (a safe field: the grant's tokens never leave this file).
  const profileSavedAt = () => { const at = readJson(profileFile)?.connectedAt; return typeof at === 'string' && at ? at : null; };
  const profileLogout = () => fs.rmSync(profileFile, {force: true});

  return {begin: redirectUri => begin(redirectUri), finish, accessToken, refreshAccessToken, refreshProfileAccessToken, status, logout, metadata,
    startKey, keepStart, keptStart, dropStart,
    beginProfile: redirectUri => begin(redirectUri, PROFILE_SCOPE),
    beginLoopbackProfile: redirectUri => {
      if (!loopbackRedirect(redirectUri)) throw Error('invalid_redirect');
      return begin(redirectUri, PROFILE_SCOPE, LOOPBACK_CALLBACK);
    },
    finishProfile, nativeClientId, finishNative, claimPanelGrant, refreshProfile, revokeProfile,
    saveProfile, profileAccessToken, profileStatus, profileSaved, profileSavedAt, profileLogout, profileRef, sharedProfile};
}

module.exports = {origin, addresses, store, dataDir, loopbackRedirect};
