// The HTTP side of the collaboration with Fyso Biz (`/collab/*`): consultations, rooms and hand-overs. Identity and
// organization always come from this environment's OAuth grant. Failures are short codes, never a body or a token.
const {origin, store} = require('./auth.cjs');
const biz = require('./biz.cjs');

/** What Biz answers when it understood the request and says no. Trying the same again changes nothing, except `RETRYABLE`. */
const REFUSALS = new Set(['invalid_input', 'not_found', 'sin_bot', 'no_sos_responsable', 'posta_pendiente', 'hilo_cerrado', 'hilo_lleno',
  'persona_desconocida', 'pedido_no_disponible', 'demasiado_rapido']);
const CONNECTION = new Set(['reauthorize_required', 'forbidden']);
const OPEN_TIMEOUT = 15000, IDLE_TIMEOUT = 90000, REQUEST_TIMEOUT = 20000, MAX_LINE = 16384, GRANT_CHECK = 5000;

/** Why a connection could not be used: `not_connected`, or `unavailable` for anything that may pass by itself. */
const grantFailure = error => Error(error.message === 'not_connected' ? 'not_connected' : 'unavailable');

function client({env = process.env, transport = fetch, credential = () => biz.token(env, {transport}),
  connection = () => store({env}).startKey(), idle = IDLE_TIMEOUT, check = GRANT_CHECK} = {}) {
  /** Which connection this environment has: another value after a logout or another person's sign-in. */
  const connected = () => { try { return connection(); } catch { return undefined; } };
  /** `whose`: the connection this was decided for; another person's sign-in since then must not carry it. */
  async function open(route, init, signal, whose) {
    let grant;
    try { grant = await credential(); } catch (error) { throw grantFailure(error); }
    // A personal token is not the person's consent to talk to others as them.
    if (!grant.oauth) throw Error('not_connected');
    if (whose !== undefined && connected() !== whose) throw Error('unavailable');
    try {
      // `manual`: an older Biz may send an unknown path to its login page, and the token must not follow.
      return await transport(`${origin(env.FYSO_BIZ_URL || 'https://fyso.biz')}/collab/${route}`, {...init, redirect: 'manual', signal,
        headers: {Authorization: `Bearer ${grant.token}`, ...init.headers}});
    } catch { throw Error('unavailable'); }
  }
  async function refused(response, reading) {
    const code = await response.json().then(body => body?.error, () => undefined);
    if (CONNECTION.has(code)) return Error(code);
    if (response.status === 401) return Error('reauthorize_required');
    if (response.status === 403) return Error('forbidden');
    // Reading has nothing to not find: this Biz has no collaboration yet.
    if (reading && (response.status === 404 || (response.status >= 300 && response.status < 400))) return Error('unsupported');
    return Error(REFUSALS.has(code) ? code : 'unavailable');
  }
  async function request(route, payload, whose) {
    const response = await open(route, payload === undefined ? {method: 'GET'} : {method: 'POST', body: JSON.stringify(payload), headers: {'Content-Type': 'application/json'}},
      AbortSignal.timeout(REQUEST_TIMEOUT), whose);
    if (!response.ok) throw await refused(response, payload === undefined);
    try { return await response.json(); } catch { throw Error('unavailable'); }
  }

  /** Stay on Biz's stream until it ends, calling `changed` on every `cambio`. It carries no content: whoever listens reads. */
  async function follow({signal, changed}) {
    const quiet = new AbortController(), whose = connected();
    let moved = false;
    // The stream outlives a logout by itself; the environment must not.
    const watch = setInterval(() => { const now = connected(); if (now !== undefined && now !== whose) { moved = true; quiet.abort(); } }, check);
    const active = AbortSignal.any([signal, quiet.signal]);
    let timer = setTimeout(() => quiet.abort(), OPEN_TIMEOUT), reader;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => quiet.abort(), idle); };
    try {
      const response = await open('eventos', {method: 'GET', headers: {Accept: 'text/event-stream'}}, active);
      if (!response.ok) throw await refused(response, true);
      if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '') || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw Error('unavailable');
      }
      reader = response.body.getReader();
      alive();
      const decoder = new TextDecoder();
      let buffer = '', event = '';
      for (;;) {
        const {done, value} = await reader.read();
        if (done) return;
        alive();
        buffer += decoder.decode(value, {stream: true});
        const lines = buffer.split('\n');
        buffer = lines.pop();
        if (buffer.length > MAX_LINE) throw Error('unavailable');
        for (const raw of lines) {
          const line = raw.replace(/\r$/, '');
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line === '') { if (event === 'cambio') changed(); event = ''; }
        }
      }
    } catch (error) {
      if (signal.aborted || moved) return;
      throw ['not_connected', 'unsupported', 'reauthorize_required', 'forbidden'].includes(error.message) ? error : Error('unavailable');
    } finally {
      clearTimeout(timer); clearInterval(watch);
      quiet.abort();
      await reader?.cancel().catch(() => {});
    }
  }
  return {read: route => request(route), write: request, follow, connected};
}

module.exports = {client, REFUSALS};
