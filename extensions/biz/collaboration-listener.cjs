// The one connection this environment keeps to Biz to learn that something changed. It says when to read, never what.
const {setTimeout: delay} = require('node:timers/promises');

const FIRST = 2000, LONGEST = 60 * 1000;
/** A connection that lasted this long was a good one: the waits start again. */
const STABLE = 30 * 1000;
/** How often to look for a connection, or for a Biz updated to have collaboration. */
const NO_GRANT = 5000, OLDER_BIZ = 10 * 60 * 1000;
/** A read however quiet the stream is: a lost signal is late, never missed. */
const SAFETY = 5 * 60 * 1000;

const pause = (ms, signal) => delay(ms, undefined, {signal, ref: false}).catch(() => {});
/** 2 s to 60 s, doubling, with half of it random so environments do not come back all at once. */
const backoff = (attempt, random = Math.random) => Math.min(LONGEST, FIRST * 2 ** attempt) * (0.5 + random() / 2);

/**
 * `follow({signal, changed})` stays on the stream; `refresh()` reads Biz; `failed(code)` hears why there is nothing to read.
 * Runs until `stop()`.
 */
function listener({follow, refresh, failed, sleep = pause, random = Math.random, safety = SAFETY, now = Date.now}) {
  const controller = new AbortController(), {signal} = controller;
  let idle = true;
  async function run() {
    const timer = setInterval(() => { if (!idle) refresh(); }, safety);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), {once: true});
    let attempt = 0;
    while (!signal.aborted) {
      const since = now();
      let wait;
      try {
        await follow({signal, changed: () => { idle = false; refresh(); }});
      } catch (error) {
        idle = ['not_connected', 'unsupported'].includes(error.message);
        if (idle) { failed(error.message); attempt = 0; wait = error.message === 'unsupported' ? OLDER_BIZ : NO_GRANT; }
        // No stream does not mean no Biz: read at the pace of the retries meanwhile.
        else await refresh();
      }
      if (signal.aborted) return;
      if (now() - since >= STABLE) attempt = 0;
      await sleep(wait ?? backoff(attempt++, random), signal);
    }
  }
  return {run, stop: () => controller.abort()};
}

module.exports = {listener, backoff, SAFETY, STABLE, NO_GRANT, OLDER_BIZ};
