// Native sign-in (D113): a desktop helper signs in to this environment with Fyso Biz and then
// carries an opaque, environment-bound bearer token instead of a browser cookie.
//
// The helper never holds a Fyso Biz token. It runs the authorization-code flow (PKCE, loopback
// redirect) with this environment's own public client and hands the code to POST /native/token;
// the extension exchanges it, checks the person (same checks as the panel sign-in) and keeps the
// Biz access and refresh tokens server-side, in the same encrypted store the panel sessions use
// (profile-store.cjs), under `.data/ext/biz/native/`. The helper receives random opaque tokens;
// only their hashes are stored. A token exists only in the store that issued it, so one from
// another environment is simply unknown here.
//
// Routes (private API; the gateway reaches the first three through native-sign-in.caddy and
// /native/check through bearer.caddy):
//   GET  /native/discovery   what the helper needs to start the sign-in
//   POST /native/token       code exchange, or {"grant_type":"refresh_token"}
//   POST /native/logout      Authorization: Bearer <opaque>; revokes it
//   GET  /native/check       forward_auth for bearer requests: identity headers or 401
const path = require('node:path');
const {createHash, randomBytes} = require('node:crypto');
const {dataDir, origin, loopbackRedirect, store: authStore} = require('./auth.cjs');
const {profileStore} = require('./profile-store.cjs');
const {readText, listNames} = require('./read-state.cjs');
const {projectAccess} = require('./project-access.cjs');

const ACCESS_TTL = 60 * 60 * 1000;                 // opaque access token
const SESSION_MAX = 30 * 24 * 60 * 60 * 1000;      // opaque refresh token, renewed on every refresh
const BODY_LIMIT = 4096;
const RENEW_AHEAD = 60 * 1000;
const TOKEN_PATH = '/extensions/biz/native/token';
const LOGOUT_PATH = '/extensions/biz/native/logout';
const SCOPE = 'framework_access';
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');

const fail = (status, error) => Object.assign(Error(error), {status, expose: error});

// A fixed window: at most `max` calls per `ms` (the route is public, so one bucket for everybody).
function limiter(max, ms, now) {
  let start = 0, count = 0;
  return () => {
    if (now() - start >= ms) { start = now(); count = 0; }
    return ++count <= max;
  };
}

/** The bearer token of a request, or null when it carries none of this form. */
function bearerOf(req) {
  const given = req?.headers?.authorization;
  return typeof given === 'string' ? BEARER.exec(given)?.[1] ?? null : null;
}

/** Header values are bytes: the person's name travels as UTF-8, without control characters. */
const headerText = value => Buffer.from(String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim(), 'utf8').toString('latin1');

function nativeSessions({env = process.env, auth, access, now = Date.now, transport = fetch} = {}) {
  const enabled = Boolean(env.FYSO_BIZ_ACCESS_ORGANIZATION && env.FYSO_BIZ_URL);
  const dir = enabled && env.FYSO_DATA ? path.join(dataDir(env), 'native') : null;
  auth ||= authStore({env, transport, now});
  access ||= projectAccess({env, transport, now});
  const sessions = profileStore({dir, now});
  const cache = new Map();      // index -> session (the file is the truth; this saves a decrypt per request)
  const renewing = new Map();   // index -> Promise: one Biz refresh at a time, Biz rotates refresh tokens
  const refreshing = new Set(); // refresh digests being spent: a second request with the same one is refused
  const ended = new Set();      // indexes of sessions dropped here, or with a rotation pending (their bearer is refused for good): an in-flight renewal must not bring them back
  const undone = new Map();     // index -> session whose file logout could not make unopenable: the next logout retries it
  const tokenLimit = limiter(30, 60_000, now), logoutLimit = limiter(60, 60_000, now);

  const pending = new Map();    // new session index -> remote index of the rotation record that holds its pair, until the helper is known to have it

  /** The helper has the pair once it uses it (the new access token opens, or the new refresh token is spent): the record can go.
   *  Not best effort: while the record is on disk the old refresh token still recovers the pair (`complete`, also after a restart), so
   *  the first use is confirmed only once its removal is durable. A failure is a retryable 500 and `pending` stays: the next use retries. */
  function settle(index) {
    const remote = pending.get(index);
    if (remote === undefined) return;
    try { sessions.removeRotation(remote); } catch { throw fail(500, 'server_error'); }
    pending.delete(index);
  }
  function unpend(remote) {
    for (const [index, owner] of pending) if (owner === remote) pending.delete(index);
  }

  // A rotation record on disk means its old session must never open again, whatever state the old file is in. Where the new
  // session is there, the old file can go now. The record stays until the helper uses the new pair (or the old session would have
  // ended): it holds the pair of a response the helper may never have received.
  // Until this has completed nothing may be confirmed, spent or accepted: a failed listing is not "no rotations pending" (the first use
  // of a new bearer would be confirmed without removing its record, and the old refresh token would keep returning the pair). A failure
  // is a retryable 500 on every request that depends on it, and the next request retries it. Idempotent (it only adds to `pending`, `ended`).
  let recovered = false;
  function recover() {
    if (recovered) return;
    try {
      for (const rotation of sessions.rotations()) {
        if (!rotation.old) continue;
        pending.set(rotation.next, rotation.remote);
        ended.add(rotation.old);
        if (sessions.exists(rotation.next)) try { sessions.discard(rotation.old); } catch { /* the next refresh with the old token retries it */ }
      }
    } catch { throw fail(500, 'server_error'); }
    recovered = true;
  }
  try { recover(); } catch { /* the first request retries it */ }

  /** End the session here. `strict` (logout) throws when its file cannot be made unopenable; otherwise removal is best effort. */
  function drop(session, strict = false) {
    ended.add(session.index);
    cache.delete(session.index);
    access.invalidate?.(session.accessToken);
    sessions[strict ? 'discard' : 'remove'](session.index);
  }

  /** Ended sessions leave their files behind only when nobody presents them again: clear them now and then. */
  function sweep() {
    // Best effort, but a failed read is not an expired or malformed session: only content that was read can end one. Anything else is skipped until the next sweep.
    let names = [];
    try { names = dir ? listNames(dir) : []; } catch { return; }
    for (const name of names) {
      const match = /^([0-9a-f]{64})\.json$/.exec(name);
      if (!match) continue;
      let text;
      try { text = readText(path.join(dir, name)); } catch { continue; }
      if (text === null) continue;   // gone meanwhile
      try {
        if (JSON.parse(text).endsAt > now()) continue;
      } catch { /* malformed: nobody can open it */ }
      ended.add(match[1]);
      cache.delete(match[1]);
      sessions.remove(match[1]);
    }
    // Rotations past their end (or malformed) can no longer be completed: drop them.
    try {
      for (const rotation of sessions.rotations()) if (rotation.endsAt <= now()) try { sessions.removeRotation(rotation.remote); unpend(rotation.remote); } catch { /* the next sweep retries */ }
    } catch { /* a listing that fails drops nothing: the next sweep retries */ }
  }

  /** The session of an opaque access token, or null: unknown, ended or past its access lifetime. Throws a retryable 500 while the startup recovery has not completed, when a file cannot be read, or when the first use of a new pair cannot be made durable (`settle`). */
  function lookup(token) {
    if (!enabled || typeof token !== 'string' || !OPAQUE.test(token)) return null;
    recover();
    const index = sessions.cookieIndex(token);
    if (ended.has(index)) return null;
    const session = cache.get(index) ?? sessions.fromCookie(token);
    if (!session) return null;
    if (session.endsAt <= now()) { drop(session); return null; }
    if (!(session.bearerExpiresAt > now())) return null;
    settle(index);   // the helper holds the new pair: its rotation record is no longer needed, and must be gone before this use is confirmed
    cache.set(index, session);
    return session;
  }

  /** A fresh opaque pair, as the response body the helper receives. */
  const mint = () => ({access_token: randomBytes(32).toString('base64url'), refresh_token: randomBytes(32).toString('base64url'), token_type: 'Bearer', expires_in: ACCESS_TTL / 1000});

  /** The person and Biz grant of a session, to carry over to the one that replaces it. */
  const carry = live => ({user: live.user, subject: live.subject, organization: live.organization,
    ...(live.name && {name: live.name}), ...(live.email && {email: live.email}), clientId: live.clientId, accessToken: live.accessToken, refreshToken: live.refreshToken,
    accessExpiresAt: live.accessExpiresAt, accessLifetime: live.accessLifetime});

  /** Issue a new opaque pair (or the given response body's) for the person and keep the session durable before returning it: `{session, body}`, or it throws with nothing left behind. */
  function issue(fields, body = mint()) {
    const {access_token: accessToken, refresh_token: refreshToken} = body;
    const session = sessions.create(accessToken, {...fields, endsAt: now() + SESSION_MAX, bearerExpiresAt: now() + ACCESS_TTL, lastSeenAt: now()});
    sessions.attachRemote(session, sha256(refreshToken));
    try { sessions.write(session); } catch (error) { sessions.remove(session.index); throw error; }   // a partial file is unopenable anyway
    cache.set(session.index, session);
    return {session, body};
  }

  /** The session with a Biz access token valid for at least a minute; null when Biz ended the grant. */
  function fresh(session) {
    if (session.accessExpiresAt - now() > RENEW_AHEAD) return Promise.resolve(session);
    let pending = renewing.get(session.index);
    if (!pending) {
      pending = renew(session).finally(() => renewing.delete(session.index));
      renewing.set(session.index, pending);
    }
    return pending;
  }
  async function renew(session) {
    if (!session.refreshToken) { drop(session); return null; }
    let grant;
    try { grant = await auth.refreshProfile({clientId: session.clientId, refreshToken: session.refreshToken}); } catch (error) {
      // A refusal is final: the person no longer has this grant. Anything else may pass.
      if (error.message === 'access_denied') { drop(session); return null; }
      throw error;
    }
    if (ended.has(session.index)) {
      // Signed out while Biz was rotating the grant: end the new one too and write nothing, or the session would come back.
      auth.revokeProfile?.({clientId: session.clientId, refreshToken: grant.refreshToken || session.refreshToken}).catch(() => {});
      access.invalidate?.(grant.accessToken);
      return null;
    }
    const previous = session.accessToken;
    const rotated = {accessToken: grant.accessToken, accessExpiresAt: grant.expiresAt, accessLifetime: grant.lifetime,
      refreshToken: grant.refreshToken || session.refreshToken};
    try { sessions.write({...session, ...rotated}); } catch (error) {   // durable before the new token is used: Biz rotated the old one
      // Memory keeps serving the previous tokens, not ones a restart would lose: end the rotated grant instead.
      auth.revokeProfile?.({clientId: session.clientId, refreshToken: rotated.refreshToken}).catch(() => {});
      access.invalidate?.(grant.accessToken);
      throw error;
    }
    Object.assign(session, rotated);
    access.invalidate?.(previous);
    return session;
  }

  /** The live session a request's bearer opens, with a usable Biz token, or null. May throw when Biz cannot be reached, or when the first use of a new pair cannot be made durable (a retryable error: callers answer 5xx). */
  async function current(req) {
    const token = bearerOf(req);
    const session = token && lookup(token);
    return session ? fresh(session) : null;
  }

  async function exchange(body) {
    if (!tokenLimit()) throw fail(429, 'rate_limited');
    recover();
    if (body.grant_type === 'refresh_token') return refresh(body.refresh_token);
    if (body.grant_type !== undefined && body.grant_type !== 'authorization_code') throw fail(400, 'unsupported_grant_type');
    const {code, code_verifier: verifier, redirect_uri: redirectUri} = body;
    if (typeof code !== 'string' || !code || code.length > 2000 || typeof verifier !== 'string' || !VERIFIER.test(verifier) ||
        typeof redirectUri !== 'string' || !loopbackRedirect(redirectUri)) throw fail(400, 'invalid_request');
    let grant;
    try { grant = await auth.finishNative({code, verifier, redirectUri}); } catch (error) {
      if (error.message === 'invalid_callback') throw fail(400, 'invalid_request');
      // The environment's own state could not be read (the OAuth client), or a registration whose outcome is unknown blocks a new one: retryable, and not a refused code.
      if (error.message === 'state_unavailable' || error.message === 'registration_pending') throw fail(503, 'sign_in_unavailable');
      throw error.message === 'access_denied' ? fail(400, 'invalid_grant') : fail(502, 'server_error');
    }
    let identity;
    try { identity = await access.identity(grant.accessToken); } catch (error) {
      // Not this organization (or not framework_access): the grant is no use here, end it at Biz.
      auth.revokeProfile?.({clientId: grant.clientId, refreshToken: grant.refreshToken}).catch(() => {});
      throw error.message === 'invalid_biz_profile' || error.status === 401 || error.status === 403 ? fail(403, 'access_denied') : fail(502, 'server_error');
    }
    sweep();
    let issued;
    try {
      issued = issue({user: identity.subject, subject: identity.subject, organization: identity.organization,
      ...(identity.name && {name: identity.name}), ...(identity.email && {email: identity.email}),
      clientId: grant.clientId, accessToken: grant.accessToken, refreshToken: grant.refreshToken || '',
      accessExpiresAt: grant.expiresAt, accessLifetime: grant.lifetime});
    } catch {
      // Never confirm a sign-in a restart would lose: end the Biz grant, since the helper never receives tokens for it.
      auth.revokeProfile?.({clientId: grant.clientId, refreshToken: grant.refreshToken}).catch(() => {});
      access.invalidate?.(grant.accessToken);
      throw fail(500, 'server_error');
    }
    return issued.body;
  }

  /** Finish a rotation whose record is pending, with the old refresh token that opened it: the new session there, the old gone, and the same pair returned. Idempotent; any failure is a 500 that leaves the record.
   *  The record is not removed here: the helper may lose this response too. It goes once the new pair is used (`settle`) or the old session's lifetime ends (`sweep`). */
  function complete(digest, rotation) {
    const {pair} = rotation, remote = sessions.remoteIndex(digest);
    try {
      if (!sessions.fromCookie(pair.access_token)) {
        // The new session never made it: the old one is still there (it goes only after the new one), so recreate it with the same pair.
        const old = sessions.fromRemote(digest);
        if (!old) { sessions.removeRotation(remote); unpend(remote); throw fail(400, 'invalid_grant'); }   // nothing left to recreate it from
        issue(carry(old), pair);
      }
      sessions.discard(rotation.old);
    } catch (error) { throw error.expose ? error : fail(500, 'server_error'); }
    pending.set(rotation.next, remote);
    ended.add(rotation.old);
    cache.delete(rotation.old);
    return pair;
  }

  /** Spend an opaque refresh token: a new pair, the old one gone. The Biz grant must still be alive. */
  async function refresh(token) {
    if (typeof token !== 'string' || !OPAQUE.test(token)) throw fail(400, 'invalid_request');
    const digest = sha256(token);
    // One spend at a time: a concurrent request with the same token is a replay. A failed attempt releases it for a retry.
    if (refreshing.has(digest)) throw fail(400, 'invalid_grant');
    refreshing.add(digest);
    try {
      const rotation = enabled ? sessions.readRotation(digest) : null;
      if (rotation && rotation.endsAt > now()) return complete(digest, rotation);
      const session = enabled ? sessions.fromRemote(digest) : null;
      if (!session || ended.has(session.index) || session.endsAt <= now()) { if (session) drop(session); throw fail(400, 'invalid_grant'); }
      settle(session.index);   // spending the new refresh token shows the helper holds that pair: its rotation record must go first (a failure is a 500 before anything is spent)
      let live;
      try { live = await fresh(cache.get(session.index) ?? session); } catch { throw fail(502, 'server_error'); }
      if (!live || ended.has(live.index)) throw fail(400, 'invalid_grant');
      // The opaque refresh token is single-use: the first spend replaces the session, a replay finds nothing.
      // Three steps, with a write-ahead record (profile-store.cjs) of the pair and of both sessions: 1. the record durable (a failure
      // here changes nothing: the old session stays usable), 2. the new session durable, 3. the old one unopenable.
      // From the record on, the old bearer is refused and any failure answers 500 leaving the record: the retry with the same refresh
      // token finishes the rotation and returns the same pair (see `complete`). The new session is never deleted on an error path.
      // The record outlives the response (the helper may never receive it): it is removed once the helper uses the new pair (`settle`),
      // or when the old session would have ended (`endsAt` is the old one's, `sweep` drops it). Until then a retry with the old
      // refresh token returns the same pair; it never reactivates the old session nor mints a second pair.
      const body = mint(), remote = sessions.remoteIndex(digest), next = sessions.cookieIndex(body.access_token);
      try {
        sessions.writeRotation(digest, {endsAt: live.endsAt, old: live.index, next, pair: body});
        pending.set(next, remote);   // from here the record is on disk: the first use of the new pair settles it, whatever happens below
      } catch {
        try { sessions.removeRotation(remote); } catch { /* a record that survives is finished by the retry */ }
        throw fail(500, 'server_error');
      }
      // The Biz access token moves to the new session: it is not invalidated here.
      ended.add(live.index);
      cache.delete(live.index);
      try {
        issue(carry(live), body);
        sessions.discard(live.index);
      } catch { throw fail(500, 'server_error'); }
      return body;
    } finally { refreshing.delete(digest); }
  }

  async function logout(req) {
    if (!logoutLimit()) throw fail(429, 'rate_limited');
    recover();
    const token = bearerOf(req);
    // A session whose earlier logout failed is already ended in memory: the same bearer retries making it durable.
    const session = undone.get(token && sessions.cookieIndex(token)) ?? (token && lookup(token));
    if (!session) throw fail(401, 'invalid_token');
    const renewal = renewing.get(session.index);
    // Never confirm a sign-out a restart could undo: if the file survives, answer 500 and leave the Biz grant for the retry.
    try { drop(session, true); } catch {
      undone.set(session.index, session);
      // A retry after a restart finds the session only through its file: if that is gone (deleted, but neither the folder fsync nor a tombstone made it durable) it finds nothing, so the Biz grant ends now.
      let gone = false;
      try { gone = !sessions.exists(session.index); } catch { /* cannot tell: the file may be there, so the retry decides */ }
      if (gone && session.refreshToken) auth.revokeProfile?.({clientId: session.clientId, refreshToken: session.refreshToken}).catch(() => {});
      throw fail(500, 'server_error');
    }
    undone.delete(session.index);
    // Best effort: the person's Biz grant ends with the sign-in it served. A renewal in flight rotates that grant: let it settle
    // so the live one is revoked (renew revokes what it obtained once it sees the session ended; a failed renewal left ours).
    if (renewal) {
      try { return void await renewal; } catch { /* the grant was not rotated: revoke it below */ }
    }
    if (session.refreshToken) auth.revokeProfile?.({clientId: session.clientId, refreshToken: session.refreshToken}).catch(() => {});
  }

  async function discovery() {
    const bizOrigin = origin(env.FYSO_BIZ_URL);
    let clientId;
    try { clientId = await auth.nativeClientId(); } catch { throw fail(503, 'sign_in_unavailable'); }
    return {version: 1, issuer: bizOrigin, authorization_endpoint: `${bizOrigin}/oauth/authorize`, client_id: clientId, scope: SCOPE,
      organization: env.FYSO_BIZ_ACCESS_ORGANIZATION, token_path: TOKEN_PATH, logout_path: LOGOUT_PATH};
  }

  async function readJson(req) {
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw fail(415, 'invalid_request');
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > BODY_LIMIT) throw fail(413, 'invalid_request');
    }
    let body;
    try { body = JSON.parse(raw); } catch { throw fail(400, 'invalid_request'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'invalid_request');
    return body;
  }

  async function handle(req, res) {
    const pathname = new URL(req.url, 'http://local').pathname;
    if (!pathname.startsWith('/native/')) return false;
    const send = (status, body, headers = {}) => {
      res.writeHead(status, {'Cache-Control': 'no-store', ...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...headers});
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    try {
      if (!enabled) return send(404), true;
      if (pathname === '/native/check') {
        // forward_auth sends the request's own Authorization; no token, no session: 401.
        const session = lookup(bearerOf(req));
        if (!session) return send(401), true;
        return send(204, undefined, {'Remote-User': headerText(session.subject), 'Remote-Name': headerText(session.name || session.subject),
          'Remote-Email': headerText(session.subject), 'Remote-Groups': headerText(session.organization || '')}), true;
      }
      if (pathname === '/native/discovery' && req.method === 'GET') return send(200, await discovery()), true;
      if (pathname === '/native/token' && req.method === 'POST') return send(200, await exchange(await readJson(req))), true;
      if (pathname === '/native/logout' && req.method === 'POST') return await logout(req), send(204), true;
      send(404);
    } catch (error) {
      // Only the codes above reach the helper; nothing from Biz, and never a token.
      send(error.expose ? error.status : 500, {error: error.expose ?? 'server_error'});
    }
    return true;
  }

  return {handle, current, lookup, bearerOf, enabled};
}

module.exports = {nativeSessions, bearerOf, TOKEN_PATH, LOGOUT_PATH};
