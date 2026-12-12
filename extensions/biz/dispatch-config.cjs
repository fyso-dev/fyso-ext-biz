const fs = require('node:fs'), path = require('node:path'), {execFileSync} = require('node:child_process');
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
function existing(absolute) {
  try { return JSON.parse(fs.readFileSync(absolute, 'utf8')); } catch { return null; }
}
async function configure(env = process.env) {
  const root = env.FYSO_ROOT, port = env.FYSO_OMB_PORT, target = env.FYSO_BIZ_TARGET || '';
  if (!root || !/^\d+$/.test(port || '') || +port < 1 || +port > 65535 || (target && !ID.test(target))) throw Error('invalid_input');
  const departments = departmentsOf(env.FYSO_BIZ_DEPARTMENTS);
  const file = 'project/biz-dispatch.json', absolute = path.join(root, file);
  // A room set before the panel offered bots only stays as it is while the person leaves it selected.
  const previous = existing(absolute), keepRoom = previous?.enabled === true && previous.kind === 'room' && previous.target === target;
  const bots = [...new Set([...(target && !keepRoom ? [target] : []), ...Object.values(departments)])];
  if (bots.length) {
    const response = await fetch(`http://127.0.0.1:${port}/api/bots`, {signal:AbortSignal.timeout(10000)});
    const known = response.ok ? (await response.json()).bots : [];
    if (!response.ok || bots.some(bot => !known.some(item => item.id === bot))) throw Error('invalid_bot');
  }
  const git = args => execFileSync('git', args, {cwd:root, encoding:'utf8', stdio:['ignore','pipe','pipe']});
  if (git(['status','--porcelain','--',file]).trim()) throw Error('uncommitted_changes');
  if (fs.existsSync(absolute) && !fs.lstatSync(absolute).isFile()) throw Error('invalid_config_file');
  const fallback = keepRoom ? {kind:'room', target} : target, mapped = Object.keys(departments).length > 0;
  const value = fallback || mapped ? {enabled:true, ...(fallback && {default:fallback}), ...(mapped && {departments})} : {enabled:false};
  const contents = JSON.stringify(value, null, 2) + '\n';
  if (fs.existsSync(absolute) && fs.readFileSync(absolute,'utf8') === contents) return {ok:true};
  fs.writeFileSync(absolute, contents, {flag:'w', mode:0o600});
  git(['add','--',file]);
  git(['commit','--only','-m','biz: configure request dispatch','--',file]);
  return {ok:true};
}
if (require.main === module) configure().then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports = {configure};
