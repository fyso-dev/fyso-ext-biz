// This person's bots, through the project's own OpenMausBot and never the person's desktop app. What it is told and what it
// answers stay out of the logs.
const {execFile} = require('node:child_process');
const {signature} = require('./mcp-proxy.cjs');

const ANSWER_TIMEOUT = 5 * 60 * 1000, LIST_FOR = 30 * 1000, LONGEST = 8000;
/** A bot or a conversation: each is one argument of the command line, so it never starts like an option. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** `{bot, task}` when both are ids. */
const conversation = ref => ID.test(ref?.bot ?? '') && ID.test(ref?.task ?? '') ? {bot: ref.bot, task: ref.task} : null;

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

/** What OpenMausBot calls a conversation nobody wrote in yet. */
const UNTITLED = 'New thread';
/** A bot's conversations with something in them, newest first. */
const conversationsOf = bot => (Array.isArray(bot.tasks) ? bot.tasks : []).filter(task => ID.test(task?.taskId ?? '') && !(task.title === UNTITLED && !task.usage?.turns && !task.busy))
  .map(task => ({id: task.taskId, title: task.title === UNTITLED ? '' : String(task.title ?? '').replace(/\p{C}+/gu, ' ').trim().slice(0, 120), at: Number(task.createdAt) || 0, active: task.active === true}))
  .sort((a, b) => b.at - a.at);

function bots({env = process.env, exec = execOmb, now = Date.now} = {}) {
  let known = null, at = 0, reading = null;
  /** The project's bots, as OpenMausBot orders them. */
  function list({fresh = false} = {}) {
    if (known && !fresh && now() - at < LIST_FOR) return Promise.resolve(known);
    return reading ??= exec(['bots'], {env}).then(answer => {
      if (!Array.isArray(answer?.bots)) throw Error('bot_unavailable');
      at = now();
      return known = answer.bots.filter(b => typeof b?.id === 'string').map(b => ({id: b.id, name: signature(b.name, b.id), conversations: conversationsOf(b)}));
    }).finally(() => { reading = null; });
  }
  /** The bot the person chose. With only one there is nothing to choose; with several, not choosing is an error. */
  async function pick(id) {
    const all = await list();
    if (!all.length) throw Error('bot_unavailable');
    const found = id === undefined ? all.length === 1 && all[0] : all.find(b => b.id === id);
    if (!found) throw Error('elegir_bot');
    return {id: found.id, name: found.name};
  }
  // A title is one argument of the command line, so it never starts like an option.
  const titled = (kind, title) => `${kind}: ${title.replace(/\s+/g, ' ')}`.slice(0, 80);
  return {
    list, pick,
    /** The last list read, without waiting. */
    get known() { return known ?? []; },
    /** Whether a conversation is still there. */
    async has({bot, task}) { return (await list({fresh: true})).some(b => b.id === bot && b.conversations.some(c => c.id === task)); },
    /** One job, in the conversation `task` or a new one: its final answer and where it was given. */
    async ask({bot, task, kind, title, prompt, sendId}) {
      const result = await exec(['run', '--bot', bot, '-', ...(task ? ['--task', task] : ['--title', titled(kind, title)]), '--send-id', sendId, '--wait', 'job', '--on-input', 'stop', '--timeout', '4m'],
        {env, input: prompt, timeout: ANSWER_TIMEOUT});
      const text = result?.reply?.text ?? result?.reply ?? result?.text;
      if (typeof text !== 'string' || !text.trim()) throw Error('bot_unavailable');
      return {text: text.trim().slice(0, LONGEST), task: ID.test(result.threadId ?? '') ? result.threadId : null};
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

module.exports = {bots, execOmb, conversation};
