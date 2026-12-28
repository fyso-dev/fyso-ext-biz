// This person's bots, through the project's own OpenMausBot and never the person's desktop app. What it is told and what it
// answers stay out of the logs.
const {execFile} = require('node:child_process');
const {signature} = require('./mcp-proxy.cjs');

const ANSWER_TIMEOUT = 5 * 60 * 1000, LIST_FOR = 30 * 1000, LONGEST = 8000;

function execOmb(args, {env, input = '', timeout = 30000}) {
  const port = env.FYSO_OMB_PORT || '';
  if (!/^\d{4,5}$/.test(port) || +port > 65535) return Promise.reject(Error('bot_unavailable'));
  const [command, argv] = require('./omb.cjs').omb([...args, '--port', port, '--json']);
  return new Promise((resolve, reject) => {
    const child = execFile(command, argv, {timeout, maxBuffer: 4 << 20, windowsHide: true, cwd: env.FYSO_ROOT || process.cwd()}, (error, stdout) => {
      // On native Windows the CLI may abort after writing its answer (omb.cjs): the answer is what counts.
      try { resolve(JSON.parse(stdout)); } catch { reject(Error('bot_unavailable')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function bots({env = process.env, exec = execOmb, now = Date.now} = {}) {
  let known = null, at = 0, reading = null;
  /** The project's bots, as OpenMausBot orders them. */
  function list({fresh = false} = {}) {
    if (known && !fresh && now() - at < LIST_FOR) return Promise.resolve(known);
    return reading ??= exec(['bots'], {env}).then(answer => {
      if (!Array.isArray(answer?.bots)) throw Error('bot_unavailable');
      at = now();
      return known = answer.bots.filter(b => typeof b?.id === 'string').map(b => ({id: b.id, name: signature(b.name, b.id)}));
    }).finally(() => { reading = null; });
  }
  /** The bot the person chose. With only one there is nothing to choose; with several, not choosing is an error. */
  async function pick(id) {
    const all = await list();
    if (!all.length) throw Error('bot_unavailable');
    const found = id === undefined ? all.length === 1 && all[0] : all.find(b => b.id === id);
    if (!found) throw Error('elegir_bot');
    return found;
  }
  // A title is one argument of the command line, so it never starts like an option.
  const titled = (kind, title) => `${kind}: ${title.replace(/\s+/g, ' ')}`.slice(0, 80);
  return {
    list, pick,
    /** The last list read, without waiting. */
    get known() { return known ?? []; },
    /** One job in a conversation of its own; its final answer. */
    async ask({bot, kind, title, prompt, sendId}) {
      const result = await exec(['run', '--bot', bot, '-', '--title', titled(kind, title), '--send-id', sendId, '--wait', 'job', '--on-input', 'stop', '--timeout', '4m'],
        {env, input: prompt, timeout: ANSWER_TIMEOUT});
      const text = result?.reply?.text ?? result?.reply ?? result?.text;
      if (typeof text !== 'string' || !text.trim()) throw Error('bot_unavailable');
      return text.trim().slice(0, LONGEST);
    },
    /** Open a conversation and do not wait; its id. */
    async open({bot, kind, title, prompt, sendId}) {
      const result = await exec(['run', '--bot', bot, '-', '--title', titled(kind, title), '--send-id', sendId, '--wait', 'none'], {env, input: prompt});
      return typeof result?.threadId === 'string' ? result.threadId : null;
    },
    /** One more message in a conversation there is. OpenMausBot drops a send id it already has there. */
    async tell({bot, task}, {prompt, sendId}) {
      const receipt = await exec(['run', '--bot', bot, '-', '--task', task, '--send-id', sendId, '--wait', 'none'], {env, input: prompt});
      if (!receipt || receipt.error) throw Error('bot_unavailable');
    },
  };
}

module.exports = {bots, execOmb};
