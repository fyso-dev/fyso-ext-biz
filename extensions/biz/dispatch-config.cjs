const fs = require('node:fs'), path = require('node:path'), {createHash} = require('node:crypto'), {execFileSync} = require('node:child_process'), {DatabaseSync} = require('node:sqlite');
const ID = /^[A-Za-z0-9_-]{1,200}$/;
/**
 * `project/biz-dispatch.json` maps each Biz department to the project bot that receives its requests, plus a default
 * bot for every other department. The panel writes bots only (a room set earlier stays as the default while it is left selected). A file written before departments existed
 * (`{enabled, kind, target}`) is read as that single target being the default (dispatch.cjs).
 */
// `FYSO_BIZ_DEPARTMENTS` is `<department id>:<bot id>` pairs joined by commas: ids are `[A-Za-z0-9_-]`, so the value
// needs no quoting through Dagu's parameter handling. An empty bot leaves the department on the default.
function departmentsOf(raw) {
  const pairs = String(raw || '').split(',').filter(Boolean).map(pair => pair.split(':'));
  const entries = pairs.filter(([, bot]) => bot !== '');
  for (const pair of pairs) if (pair.length !== 2 || !ID.test(pair[0]) || (pair[1] !== '' && !ID.test(pair[1]))) throw Error('invalid_input');
  return Object.fromEntries(entries);
}
function textOf(absolute) {
  try { return fs.readFileSync(absolute, 'utf8'); } catch { return null; }
}
/** What a form was loaded from: the digest of the file's text (`''` when there is none). `status` reports it and `configure` compares it. */
const revisionOf = text => typeof text === 'string' ? createHash('sha256').update(text).digest('hex') : '';
function existing(text) {
  try { return JSON.parse(text); } catch { return null; }
}
const refuse = () => Error('department_not_allowed');
const targetOf = value => typeof value === 'string' ? value : typeof value?.target === 'string' ? value.target : '';
/**
 * What a viewer's request may change (viewer.cjs scope; `null` is unrestricted: administrators and local callers). Departments the
 * person cannot write keep the rule the previous file gave them, and a request that tries to change one is refused; the
 * default bot (every other department) is the project's, so only an unrestricted caller changes it.
 */
function limit(request, previous, scope) {
  if (!scope) return request;
  const before = previous?.departments && typeof previous.departments === 'object' && !Array.isArray(previous.departments) ? previous.departments : {};
  const defaultBefore = targetOf(previous?.default ?? (previous?.kind !== undefined || previous?.target !== undefined ? {target:previous.target} : null));
  if (request.target !== defaultBefore) throw refuse();
  const departments = {}, kept = {};
  for (const id of new Set([...Object.keys(request.departments), ...Object.keys(before)])) {
    if (scope.departments.get(id)?.write === true) { if (request.departments[id] !== undefined) departments[id] = request.departments[id]; }
    else {
      // One the request does not mention (the panel only lists the departments the person sees) stays as it was.
      if (request.departments[id] !== undefined && request.departments[id] !== targetOf(before[id])) throw refuse();
      if (before[id] !== undefined) kept[id] = before[id];
    }
  }
  return {target:request.target, departments, kept};
}
/**
 * The panel and the Dagu workflow save from different processes, so an in-process queue is not enough: an inter-process lock
 * serialises the check, write and commit. It is SQLite's own file locking (fcntl byte-range locks) on a small lock database
 * inside the repository's git directory (`git rev-parse --git-path biz-dispatch.lock.db`, shared by every process on the same
 * root, never in the work tree): the holder runs `BEGIN EXCLUSIVE` and keeps the transaction open, and a waiter retries every 25 ms (busy
 * timeout 0) until `wait` passes (`config_busy`). The kernel drops the lock when the holder closes the connection or dies, however
 * it dies, so there is no pid, token, age or reclaim logic: a slow or paused holder keeps the lock and a dead one releases it.
 * Connections in one process exclude each other too. The lock database never has anything written to it (no journal) and is never
 * removed (deleting a lock file others may have open would split the lock); being inside `.git` it never dirties the work tree
 * or enters the config's commit.
 */
const BUSY = new Set([5, 6]); // SQLITE_BUSY, SQLITE_LOCKED
const lockPathOf = root => path.resolve(root, execFileSync('git', ['rev-parse', '--git-path', 'biz-dispatch.lock.db'], {cwd:root, encoding:'utf8', stdio:['ignore','pipe','pipe']}).trim());
/** `lockfile`: the lock database path (see `lockPathOf`); `wait`: milliseconds to wait for it. */
async function lock(lockfile, wait) {
  const deadline = Date.now() + wait;
  const db = new DatabaseSync(lockfile, {timeout:0});
  try {
    for (;;) {
      try { db.exec('BEGIN EXCLUSIVE'); return {lockfile, db}; }
      catch (error) { if (!BUSY.has(error.errcode & 0xff)) throw error; }
      if (Date.now() >= deadline) throw Error('config_busy');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } catch (error) { db.close(); throw error; }
}
function unlock({db}) {
  if (!db.isOpen) return;
  try { db.exec('ROLLBACK'); } catch {}
  db.close();
}
/**
 * `request`: `{target, departments: {<id>: <bot>}, revision?}`, or read from the Dagu parameters. `scope`: the viewer's (see `limit`).
 * `revision` is the file's revision (`status`) the form was loaded from: when given and the file is no longer that, the save is
 * `config_changed` instead of silently reverting what was saved since. Without it (the workflow) only a change during this call is caught.
 */
async function configure(env = process.env, {scope = null, request, lockWait = 10000} = {}) {
  const root = env.FYSO_ROOT, port = env.FYSO_OMB_PORT;
  const asked = request ?? {target:env.FYSO_BIZ_TARGET || '', departments:departmentsOf(env.FYSO_BIZ_DEPARTMENTS)};
  const target = asked.target || '';
  if (!root || !/^\d+$/.test(port || '') || +port < 1 || +port > 65535 || typeof target !== 'string' || (target && !ID.test(target)) ||
      (asked.revision !== undefined && typeof asked.revision !== 'string') ||
      !asked.departments || Object.entries(asked.departments).some(([id, bot]) => !ID.test(id) || typeof bot !== 'string' || !ID.test(bot))) throw Error('invalid_input');
  const file = 'project/biz-dispatch.json', absolute = path.join(root, file);
  // A room set before the panel offered bots only stays as it is while the person leaves it selected.
  const before = textOf(absolute), previous = existing(before);
  const limited = limit({target, departments:asked.departments}, previous, scope);
  const departments = {...limited.departments}, kept = limited.kept ?? {};
  // The file is `{enabled, default: {kind, target}, departments}`, or the older `{enabled, kind, target}` (or a bot as a string).
  const was = previous?.default !== undefined ? previous.default : {kind:previous?.kind, target:previous?.target};
  const keepRoom = previous?.enabled === true && was?.kind === 'room' && was.target === target;
  // Only what this request sets is checked; a rule kept from the previous file, and the default a viewer cannot change, are not.
  const bots = [...new Set([...(target && !keepRoom && !scope ? [target] : []), ...Object.values(departments)])];
  if (bots.length) {
    const response = await fetch(`http://127.0.0.1:${port}/api/bots`, {signal:AbortSignal.timeout(10000)});
    const known = response.ok ? (await response.json()).bots : [];
    if (!response.ok || bots.some(bot => !known.some(item => item.id === bot))) throw Error('invalid_bot');
  }
  // Held from the last check to the commit: another writer (the workflow runs in its own process) cannot commit in between and be overwritten.
  const mine = await lock(lockPathOf(root), lockWait);
  try {
    // It may also have committed while the bots were checked, before the lock was ours, or since the form was loaded: do not overwrite it.
    const current = textOf(absolute);
    if (current !== before || (asked.revision !== undefined && revisionOf(current) !== asked.revision)) throw Error('config_changed');
    const git = args => execFileSync('git', args, {cwd:root, encoding:'utf8', stdio:['ignore','pipe','pipe']});
    if (git(['status','--porcelain','--',file]).trim()) throw Error('uncommitted_changes');
    if (fs.existsSync(absolute) && !fs.lstatSync(absolute).isFile()) throw Error('invalid_config_file');
    const fallback = keepRoom ? {kind:'room', target} : target, all = {...departments, ...kept}, mapped = Object.keys(all).length > 0;
    const value = fallback || mapped ? {enabled:true, ...(fallback && {default:fallback}), ...(mapped && {departments:all})} : {enabled:false};
    const contents = JSON.stringify(value, null, 2) + '\n';
    if (fs.existsSync(absolute) && fs.readFileSync(absolute,'utf8') === contents) return {ok:true};
    fs.writeFileSync(absolute, contents, {flag:'w', mode:0o600});
    git(['add','--',file]);
    git(['commit','--only','-m','biz: configure request dispatch','--',file]);
    return {ok:true};
  } finally { unlock(mine); }
}
if (require.main === module) configure().then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports = {configure, limit, lock, unlock, lockPathOf, revisionOf};
