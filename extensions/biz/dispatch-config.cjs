const fs = require('node:fs'), path = require('node:path'), {execFileSync} = require('node:child_process'), {randomBytes} = require('node:crypto');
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
 * The panel and the Dagu workflow save from different processes, so an in-process queue is not enough: a lockfile next to the
 * config serialises the check, write and commit. Node exposes no flock/fcntl without a native addon (and this repo has no runtime
 * dependencies), so the kernel cannot release it when its owner dies; liveness is the recorded pid instead. The content is
 * `<pid>:<token>`, a token unique to each acquisition, and the file is never observable empty: the owner writes it to a unique
 * temporary file in the same directory and `link(2)`s it to the lockfile, which fails with EEXIST if the lock is held and is
 * atomic otherwise (the temporary file is removed either way). A plain `open(O_EXCL)` then `write` left a live lock empty for a
 * moment, and a waiter judging an old empty one stale could delete it. The lock is released only when the owner finishes or
 * dies, never by age: a waiter takes it over only when the recorded pid is no longer alive (a slow save keeps its lock however
 * long it takes), or when it names this very process but not a token it holds now (a leftover of this process can never be
 * live). An empty or unparseable file can only be a leftover of an older version (or of an editor): it is taken over once it is
 * over a minute old. The owner removes the lockfile only if it still holds its own content, so it never deletes a lock someone
 * else took after reclaiming its own.
 * Reclaiming is serialised by a short `.reclaim` guard (O_EXCL): under it the lockfile is re-read and unlinked only if it still
 * equals what was judged stale, which is unambiguous because every lock this code creates has unique content. A lock is never
 * renamed aside nor put back: that restored a lock another process had since replaced, leaving a live pid's lock nobody would
 * release. The lockfile is a different path than the config, so it never dirties or enters its commit.
 */
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const ownerOf = lockfile => { try { return fs.readFileSync(lockfile, 'utf8'); } catch { return null; } };
const held = new Set(), GUARD_AGE = 10000;
function stale(lockfile, seen) {
  const pid = /^([1-9]\d*)(?::|$)/.exec(seen)?.[1];
  if (pid) return +pid === process.pid ? !held.has(seen) : !alive(+pid);
  try { return Date.now() - fs.statSync(lockfile).mtimeMs > 60000; } catch { return false; }
}
function reclaim(lockfile) {
  const seen = ownerOf(lockfile);
  if (seen === null || !stale(lockfile, seen)) return;
  const guard = `${lockfile}.reclaim`;
  let fd;
  try { fd = fs.openSync(guard, 'wx', 0o600); }
  catch (error) {
    // Someone else is reclaiming; only a guard left by a holder that died mid-reclaim is removed (the next round retries).
    if (error.code === 'EEXIST') try { if (Date.now() - fs.statSync(guard).mtimeMs > GUARD_AGE) fs.unlinkSync(guard); } catch {}
    return;
  }
  try { if (ownerOf(lockfile) === seen) fs.unlinkSync(lockfile); } catch {}
  finally { fs.closeSync(fd); try { fs.unlinkSync(guard); } catch {} }
}
async function lock(absolute, wait) {
  const lockfile = path.join(path.dirname(absolute), `.${path.basename(absolute)}.lock`), deadline = Date.now() + wait;
  for (;;) {
    const token = randomBytes(8).toString('hex'), owner = `${process.pid}:${token}`, temporary = `${lockfile}.${process.pid}.${token}.tmp`;
    fs.writeFileSync(temporary, owner, {flag:'wx', mode:0o600});
    try { fs.linkSync(temporary, lockfile); held.add(owner); return {lockfile, owner}; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { try { fs.unlinkSync(temporary); } catch {} }
    reclaim(lockfile);
    if (Date.now() >= deadline) throw Error('config_busy');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
function unlock({lockfile, owner}) {
  held.delete(owner);
  // Only a lockfile still holding this acquisition's content is ours to remove.
  if (ownerOf(lockfile) === owner) try { fs.unlinkSync(lockfile); } catch {}
}
/** `request`: `{target, departments: {<id>: <bot>}}`, or read from the Dagu parameters. `scope`: the viewer's (see `limit`). */
async function configure(env = process.env, {scope = null, request, lockWait = 10000} = {}) {
  const root = env.FYSO_ROOT, port = env.FYSO_OMB_PORT;
  const asked = request ?? {target:env.FYSO_BIZ_TARGET || '', departments:departmentsOf(env.FYSO_BIZ_DEPARTMENTS)};
  const target = asked.target || '';
  if (!root || !/^\d+$/.test(port || '') || +port < 1 || +port > 65535 || typeof target !== 'string' || (target && !ID.test(target)) ||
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
  const mine = await lock(absolute, lockWait);
  try {
    // It may also have committed while the bots were checked, before the lock was ours: do not overwrite it.
    if (textOf(absolute) !== before) throw Error('config_changed');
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
module.exports = {configure, limit, lock, unlock};
