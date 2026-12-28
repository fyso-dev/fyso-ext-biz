// What the collaboration keeps in this environment only, under `.data/ext/biz/colaboracion` (0600): drafts a bot prepared,
// the conversation each thread is joined to, the one where each bot answers in it, which bot the person chose for what, and what this person's bots are answering.
//
// One writer per file: a bot's MCP process creates a draft, each in a file of its own, and only the gateway writes the rest
// (and deletes drafts).
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {writePrivate} = require('./atomic-write.cjs');
const {readText, listNames} = require('./read-state.cjs');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_DRAFTS = 50, MAX_ORIGINS = 500, MAX_ANSWERS = 100, MAX_PREPARED = 50, MAX_CHOSEN = 500, MAX_MENTIONS = 500;

const folder = env => {
  if (!env.FYSO_DATA) throw Error('project environment required');
  return path.join(env.FYSO_DATA, 'ext', 'biz', 'colaboracion');
};
function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}
const draftsOf = env => path.join(folder(env), 'borradores');
const draftNames = env => listNames(draftsOf(env)).filter(name => name.endsWith('.json') && UUID.test(name.slice(0, -5)));

/** Keep one draft for the person to review. */
function saveDraft(env, draft) {
  if (draftNames(env).length >= MAX_DRAFTS) throw Error('too_many_drafts');
  const id = randomUUID();
  writePrivate(path.join(draftsOf(env), `${id}.json`), {id, ...draft, en: new Date().toISOString()});
  return id;
}
/** What the gateway last learned: whether this Biz has collaboration for this connection, and whose it is. */
function availability(env) {
  try {
    const known = readJson(path.join(folder(env), 'disponible.json'));
    return known?.disponible === true ? {disponible: true, yo: known.yo} : {disponible: false};
  } catch { return {disponible: false}; }
}

/** What a bot's own process may know of the gateway's files. */
function conversationOf(env, origin) {
  const rows = name => Object.entries(readJson(path.join(folder(env), name)) ?? {}), known = Boolean(origin?.bot && origin.task);
  return {
    /** The threads joined to this conversation. */
    joined: known ? rows('origenes.json').filter(([, o]) => o.bot === origin.bot && o.task === origin.task).map(([hilo]) => hilo) : [],
    /** The threads some bot is answering right now, for everybody in them to read. */
    answering: rows('respuestas.json').filter(([, a]) => a.estado === 'trabajando').map(([, a]) => a.hilo),
  };
}

/** A small map in one file, newest `max` entries. `null` deletes. */
function table(file, max) {
  let rows = readJson(file) ?? {};
  return {
    get: key => Object.hasOwn(rows, key) ? rows[key] : undefined,
    entries: () => Object.entries(rows),
    clear() { rows = {}; fs.rmSync(file, {force: true}); },
    full: () => Object.keys(rows).length >= max,
    set(key, value) {
      if (value === null) { if (!Object.hasOwn(rows, key)) return; delete rows[key]; } else rows[key] = {...value, en: new Date().toISOString()};
      const extra = Object.keys(rows).length - max;
      if (extra > 0) for (const [old] of Object.entries(rows).sort(([, a], [, b]) => a.en.localeCompare(b.en)).slice(0, extra)) delete rows[old];
      writePrivate(file, rows);
    },
  };
}

/** The gateway's side: the only writer of everything but new drafts. */
function store(env) {
  const at = name => path.join(folder(env), name);
  let own = readJson(at('entorno.json'));
  if (!UUID.test(own?.id ?? '')) writePrivate(at('entorno.json'), own = {id: randomUUID()});
  const origins = table(at('origenes.json'), MAX_ORIGINS), answers = table(at('respuestas.json'), MAX_ANSWERS), prepared = table(at('preparadas.json'), MAX_PREPARED), chosen = table(at('elegidos.json'), MAX_CHOSEN), mentions = table(at('menciones.json'), MAX_MENTIONS);
  return {
    /** Tells apart two environments of the same person, so one request is answered by one of them. */
    environment: own.id,
    /** By thread: the conversation it is joined to and the last message taken there, `{bot, task, seq}`. */
    origins,
    answers, prepared,
    /** By event: the bot the person chose to work on it, `{hilo, bot: {id, name}}`. */
    chosen,
    /** By `thread:bot`: where that bot answers when mentioned in it and what it already read, `{task, seq}`. */
    mentions,
    /** Everything here belongs to one person: another one connecting this environment starts empty. */
    belongsTo(yo) {
      if (own.persona === yo) return;
      if (own.persona) {
        for (const kept of [origins, answers, prepared, chosen, mentions]) kept.clear();
        fs.rmSync(draftsOf(env), {recursive: true, force: true});
      }
      writePrivate(at('entorno.json'), own = {id: own.id, persona: yo});
    },
    /** A thread this person has no more. */
    forget(hilo) {
      for (const kept of [origins, prepared]) kept.set(hilo, null);
      for (const [key] of mentions.entries()) if (key.startsWith(`${hilo}:`)) mentions.set(key, null);
      this.dropReplies(hilo);
    },
    /** The replies the bots drafted for a thread, up to the one named: a newer one has not been offered yet. */
    dropReplies(hilo, last) {
      for (const d of this.drafts().filter(d => d.tipo === 'respuesta' && d.hilo === hilo)) { this.dropDraft(d.id); if (d.id === last) break; }
    },
    draftNames: () => draftNames(env),
    drafts: () => draftNames(env).map(name => readJson(path.join(draftsOf(env), name))).filter(Boolean).sort((a, b) => a.en.localeCompare(b.en)),
    dropDraft(id) { if (UUID.test(id ?? '')) fs.rmSync(path.join(draftsOf(env), `${id}.json`), {force: true}); },
    setAvailable(yo) {
      const known = availability(env);
      if (known.disponible === Boolean(yo) && known.yo === (yo ?? undefined)) return;
      writePrivate(at('disponible.json'), yo ? {disponible: true, yo} : {disponible: false});
    },
  };
}

module.exports = {store, saveDraft, availability, conversationOf, folder, UUID, MAX_DRAFTS};
