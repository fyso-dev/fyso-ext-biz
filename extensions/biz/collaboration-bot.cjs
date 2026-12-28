// This person's bot, through the project's own OpenMausBot and never the person's desktop app. What it is told and what it
// answers stay out of the logs.
const {execFile} = require('node:child_process');
const {signature} = require('./mcp-proxy.cjs');

const ANSWER_TIMEOUT = 5 * 60 * 1000, LIST_FOR = 5 * 60 * 1000, LONGEST = 8000;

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
  let known = null, at = 0;
  /** The bot named after its person, else the project's first; null when the project has none. */
  async function mine({fresh = false} = {}) {
    if (known && !fresh && now() - at < LIST_FOR) return known.bot;
    const listed = (await exec(['bots'], {env}))?.bots;
    if (!Array.isArray(listed)) throw Error('bot_unavailable');
    const found = listed.find(b => /^Bot de /.test(b?.name)) ?? listed[0];
    known = {bot: found ? {id: found.id, name: signature(found.name, found.id)} : null}; at = now();
    return known.bot;
  }
  async function own() {
    const bot = await mine();
    if (!bot) throw Error('bot_unavailable');
    return bot.id;
  }
  // A title is one argument of the command line, so it never starts like an option.
  const titled = (kind, title) => `${kind}: ${title.replace(/\s+/g, ' ')}`.slice(0, 80);
  return {
    mine,
    /** One job in a conversation of its own; its final answer. */
    async ask({kind, title, prompt, sendId}) {
      const result = await exec(['run', '--bot', await own(), '-', '--title', titled(kind, title), '--send-id', sendId, '--wait', 'job', '--on-input', 'stop', '--timeout', '4m'],
        {env, input: prompt, timeout: ANSWER_TIMEOUT});
      const text = result?.reply?.text ?? result?.reply ?? result?.text;
      if (typeof text !== 'string' || !text.trim()) throw Error('bot_unavailable');
      return text.trim().slice(0, LONGEST);
    },
    /** Open a conversation and do not wait; its id. */
    async open({kind, title, prompt, sendId}) {
      const result = await exec(['run', '--bot', await own(), '-', '--title', titled(kind, title), '--send-id', sendId, '--wait', 'none'], {env, input: prompt});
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
