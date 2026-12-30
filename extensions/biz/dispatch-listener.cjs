const {setTimeout: delay} = require('node:timers/promises');
const {origin} = require('./auth.cjs');
const biz = require('./biz.cjs');
const {config, dispatch} = require('./dispatch.cjs');

const SIGNAL_PATH = '/mcp/events/work-available';
const RECHECK_CONFIG_MS = 2000;
const OPEN_TIMEOUT_MS = 15000;
const IDLE_TIMEOUT_MS = 90000;
const SESSION_MS = 300000;
const MAX_FRAME = 16384;
const wait = (ms, signal) => delay(ms, undefined, {signal}).catch(error => {
  if (!signal.aborted) throw error;
});

async function follow(url, token, {transport, signal, enabled, connected, reconcile}) {
  const connection = new AbortController();
  const active = AbortSignal.any([signal, connection.signal, AbortSignal.timeout(SESSION_MS)]);
  const check = setInterval(() => { if (!enabled()) connection.abort(); }, RECHECK_CONFIG_MS);
  let deadline = setTimeout(() => connection.abort(), OPEN_TIMEOUT_MS);
  let reader;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  active.addEventListener('abort', cancel, {once:true});
  const armIdleTimeout = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => connection.abort(), IDLE_TIMEOUT_MS);
  };

  try {
    const response = await transport(url, {headers:{Authorization:`Bearer ${token}`, Accept:'text/event-stream'}, redirect:'error', signal:active});
    reader = response.body?.getReader();
    if (response.status !== 200 || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '') || !reader) {
      throw Error('signal_unavailable');
    }
    if (active.aborted) return;
    armIdleTimeout();
    await connected();

    const decoder = new TextDecoder();
    let buffer = '';
    let eventType = '';
    while (!active.aborted) {
      const {done, value} = await reader.read();
      if (done || active.aborted) return;
      armIdleTimeout();
      buffer += decoder.decode(value, {stream:true});
      let wake = false;
      for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
        if (newline > MAX_FRAME) throw Error('signal_unavailable');
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('event:')) eventType = line.slice(6).trimStart();
        if (line === '') {
          wake ||= eventType === 'work_available';
          eventType = '';
        }
      }
      if (buffer.length > MAX_FRAME) throw Error('signal_unavailable');
      if (wake && !active.aborted && enabled()) await reconcile();
    }
  } finally {
    clearTimeout(deadline);
    clearInterval(check);
    active.removeEventListener('abort', cancel);
    connection.abort();
    await reader?.cancel().catch(() => {});
  }
}

async function listen({env = process.env, signal, transport = fetch, sleep = wait,
  credential = () => biz.token(env), reconcile = () => dispatch({env}),
  report = reason => console.warn(`Biz work listener: ${reason}`)} = {}) {
  const enabled = () => {
    try { return Boolean(config(env.FYSO_ROOT)); } catch { return false; }
  };
  let readinessTimer, reconciliation;
  let readinessDelay = 1000;
  const clearReadiness = () => clearTimeout(readinessTimer);
  const reconcileNow = async () => {
    try {
      const result = await reconcile();
      if (result?.waitingForAccess && !signal.aborted && enabled()) {
        // The assignment already exists. Retry readiness without relying on another SSE event.
        readinessTimer = setTimeout(() => { void runDispatch(); }, readinessDelay);
        readinessDelay = Math.min(readinessDelay * 2, 60000);
      } else readinessDelay = 1000;
    } catch { if (!signal.aborted) report('reconciliation failed'); }
  };
  const runDispatch = async () => {
    clearReadiness();
    if (reconciliation) return reconciliation;
    if (!signal.aborted && enabled()) {
      reconciliation = reconcileNow();
      try { await reconciliation; } finally { reconciliation = undefined; }
    }
  };
  signal.addEventListener('abort', clearReadiness, {once:true});
  let started = false;
  let unavailable = false;
  let retry = 1000;
  while (!signal.aborted) {
    if (!enabled()) {
      started = false;
      retry = 1000;
      await sleep(RECHECK_CONFIG_MS, signal);
      continue;
    }
    if (!started) {
      started = true;
      await runDispatch();
    }
    try {
      const current = await credential();
      if (current.oauth && enabled() && !signal.aborted) {
        await follow(`${origin(env.FYSO_BIZ_URL)}${SIGNAL_PATH}`, current.token, {
          transport, signal, enabled, reconcile:runDispatch,
          connected:async () => {
            retry = 1000;
            unavailable = false;
            await runDispatch();
          },
        });
      }
    } catch {
      if (!unavailable && !signal.aborted) report('stream unavailable');
      unavailable = true;
    }
    if (!signal.aborted) await sleep(retry, signal);
    retry = Math.min(retry * 2, 60000);
  }
  clearReadiness();
  signal.removeEventListener('abort', clearReadiness);
}

if (require.main === module) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  listen({signal:controller.signal}).catch(() => { process.exitCode = 1; });
}

module.exports = {listen};
