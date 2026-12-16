// Biz-managed setup (ADR 0134): the organization's framework setup, published to Biz by an
// admin, reaches every member's project. One credential does it all: the person's
// `framework_access` profile grant, stored by the explicit connect (auth.cjs) and read by the
// framework's distribution commands through `profile-token.cjs`.
//
//   preview()  read what Biz offers, register this installation's age key, plan the
//              distribution (`dist:plan`) and add what the policy removes ("compatible mode").
//   apply()    snapshot, `dist:add`/`dist:update`, policy removals, managed teams.
//   sync()     the `ext-biz-sync` workflow: same etag does nothing; a change is reconciled
//              automatically; an unreadable or empty answer pauses and removes nothing.
//   freeze()   a person who lost access keeps read-only access and loses the delivered secrets.
//
// State lives in `.data/ext/biz/setup.json` (never in git). Commands run through an injected
// `run`, so tests need neither the framework nor a network.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const {execFile, execFileSync} = require('node:child_process');
const {promisify} = require('node:util');
const execFileAsync = promisify(execFile);
const auth = require('./auth.cjs');
const pendingTeams = require('./managed-teams-pending.cjs');
const {writePrivate} = require('./atomic-write.cjs');
const {allows} = require('./department-capabilities.cjs');

// Linux start ticks and boot ID distinguish a reused PID. Where procfs is
// unavailable, an existing PID is conservatively treated as the owner.
function processStart(pid) {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (ticks && boot) return `${boot}:${ticks}`;
  } catch { /* procfs may be unavailable */ }
}

function ownerIsAlive({pid, start}) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code !== 'ESRCH'; }
  const current = start && processStart(pid);
  return !current || start === current;
}

const STATE = 'setup.json';
const NOTICES = 20;
// A failed lookup of the connection owner is not repeated for this long (the sync runs every 15 minutes).
const CONNECTION_RETRY_MS = 60 * 60 * 1000;
const SECRETS_FILE = 'state/dist/secrets.sops.yaml';
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ID = /^[a-z][a-z0-9-]{1,30}$/;
// The extension itself is never removed: it is what keeps the setup in sync.
const KEEP_EXTENSIONS = new Set(['biz']);
const ERRORS = ['no_access', 'not_connected', 'reauthorize_required', 'frozen', 'access_required', 'admin_required', 'preview_changed',
  'dist_failed', 'key_unavailable', 'invalid_age_key', 'biz_access_unavailable', 'invalid_biz_access_decision', 'profile_required',
  'unexpected_response', 'busy', 'preview_stale', 'preview_required', 'framework_update_required', 'publish_failed'];
const GRANT_FAILURES = new Set(['not_connected', 'reauthorize_required', 'frozen', 'no_access', 'access_required']);
// Errors the publish flow answers with as they are; anything else becomes `publish_failed` with the command's stderr tail.
const PUBLISH_CODES = new Set([...ERRORS, 'stale_base', 'setup_not_installed', 'merge_conflict']);
const KEY_RETRY_MS = 1500;
const DETAIL = 300;

/** Run a command in the project and return its stdout; stderr goes to the caller's log. */
function defaultRun(command, args, {env = process.env, cwd = process.cwd(), timeout = 900000} = {}) {
  // stderr is captured (a failure carries it as `error.stderr`) and still passed on to the caller's log.
  try {
    const stdout = execFileSync(command, args, {cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: 16 * 1024 * 1024});
    return stdout;
  } catch (error) {
    if (error.stderr) process.stderr.write(String(error.stderr));
    throw error;
  }
}

/** Block the thread for a moment (the retry of a command that failed once; nothing else is waiting on it). */
const pauseFor = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The last part of a failed command's stderr, without anything that looks like a secret. */
function stderrTail(error, max = DETAIL) {
  const text = redactPaths(String(error?.stderr ?? '').replace(/\u001b\[[0-9;]*m/g, ''))
    .replace(/AGE-SECRET-KEY-[A-Z0-9]+/g, '[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b((?:token|password|passwd|secret|api[_-]?key|authorization|bearer)\w*\s*[=:]\s*)\S+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ').trim();
  return text.length > max ? `...${text.slice(-max)}` : text;
}

const TEMP_PATH = new RegExp(`(?<![\\w.:/~-])/(?:${['var/folders', 'private/var/folders', 'private/tmp', 'tmp'].join('|')})/[^\\s"'\`)\\]]*`, 'g');

/**
 * Absolute machine paths never reach the panel or the state: those inside a system temporary folder become `<tmp>`,
 * any other absolute path becomes `<path>`. Relative paths and URLs are left alone. (This file is delivered to other
 * projects, so it must not spell out a machine path itself: tests/machine-paths.test.cjs checks it.)
 */
function redactPaths(text) {
  return String(text ?? '')
    .replace(TEMP_PATH, '<tmp>')
    .replace(/(?<![\w.:\/~<-])~?\/(?:[\w.@+=,-]+\/)+[\w.@+=,-]*/g, '<path>');
}

/** What makes two notices "the same": kind plus the message without numbers, temp names or paths. */
const noticeKey = notice => `${notice.kind}\u0000${redactPaths(notice.text).replace(/\.tmp\w+/g, '.tmp').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()}`;

/** Consecutive identical notices become one (the latest text and time) with `count`; paths are redacted. Safe to apply twice. */
function collapseNotices(notices) {
  const out = [];
  for (const raw of Array.isArray(notices) ? notices : []) {
    if (!raw || typeof raw.kind !== 'string' || typeof raw.text !== 'string') continue;
    const notice = {...raw, text: redactPaths(raw.text)};
    const count = Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 1;
    const last = out.at(-1);
    if (last && noticeKey(last) === noticeKey(notice)) { last.at = notice.at; last.text = notice.text; last.count = (last.count || 1) + count; continue; }
    out.push(count > 1 ? {...notice, count} : (delete notice.count, notice));
  }
  return out;
}

/** The newer of two versions like `v3` / `v2.1` (the one that exists when only one does). */
function newerVersion(a, b) {
  const parts = value => String(value ?? '').replace(/^v/, '').split('.').map(Number);
  if (!a || !b) return a || b || null;
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? a : b;
  return a;
}

const stateFile = env => path.join(auth.dataDir(env), STATE);

function readState(env = process.env) {
  try {
    const data = JSON.parse(fs.readFileSync(stateFile(env), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch { return {}; }
}

function writeState(env, state) {
  writePrivate(stateFile(env), state);
}

/** Whether this project is frozen (the person lost access). Read by both policy checks. */
function isFrozen(env = process.env) {
  try { return readState(env).frozen === true; } catch { return false; }
}

const names = value => (Array.isArray(value) ? value : []).filter(item => typeof item === 'string');
const union = (...lists) => [...new Set(lists.flatMap(names))];
const digestOf = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** JSON with sorted keys, so the same data always has the same digest. */
const stable = value => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

const LIST_MAX = 2000, ITEM_MAX = 300;
const list = value => (Array.isArray(value) ? value : []).filter(item => typeof item === 'string').map(item => item.slice(0, ITEM_MAX)).slice(0, LIST_MAX);
const isLists = (value, keys) => value && typeof value === 'object' && keys.every(key => Array.isArray(value[key]));

/** The `dist:publish --dry-run --json` answer, checked and reduced to the preview fields; null when it is not that. */
function publishPreviewOf(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.version !== 'string' || typeof raw.changed !== 'boolean') return null;
  if (!isLists(raw.files, ['added', 'modified', 'removed']) || !isLists(raw.bots, ['added', 'modified', 'removed'])
    || !isLists(raw.extensions, ['added', 'removed']) || !isLists(raw.mcp_servers, ['added', 'removed']) || !Array.isArray(raw.secrets)) return null;
  if (!raw.recipients || !Number.isFinite(raw.recipients.count)) return null;
  const group = (value, keys) => Object.fromEntries(keys.map(key => [key, list(value[key])]));
  const bots = group(raw.bots, ['added', 'modified', 'removed']);
  const moved = (Array.isArray(raw.bots.moved) ? raw.bots.moved : []).slice(0, LIST_MAX)
    .filter(item => typeof item?.name === 'string' && typeof item?.team === 'string' && item.team.trim())
    .map(({name, team}) => ({name: name.slice(0, ITEM_MAX), team: team.slice(0, ITEM_MAX)}))
    .filter(({name}) => bots.removed.includes(name));
  if (moved.length) bots.moved = moved;
  const checks = {};
  for (const [name, state] of Object.entries(raw.checks && typeof raw.checks === 'object' ? raw.checks : {}).slice(0, 20)) {
    if (typeof state === 'string') checks[name.slice(0, 40)] = state.slice(0, 40);
  }
  return {transport: typeof raw.transport === 'string' ? raw.transport.slice(0, 20) : null, base: typeof raw.base === 'string' ? raw.base.slice(0, 40) : null,
    version: raw.version.slice(0, 40), changed: raw.changed,
    ...(raw.uncommitted_changes === true && {uncommitted_changes: true}),
    ...(typeof raw.inputs === 'string' && /^[a-f0-9]{64}$/.test(raw.inputs) ? {inputs: raw.inputs} : {}), files: group(raw.files, ['added', 'modified', 'removed']),
    files_count: Number.isFinite(raw.files_count) ? raw.files_count : 0, bots,
    extensions: group(raw.extensions, ['added', 'removed']), mcp_servers: group(raw.mcp_servers, ['added', 'removed']), secrets: list(raw.secrets),
    recipients: {count: raw.recipients.count, changed: raw.recipients.changed === true}, framework: typeof raw.framework === 'string' ? raw.framework.slice(0, 40) : null, checks};
}

/** The JSON object a command printed (tolerating log lines before it). */
function jsonOf(output) {
  const text = String(output);
  const at = text.search(/^\{/m);
  if (at < 0) throw Error('unexpected_response');
  try { return JSON.parse(text.slice(at)); } catch { throw Error('unexpected_response'); }
}

/** What is installed here, from files only. */
function inspect(root, {yaml} = {}) {
  const read = file => { try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return null; } };
  yaml ??= require('./team.cjs').yamlModule();
  const extensions = fs.readdirSync(root, {withFileTypes: true}).filter(e => e.isFile() && /^\.copier-answers\.ext-[a-z][a-z0-9-]{1,30}\.yml$/.test(e.name))
    .map(e => {
      const answers = yaml.parse(read(e.name) || '') || {};
      return {id: e.name.slice('.copier-answers.ext-'.length, -4), src: typeof answers._src_path === 'string' ? answers._src_path : null};
    });
  let mcpServers = [];
  try { mcpServers = Object.keys(JSON.parse(read('project/mcp.json') || '{}').mcpServers || {}); } catch { /* none */ }
  let declared = [];
  try {
    const team = yaml.parse((read('project/bots/team.yaml') || '').replaceAll('${FYSO_ROOT}', '__ROOT__')) || {};
    declared = Array.isArray(team.bots) ? team.bots.filter(b => typeof b?.name === 'string') : [];
  } catch { /* no team file */ }
  let managed = new Set();
  try {
    for (const record of Object.values(JSON.parse(read('project/bots/managed.json') || '{}').owners || {})) {
      for (const bot of Object.keys(record?.bots || {})) managed.add(bot.toLowerCase());
    }
  } catch { managed = new Set(); }
  let teams = {};
  try { teams = JSON.parse(read('project/biz-teams.json') || '{}').departments || {}; } catch { /* none */ }
  return {extensions, mcpServers, bots: declared.map(b => ({name: b.name, protected: b.chiefOfStaff === true || b.chief === true})), managed, teams};
}

/**
 * Compatible mode: only what contradicts the person's policy is removed; everything else local
 * stays. No policy from Biz, or an admin, removes nothing. `setup` is what the distribution
 * brought (by name); `catalog` tells catalog extensions and MCP servers from custom ones.
 */
function removalsOf({report, local, setup, catalog, assignedTeamIds}) {
  const none = {extensions: [], mcp_servers: [], bots: [], teams: []};
  if (!report?.policy || report.admin) return none;
  const caps = new Set(report.capabilities);
  const out = structuredClone(none);
  // Extensions and MCP servers: `any` keeps all; `catalog` keeps the setup's and the catalog's; none keeps the setup's.
  const scan = (kind, items, kept, inCatalog) => {
    if (caps.has(`framework:${kind}:any`)) return [];
    const catalogOnly = caps.has(`framework:${kind}:catalog`);
    return items.filter(item => !kept.has(item.id) && !(catalogOnly && inCatalog(item)))
      .map(item => ({id: item.id, reason: catalogOnly ? 'not_in_catalog' : 'not_allowed'}));
  };
  out.extensions = scan('extensions', local.extensions.filter(e => !KEEP_EXTENSIONS.has(e.id)),
    new Set(setup.extensions), item => catalog.extension(item));
  out.mcp_servers = scan('mcp_servers', local.mcpServers.map(id => ({id})), new Set(setup.mcp_servers), item => catalog.mcp(item.id));
  // Teams of departments the person no longer has: their bots go.
  const held = new Set((report.departments || []).flatMap(d => (d.teams || []).map(t => t.id)));
  const teamBots = new Set();
  const delivered = Object.entries(local.teams).filter(([, record]) => record?.managed && record.equipoId);
  // The team ids of the report must be the ones the delivery recorded; if none matches, they are not
  // comparable and no team is judged lost.
  const comparable = assignedTeamIds !== undefined || held.size === 0 || delivered.some(([, record]) => held.has(record.equipoId));
  for (const [department, record] of comparable ? delivered : []) {
    if (held.has(record.equipoId)) continue;
    const bots = names(record.bots);
    for (const bot of bots) teamBots.add(bot.toLowerCase());
    out.teams.push({department, equipoId: record.equipoId, bots});
  }
  // Own bots without `framework:bots:create`: not the setup's, not managed by Biz, not a protected bot.
  if (!caps.has('framework:bots:create')) {
    const kept = new Set(setup.bots.map(b => b.toLowerCase()));
    out.bots = local.bots.filter(b => !b.protected && !kept.has(b.name.toLowerCase()) && !local.managed.has(b.name.toLowerCase()) && !teamBots.has(b.name.toLowerCase()))
      .map(b => ({name: b.name, reason: 'not_allowed'}));
  }
  return out;
}

const removalCount = removals => Object.values(removals).reduce((total, items) => total + items.length, 0);

function setup({env = process.env, root = process.cwd(), access, store, run = defaultRun, runAsync = execFileAsync, now = Date.now, deliverTeams, catalog, yaml, sleep = pauseFor, nativeRequest = fetch} = {}) {
  access ??= require('./project-access.cjs').projectAccess({env});
  store ??= auth.store({env});
  const sh = (command, args, options = {}) => run(command, args, {env, cwd: root, ...options});
  const mise = (...args) => sh('mise', args);
  const installed = () => fs.existsSync(path.join(root, '.copier-answers.dist.yml'));
  catalog ??= {
    // A catalog extension resolves by id to the source it was installed from (project/marketplaces.yaml).
    extension: item => {
      try { return item.src && sh('node', ['framework/scripts/marketplace.cjs', 'resolve', item.id]).split('\t')[0].trim() === item.src; } catch { return false; }
    },
    // The framework's own MCP servers are the catalog; a project server is custom.
    mcp: id => { try { return id in (JSON.parse(fs.readFileSync(path.join(root, 'framework/mcp.json'), 'utf8')).mcpServers || {}); } catch { return false; } },
  };

  const save = patch => { const state = {...readState(env), ...patch}; writeState(env, state); return state; };
  /** A notice for the panel (and the workflow log); the same one back to back is counted, not repeated. */
  function notify(kind, text) {
    const state = readState(env);
    console.error(`Fyso Biz setup: ${kind}: ${text}`);
    save({notices: collapseNotices([...(state.notices || []), {at: new Date(now()).toISOString(), kind, text}]).slice(-NOTICES)});
  }
  // A project that never started has no bots or memory in OpenMausBot yet: git is the state (as dist.sh
  // does before the first `up`), so only the commit step runs. Once started, the full snapshot is required.
  function snapshot() {
    const args = fs.existsSync(path.join(root, '.data/omb/.fyso-restored'))
      ? ['run', 'snapshot'] : ['exec', '--', 'framework/scripts/snapshot.sh', 'commit'];
    try { return mise(...args); } catch (error) {
      // The scheduled framework snapshot can hold the Git index during our commit.
      if (!/Unable to create [^\r\n]*[/\\]index\.lock['"]: File exists/i.test(String(error.stderr))) throw error;
      sleep(1000);
      return mise(...args);
    }
  }

  async function token() {
    try { return await store.profileAccessToken(); } catch (error) {
      if (error?.message === 'state_unavailable') throw error;   // a failed read of the grant is retryable, not "not connected"
      // The renewal was refused: the credential is spent, the person must authorize again. Not "not connected".
      throw Object.assign(Error(['access_denied', 'invalid_profile_token'].includes(error?.message) ? 'reauthorize_required' : 'not_connected'), {cause: error});
    }
  }

  /** The access report, refusing the answers a change must never rest on. */
  async function readReport(bearer) {
    const report = await access.report(bearer);
    if (report.reauthorizeRequired) throw Error('reauthorize_required');
    return report;
  }

  // `dist:key` prints this installation's PUBLIC key. It can fail while a snapshot runs, so it is tried twice.
  const ageKey = () => {
    let failure = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) sleep(KEY_RETRY_MS);
      try {
        const key = mise('run', '-q', 'dist:key').split('\n').map(line => line.trim()).reverse().find(line => /^age1[0-9a-z]+$/.test(line));
        if (key) return key;
        failure = null;
      } catch (error) { failure = error; }
    }
    throw Object.assign(Error('key_unavailable'), failure ? {cause: failure, detail: describe(failure)} : {});
  };

  /** What `dist:add`/`dist:update` would do; null when Biz has no setup. */
  function planFor(report) {
    if (!report.setup) return null;
    const plan = jsonOf(mise('run', '-q', 'dist:plan', ...(installed() ? [] : ['biz']), '--json'));
    if (!plan || typeof plan !== 'object' || !plan.files || !plan.extensions) throw Error('unexpected_response');
    return plan;
  }

  /** The names the distribution brought (earlier deliveries and this plan) the policy keeps. */
  function setupNames(state, plan) {
    const delivered = state.delivered || {}, contents = plan?.contents;
    // `contents` is the full set of the incoming version, so something local that is identical to the
    // setup's is still the setup's. Without it (an older framework) only what was delivered is known.
    const from = key => contents && Array.isArray(contents[key]) ? union(contents[key], plan[key]?.added)
      : union(delivered[key], plan?.[key]?.added);
    return {extensions: from('extensions'), mcp_servers: from('mcp_servers'), bots: from('bots')};
  }

  async function preview({register = true} = {}) {
    const bearer = await token();
    const report = await readReport(bearer);
    // Biz also answers `frozen` to someone who never had access: that is "no access yet", not a revocation.
    if (report.frozen) throw Error(readState(env).version ? 'frozen' : 'no_access');
    if (!report.capabilities.includes('app:panel') && !report.admin) throw Error('access_required');
    // Even before any setup exists: a publisher needs its own key registered before its first publish.
    if (register) await access.registerRecipient(bearer, ageKey());
    const plan = planFor(report), state = readState(env);
    const removals = removalsOf({report, local: inspect(root, {yaml}), setup: setupNames(state, plan), catalog});
    const result = {setup: report.setup, admin: report.admin, upToDate: plan ? plan.up_to_date === true : true, plan, removals,
      replaced: plan ? plan.files.replaced.filter(f => f.local_edits?.length) : [], removalCount: removalCount(removals)};
    return {...result, digest: digestOf({etag: report.etag, version: report.setup?.version, files: plan?.files, ext: plan?.extensions, removals})};
  }

  async function connectPreview({grant, register} = {}) {
    if (grant) store.saveProfile(grant);
    try { return await preview({register}); } catch (error) {
      // Drop a failed first-connect grant only when Biz rejected the credential or denied access.
      if (grant && !status().connected && (GRANT_FAILURES.has(error.message) || [401, 403].includes(error.status))) { store.profileLogout(); forgetConnection(); }
      throw error;
    }
  }

  /** The grant is gone: so is the record of whose it was. */
  function forgetConnection() {
    if (readState(env).connection || readState(env).connectionFailed) save({connection: null, connectionFailed: null});
  }

  function removeExtension(id) { mise('run', 'ext:remove', id); }

  function removeMcpServer(name) {
    const file = path.join(root, 'project/mcp.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete data.mcpServers[name];
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    sh('git', ['add', '--', 'project/mcp.json']);
    sh('git', ['commit', '-q', '-m', `biz: remove MCP server ${name} (policy)`, '--', 'project/mcp.json']);
    sh('mise', ['exec', '--', 'node', 'framework/scripts/mcp-config.cjs']);
  }

  /** Bot Architect's own plan/apply (exact id), never a panel shortcut. */
  function removeBot(name, department) {
    const architect = (params) => jsonOf(sh('node', ['framework/scripts/bot-architect.cjs'], {env: {...env, ...params}}));
    const matches = architect({OP: 'list'}).bots.filter(b => b.name.toLowerCase() === name.toLowerCase());
    if (matches.length > 1) throw Error('ambiguous_bot');
    const [bot] = matches;
    if (!bot) {
      if (department) removeMissingDeclaration(name, department);
      return;
    }
    if (department !== undefined && (bot.name !== name || bot.team !== department)) throw Error('bot_assignment_changed');
    const planned = architect({OP: 'plan', ACTION: 'delete', BOT_ID: bot.id});
    architect({OP: 'apply', PLAN_ID: planned.planId});
  }

  // A prior apply can have deleted the runtime bot before committing its declaration.
  function removeMissingDeclaration(name, department) {
    const teamYaml = yaml ?? require('./team.cjs').yamlModule();
    const current = fs.readFileSync(path.join(root, 'project/bots/team.yaml'), 'utf8');
    const marker = '__FYSO_ROOT__';
    const file = teamYaml.parse(current.replaceAll('${FYSO_ROOT}', marker));
    const bots = file?.bots || [];
    const remaining = bots.filter(bot => bot.name !== name || bot.team !== department);
    if (remaining.length === bots.length) return;
    file.bots = remaining;
    const next = teamYaml.stringify(file).replaceAll(marker, '${FYSO_ROOT}');
    const actions = require('./managed-teams.cjs').panelActions(root, env);
    const params = {TEAM_B64: Buffer.from(next).toString('base64'), TEAM_BASE_B64: Buffer.from(current).toString('base64')};
    const plan = actions('plan', params);
    if (typeof actions('apply', {...params, REMOVAL_REVISION: plan?.removalRevision ?? ''})?.commit !== 'string') throw Error('apply_failed');
  }

  async function retireEmptyDepartment(department) {
    const file = 'project/bots/team.yaml';
    if (sh('git', ['status', '--porcelain', '--', file]).trim()) throw Error('uncommitted_changes');
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const marker = '__FYSO_PATH_ROOT__';
    const lib = yaml?.parseDocument ? yaml : require('./team.cjs').yamlModule();
    const doc = lib.parseDocument(source.replaceAll('${FYSO_ROOT}', marker));
    if (doc.errors.length) throw Error('invalid_team_file');
    const project = doc.toJS();
    if ([...(project.bots || []), ...(project.rooms || [])].some(entry => entry.team === department)) throw Error('department_not_empty');
    const port = Number(env.FYSO_OMB_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('native_port_required');
    const native = (route, init) => nativeRequest(`http://127.0.0.1:${port}/api/${route}`, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    const response = await native('bots?messages=0');
    if (!response.ok) throw Error('native_roster_unavailable');
    const {bots, groups, sections} = await response.json();
    if (![bots, groups, sections].every(Array.isArray)) throw Error('native_roster_unavailable');
    if ([...bots, ...groups].some(entry => entry.section === department)) throw Error('department_not_empty');
    if (sections.includes(department)) {
      const result = await native(`sidebar-sections?section=${encodeURIComponent(department)}`, {method: 'DELETE'});
      if (!result.ok || (await result.json()).sections?.includes(department)) throw Error('department_retirement_failed');
    }
    const teams = doc.get('teams');
    if (lib.isSeq(teams)) {
      const index = (project.teams || []).findIndex(team => team.name === department);
      if (index >= 0) {
        teams.items.splice(index, 1);
        if (fs.readFileSync(path.join(root, file), 'utf8') !== source) throw Error('team_assignment_changed');
        fs.writeFileSync(path.join(root, file), doc.toString().replaceAll(marker, '${FYSO_ROOT}'));
        sh('git', ['add', '--', file]);
        sh('git', ['commit', '-q', '-m', 'biz: remove empty unassigned department', '--', file]);
      }
    }
    snapshot();
  }

  /** Apply each removal; one that fails is reported and never stops the rest. */
  async function removeAll(removals) {
    const done = {extensions: [], mcp_servers: [], bots: [], teams: []}, failed = [];
    const attempt = async (kind, id, fn) => { try { await fn(); done[kind].push(id); } catch (error) { failed.push({kind, id, error: String(error.message).slice(0, 200)}); } };
    for (const item of removals.extensions) await attempt('extensions', item.id, () => removeExtension(item.id));
    for (const item of removals.mcp_servers) await attempt('mcp_servers', item.id, () => removeMcpServer(item.id));
    for (const {name} of removals.bots) await attempt('bots', name, () => removeBot(name));
    for (const team of removals.teams) await attempt('teams', team.department, async () => {
      const sync = require('./teams-sync.cjs');
      const state = sync.readState(root);
      const current = state.departments[team.department];
      if (!current?.managed || current.equipoId !== team.equipoId) throw Error('team_assignment_changed');
      for (const name of team.bots) {
        removeBot(name, team.department);
        done.bots.push(name);
      }
      await retireEmptyDepartment(team.department);
      delete state.departments[team.department];
      sync.saveState(root, state, 'biz: retire unassigned department', (...args) => sh('git', args));
    });
    return {done, failed};
  }

  /** Names of delivered secrets this key could not decrypt, as recorded by dist.cjs. */
  function pendingSecretNames() {
    try { return JSON.parse(fs.readFileSync(path.join(root, '.data/dist/secrets-pending.json'), 'utf8')).names || []; } catch { return []; }
  }

  /** Install or update the distribution, then the policy removals and the managed teams. */
  async function reconcile(report, bearer, {planned, selfPublished = false} = {}) {
    snapshot();
    const plan = planned === undefined ? planFor(report) : planned;
    let installedNow = false;
    // After an unfreeze the delivered secrets are gone although the version is current: take the setup again.
    const restore = readState(env).restoreSecrets === true || (readState(env).secretsPending || []).length > 0;
    if (plan && (plan.up_to_date !== true || restore) && !selfPublished) {
      try { mise('run', installed() ? 'dist:update' : 'dist:add', ...(installed() ? [] : ['biz'])); } catch (error) { throw error.status === 4 ? conflictError() : Object.assign(Error('dist_failed'), {cause: error}); }
      installedNow = true;
    }
    // The framework records secrets it could not decrypt (this key is not a recipient yet); the next etag retries.
    const secretsPending = pendingSecretNames();
    const before = readState(env);
    const delivered = before.delivered || {};
    const local = inspect(root, {yaml});
    const profileIds = new Set((report.departments ?? []).flatMap(d => (d.teams ?? []).map(t => t.id)));
    const candidates = !env.FYSO_BIZ_ACCESS_PROJECT && Array.isArray(report.departments)
      ? removalsOf({report, local, setup: setupNames(before, plan), catalog, assignedTeamIds: [...profileIds]}).teams
      : [];
    const withdrawIds = candidates.map(team => team.equipoId);
    let teams = null;
    try {
      teams = deliverTeams ? await deliverTeams({bearer, withdrawIds}) : await defaultTeams(bearer, withdrawIds, installedNow);
    } catch (error) {
      teams = {error: String(error.message).slice(0, 100), ...(error.bizCode && {bizCode: error.bizCode})};
    }
    const assigned = teams?.assignedTeamIds;
    const verified = !env.FYSO_BIZ_ACCESS_PROJECT && Array.isArray(report.departments) && Array.isArray(assigned) &&
      !teams.skipped && !teams.unreadable && !teams.error &&
      new Set(assigned).size === profileIds.size && assigned.every(id => profileIds.has(id));
    const retirementUnverified = !env.FYSO_BIZ_ACCESS_PROJECT && !verified && !report.admin && Object.values(local.teams).some(record => record?.managed && !profileIds.has(record.equipoId));
    if (!verified) local.teams = {};
    const removals = removalsOf({report, local, setup: setupNames(before, plan), catalog, ...(verified && {assignedTeamIds: assigned})});
    const removed = await removeAll(removals);
    const teamFailures = teams?.teams?.filter(t => t.error) || [];
    const retry = teams?.error || teams?.skipped === 'agent_not_connected' || teams?.unreadable || teamFailures.length || removed.failed.length;
    for (const failure of teamFailures) {
      notify('failed', `Sync failed (${failure.error}: ${failure.department || failure.equipoId}); the next run tries again`);
    }
    if (teams?.error) notify('failed', `Sync failed (${teams.error}); the next run tries again`);
    const secrets = plan?.secrets?.names;
    if (!store.profileStatus().connected) throw Error('not_connected');
    save({connected: true, etag: retry || retirementUnverified ? null : report.etag, version: report.setup?.version ?? null, appliedAt: new Date(now()).toISOString(), frozen: false, paused: null, restoreSecrets: false, secretsPending,
      lastCapabilities: report.capabilities.length,
      delivered: {extensions: union(delivered.extensions, plan?.extensions?.added), mcp_servers: union(delivered.mcp_servers, plan?.mcp_servers?.added),
        bots: union(delivered.bots, plan?.bots?.added), secrets: union(delivered.secrets, secrets)}});
    return {version: report.setup?.version ?? null, installed: installedNow, removed: removed.done, failed: removed.failed, teams, replaced: plan && installedNow ? plan.files.replaced.filter(f => f.local_edits?.length).length : 0,
      // The framework keeps a patch of uncommitted edits only.
      patched: plan && installedNow ? plan.files.replaced.filter(f => f.local_edits?.includes('uncommitted')).length : 0, secretsPending};
  }

  /** Managed teams with the agent grant (Biz MCP) and the profile token as the access guard. */
  async function defaultTeams(bearer, withdrawIds, installedNow = false) {
    // The update this run installed had its connection hook leave the sync waiting for a reauthorization: delivering
    // again now would be refused the same way and read as a failure. The consent resumes it (managed-teams-pending.cjs);
    // nothing is retired meanwhile (skipped, like any guard that blocks delivery).
    const waiting = installedNow ? pendingTeams.read(env) : null;
    if (waiting) return {managed: true, skipped: 'reauthorize_required', pending: waiting, teams: []};
    const biz = require('./biz.cjs');
    let credential;
    try { credential = await biz.token(env); } catch { return {skipped: 'agent_not_connected'}; }
    const mcp = biz.client(env.FYSO_BIZ_URL || '', credential.token, fetch, {oauth: credential.oauth});
    const delivered = await require('./managed-teams.cjs').deliver({mcp, root, env, access, credential: bearer, deferRetirement: true, withdrawIds});
    // A delivery that went through settles what an extension update left waiting for authorization.
    if (!delivered.skipped && !delivered.unreadable && !(delivered.teams || []).some(team => team.error)) pendingTeams.clear(env);
    return delivered;
  }

  /** Confirm: what the person saw is what is applied, or nothing is. */
  async function apply({digest}) {
    const current = await preview({register: false});
    if (!digest || current.digest !== digest) throw Error('preview_changed');
    const bearer = await token();
    const report = await readReport(bearer);
    const result = await reconcile(report, bearer, {planned: current.plan});
    notify('connected', `Applied setup ${result.version || '(none)'}`);
    return result;
  }

  /** Cancel (or disconnect): the grant goes, local files stay as they are. */
  function disconnect() {
    const release = setupLock();
    try {
      store.profileLogout();
      fs.rmSync(stateFile(env), {force: true});
      return {connected: false};
    } finally { release(); }
  }

  /** `dist:publish`: exit 3 (`stale_base`) means Biz has a newer version than this project was built on. */
  function distPublish(version, inputs) {
    const args = ['run', 'dist:publish', ...(version ? [version] : [])];
    try {
      return sh('mise', args, inputs ? {env: {...env, FYSO_DIST_EXPECT_INPUTS: inputs}} : {});
    } catch (error) {
      if (error.status === 6 || (error.status === 3 && /preview_stale:/.test(error.stderr || ''))) throw Object.assign(Error('preview_stale'), {cause: error});
      if (error.status === 3 || /stale_base/.test(`${error.message}${error.stderr || ''}`)) throw Object.assign(Error('stale_base'), {cause: error});
      // Exit 5: this publisher never installed the setup Biz already has; install it first.
      if (error.status === 5) throw Object.assign(Error('setup_not_installed'), {cause: error});
      throw error;
    }
  }

  /** The `merge_conflict` error of a `dist:update` that exited 4, with the files `merge-conflicts.json` lists. */
  function conflictError() {
    let files = [];
    try { files = names(JSON.parse(fs.readFileSync(path.join(env.FYSO_DATA || path.join(root, '.data'), 'dist', 'merge-conflicts.json'), 'utf8')).files); } catch { /* unreadable list */ }
    return Object.assign(Error('merge_conflict'), {files});
  }

  /** `dist:update` on a publisher merges; exit 4 is a conflict that left the project unchanged. */
  function distMerge({ours = [], theirs = []} = {}) {
    // Conflicts are resolved per file by name: `--ours` keeps the project's, `--theirs` takes the published one.
    const named = list => names(list).filter(f => f && !f.startsWith('-') && f.length <= 300).slice(0, 500);
    const [keep, take] = [named(ours), named(theirs)];
    try {
      const output = mise('run', 'dist:update', ...(keep.length ? ['--ours', ...keep] : []), ...(take.length ? ['--theirs', ...take] : []));
      if (readState(env).publishPaused) save({publishPaused: null});
      return output;
    } catch (error) {
      throw error.status === 4 ? conflictError() : error;
    }
  }

  /** What a failed command says, short and without secrets: its first line plus the tail of its stderr. */
  function describe(error) {
    const cause = error.cause || error;
    const first = stderrTail({stderr: String(cause.message || '').split('\n')[0]}, Infinity).slice(0, 120);
    const tail = stderrTail(cause);
    return tail && first && !first.includes(tail) ? `${first} (${tail})` : first || tail;
  }

  /** `dist:publish --dry-run --json`: what a publish would do, checked. Nothing is sent to Biz. */
  function dryRun() {
    let output;
    try { output = mise('run', '-q', 'dist:publish', '--dry-run', '--json'); } catch (error) {
      // The framework explains these on stdout as JSON: Biz is ahead (exit 3, also when this project never installed the setup).
      let answer = null;
      try { answer = jsonOf(error.stdout || ''); } catch { /* not JSON: an old framework or a crash */ }
      if (error.status === 3 || answer?.stale_base === true || /stale_base/.test(`${error.stdout || ''}${error.stderr || ''}`)) {
        throw Object.assign(Error(answer && (answer.base === 'none' || answer.base === null) ? 'setup_not_installed' : 'stale_base'), {cause: error});
      }
      // A failed check (gitleaks, machine paths): shown, with nothing to confirm.
      if (answer?.checks && typeof answer.checks === 'object' && Object.values(answer.checks).includes('failed')) {
        const checks = Object.fromEntries(Object.entries(answer.checks).slice(0, 20).filter(([, state]) => typeof state === 'string').map(([name, state]) => [name.slice(0, 40), state.slice(0, 40)]));
        const blocked = {blocked: true, version: null, changed: false, ...(answer.uncommitted_changes === true && {uncommitted_changes: true}), checks, error: typeof answer.error === 'string' ? stderrTail({stderr: answer.error}) : ''};
        return {...blocked, digest: digestOf(blocked)};
      }
      if (error.status === 5) throw Object.assign(Error('setup_not_installed'), {cause: error});
      // Older frameworks take the flag as a version. Some parsers reject it as an unknown option.
      const rejection = /(?:^|\n)\s*(?:error:\s*)?(?:invalid version|(?:unknown|unrecognized) (?:option|flag|argument))\s+["']?--(?:dry-run|json)(?=["'\s]|$)/i;
      if ([1, 2].includes(error.status) && rejection.test(error.stderr || '')) {
        throw Object.assign(Error('framework_update_required'), {cause: error});
      }
      throw error;
    }
    let raw;
    try { raw = jsonOf(output); } catch { throw Error('unexpected_response'); }
    const preview = publishPreviewOf(raw);
    if (!preview) throw Error('unexpected_response');
    return {...preview, digest: digestOf(preview)};
  }

  async function adminBearer() {
    const bearer = await token();
    if (!(await readReport(bearer)).admin) throw Error('admin_required');
    return bearer;
  }

  /** Anything not coded is reported to the panel and the notices with the command's stderr tail. */
  async function reporting(fn) {
    try { return await fn(); } catch (error) {
      if (error.message === 'key_unavailable' && error.detail) notify('publish_failed', `Could not publish: ${error.detail}`.slice(0, 500));
      if (PUBLISH_CODES.has(error.message)) throw error;
      const detail = error.detail || describe(error);
      notify('publish_failed', `Could not publish: ${detail}`.slice(0, 500));
      throw Object.assign(Error('publish_failed'), {cause: error, detail});
    }
  }

  /** The preview before publishing: the framework's dry run, with the digest `publish` will ask for. */
  let pendingCheck;
  function publicationPending() {
    pendingCheck ??= checkPublication().finally(() => { pendingCheck = undefined; });
    return pendingCheck;
  }

  async function checkPublication() {
    let raw;
    try {
      const {stdout} = await runAsync('mise', ['run', '-q', 'dist:publish', '--dry-run', '--json'], {
        cwd: root, env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      });
      raw = jsonOf(stdout);
    } catch (error) {
      try { raw = jsonOf(error.stdout || ''); } catch { return false; }
    }
    return raw?.transport === 'biz' && (raw.uncommitted_changes === true || publishPreviewOf(raw)?.changed === true);
  }

  async function publishPreview({grant, saveSnapshot = false} = {}) {
    if (grant) store.saveProfile(grant);
    return reporting(async () => {
      const bearer = await adminBearer();
      await access.registerRecipient(bearer, ageKey());
      if (saveSnapshot === true) snapshot();
      return dryRun();
    });
  }

  /** Publish what the preview showed (same version, same digest), or nothing. */
  async function publish({version, digest} = {}) {
    if (typeof version !== 'string' || !version || typeof digest !== 'string' || !digest) throw Error('preview_required');
    return reporting(async () => {
      const bearer = await adminBearer();
      await access.registerRecipient(bearer, ageKey());
      const current = dryRun();
      if (current.blocked || !current.changed || current.version !== version || current.digest !== digest) throw Error('preview_stale');
      return publishNow(bearer, version, {inputs: current.inputs});
    });
  }

  /** `dist:publish` and the record of it (version, notice). */
  async function publishNow(bearer, version, {reason, inputs} = {}) {
    const output = String(distPublish(version, inputs));
    await afterPublish(bearer, output, {reason});
    return {output: output.trim().split('\n').slice(-5).join('\n'), version: readState(env).selfPublished ?? null};
  }

  /** "Update and merge": bring the latest version into this publisher's project (never discarding its edits), then publish again. */
  async function mergeAndPublish(choices) {
    return reporting(async () => {
      const bearer = await adminBearer();
      snapshot();
      distMerge(choices);
      await access.registerRecipient(bearer, ageKey());
      return publishNow(bearer);
    });
  }

  /** The version `dist:status` reports as installed (a publisher records what it published). */
  function installedVersion() {
    try { return /^Version:\s+(\S+)/m.exec(String(mise('run', '-q', 'dist:status')))?.[1] ?? null; } catch { return null; }
  }

  /**
   * The publisher's own project already is the setup: remember it so the next sync does not replace its files.
   * The version comes from what `dist:publish` printed (`published v3 (234 files) to Biz`), not from Biz's
   * report, which can still be a cached older answer.
   */
  async function afterPublish(bearer, output, {reason} = {}) {
    const printed = /published (v\d+(?:\.\d+){0,2}) \((\d+) files/.exec(String(output || ''));
    const version = printed?.[1] ?? installedVersion();
    access.invalidate?.(bearer);
    const report = await readReport(bearer);
    const recipients = await access.recipients(bearer);
    if (!store.profileStatus().connected) throw Error('not_connected');
    const published = version ?? report.setup?.version ?? null;
    save({publishPaused: null, selfPublished: published, etag: report.etag, version: published, recipientsEtag: recipients.etag});
    // "No changes since the last version; nothing published" is not a publication.
    if (printed) notify('published', `Published setup ${printed[1]} (${printed[2]} files)${reason ? `: ${reason}` : ''}`);
    return published;
  }

  /** The version `.copier-answers.dist.yml` records as installed here (a publisher records what it published), from the file only. */
  function recordedVersion() {
    try { return /^_commit:\s*['"]?(v\d+(?:\.\d+){0,2})['"]?\s*$/m.exec(fs.readFileSync(path.join(root, '.copier-answers.dist.yml'), 'utf8'))?.[1] ?? null; } catch { return null; }
  }

  /**
   * The `repo` of project/distribution.yaml, the way framework/scripts/dist.cjs reads it: `biz` is the Biz transport and
   * anything else is a git repository. Read from the file (no `dist:publish --dry-run`, which clones a git repository);
   * null when the file or the key is missing. Credentials in a URL are dropped, since the value is shown to people.
   */
  function distributionRepo() {
    let text;
    try { text = fs.readFileSync(path.join(root, 'project/distribution.yaml'), 'utf8'); } catch { return null; }
    let value;
    try { value = (yaml ?? require('./team.cjs').yamlModule()).parse(text)?.repo; } catch {
      // The yaml library is not available here (or the file does not parse): the one-line form still answers.
      value = /^repo:[ \t]*(.*)$/m.exec(text)?.[1]?.replace(/(^|\s)#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    return typeof value === 'string' && value.trim() ? safeRepo(value.trim()) : null;
  }

  /** The repository as shown to people: a URL loses its credentials, query and fragment; other forms (`gh:org/repo`, scp-like) stay. */
  function safeRepo(value) {
    let shown = value;
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash) {
        url.username = ''; url.password = ''; url.search = ''; url.hash = '';
        shown = url.toString();
      }
    } catch { shown = value.replace(/\/\/[^/@\s]*@/, '//'); }
    return redactPaths(shown).slice(0, 200);
  }

  /** A publisher is a project that publishes to Biz (`repo: biz` in project/distribution.yaml). */
  function isPublisher() { return distributionRepo() === 'biz'; }

  /**
   * Why Biz has no setup for a project that had one. A project that published its setup (`selfPublished`) to a git
   * repository (`repo` is not `biz`) never sent it to Biz: that is not Biz's fault, and it is fixed in the project.
   */
  function missingSetup(state) {
    const repo = distributionRepo();
    return state.selfPublished && repo && repo !== 'biz' ? {reason: 'setup_not_in_biz', repo} : {reason: 'unexpected_empty_response'};
  }

  /**
   * A publisher can publish outside the panel (`mise run dist:publish`): when Biz's current version is the one this
   * project recorded as installed by publishing, it is this project's own, so a sync does not replace its files.
   */
  function noteReport(report) {
    const version = report?.setup?.version;
    if (!version || report.frozen || readState(env).selfPublished === version) return false;
    if (!isPublisher() || recordedVersion() !== version) return false;
    save({selfPublished: version});
    return true;
  }

  /**
   * A person signed in again while the sync is paused or the project is frozen. Their grant replaces the project's only
   * when it is good: its own access report is not frozen, not asking to reauthorize, and grants `action:biz:connect-agent`
   * (only someone who could press Connect for the agent may replace the project's grant). Otherwise, or when the report
   * cannot be read, the stored grant and the state stay as they are. The caller runs `sync()` afterwards, whose unfreeze
   * path restores a frozen project. Returns whether the grant was adopted.
   */
  async function reauthorized(grant) {
    let release;
    try { release = setupLock(); } catch (error) {
      if (error.message === 'busy') return false;
      throw error;
    }
    try {
      const state = readState(env);
      // An extension update left its team sync waiting for this grant: the new one is kept too (even if the setup is not
      // connected yet, or the sync would reuse the old grant and stay pending), and the delivery resumes.
      const waiting = pendingTeams.read(env)?.grant === 'profile';
      const paused = state.connected && state.paused;
      const frozen = state.frozen === true;
      // Frozen without a connection (nothing to check the grant against) keeps nothing, as before.
      if (frozen && !state.connected) return false;
      if (!paused && !frozen) {
        if (!waiting || !grant?.accessToken) return false;
        store.saveProfile(grant);
        return false;
      }
      if (!grant?.accessToken) return false;
      let report;
      try {
        access.invalidate?.(grant.accessToken);
        report = await readReport(grant.accessToken);
      } catch { return false; }
      if (report.frozen === true || report.reauthorizeRequired === true || !allows(report.capabilities, 'action:biz:connect-agent')) return false;
      store.saveProfile(grant);
      save({paused: null});
      notify('reconnected', state.frozen ? 'Biz connection renewed; checking the access again.' : 'Biz connection renewed; syncing again.');
      return true;
    } finally { release(); }
  }

  /** Names of the secrets the distribution delivered: the keys of its (encrypted) file, plus what earlier plans listed. */
  function deliveredSecrets(state) {
    let fromFile = [];
    try {
      const yamlLib = yaml ?? require('./team.cjs').yamlModule();
      fromFile = Object.keys(yamlLib.parse(fs.readFileSync(path.join(root, SECRETS_FILE), 'utf8')) || {}).filter(k => k !== 'sops');
    } catch { /* no delivered file */ }
    return union(state.delivered?.secrets, fromFile).filter(n => NAME.test(n));
  }

  /** Delete the delivered secrets from secrets.enc.yaml (and the delivered copy). Returns the names still present. */
  function deleteSecrets(secretNames) {
    const keyFile = env.SOPS_AGE_KEY_FILE || env.MISE_SOPS_AGE_KEY_FILE || env.FYSO_COMPOSIO_AGE_KEY_FILE;
    const sopsEnv = {...env, ...(keyFile ? {SOPS_AGE_KEY_FILE: keyFile} : {})};
    const left = [];
    // A name that is already gone (an earlier freeze, a second freeze after an unfreeze) is done, not pending:
    // `sops unset` fails on it. When the file cannot be listed, every name is tried.
    let present = null;
    try { present = new Set(Object.keys(JSON.parse(sh('sops', ['decrypt', '--output-type', 'json', 'secrets.enc.yaml'], {env: sopsEnv})))); } catch { /* try them all */ }
    for (const name of secretNames) {
      if (present && !present.has(name)) continue;
      try { sh('sops', ['unset', 'secrets.enc.yaml', `["${name}"]`], {env: sopsEnv}); } catch { left.push(name); }
    }
    const delivered = path.join(root, SECRETS_FILE);
    if (fs.existsSync(delivered)) { fs.rmSync(delivered); }
    for (const file of ['secrets.enc.yaml', SECRETS_FILE]) { try { sh('git', ['add', '-A', '--', file]); } catch { /* untracked or absent */ } }
    try { sh('git', ['diff', '--cached', '--quiet', '--', 'secrets.enc.yaml', SECRETS_FILE]); } catch {
      try { sh('git', ['commit', '-q', '-m', 'biz: remove the secrets delivered by the setup (access revoked)', '--', 'secrets.enc.yaml', SECRETS_FILE]); } catch { /* the next sync retries */ }
    }
    return left;
  }

  function freeze() {
    const state = readState(env), secretNames = deliveredSecrets(state);
    const left = deleteSecrets(secretNames);
    save({frozen: true, frozenAt: state.frozenAt || new Date(now()).toISOString(), pendingSecrets: left, paused: null, etag: null, unfreezePending: null});
    if (!state.frozen) notify('frozen', `Access revoked: read-only, ${secretNames.length - left.length} delivered secret(s) removed`);
    return {frozen: true, removedSecrets: secretNames.length - left.length, pendingSecrets: left.length};
  }

  /**
   * Why a sync could not read Biz. Biz rejecting the credential (401/403, or a refused renewal) is a credential that
   * expired or was revoked: sign in again. Only a failure to reach Biz at all (network, timeout, 5xx) is "unreachable".
   */
  function pauseReason(error) {
    if (error?.message === 'reauthorize_required' || [401, 403].includes(error?.status)) return 'reauthorize_required';
    return error?.message === 'not_connected' ? 'not_connected' : 'biz_unreachable';
  }

  /** Stop without touching anything: record why and tell the person once. */
  function pause(reason, error, {repo} = {}) {
    const cause = error?.cause ?? error;
    // What failed, for the log and the panel's state (never shown as such): the status or message, without paths.
    const detail = redactPaths(String(cause?.status ?? cause?.message ?? '')).slice(0, 100);
    const before = readState(env).paused;
    const repeated = before?.reason === reason && before.repo === repo;
    // The same pause run after run keeps its first time and notice; only a different reason (or repository) is news.
    save({paused: repeated ? {...before, ...(detail ? {detail} : {})} : {reason, at: new Date(now()).toISOString(), ...(detail ? {detail} : {}), ...(repo ? {repo} : {})}});
    if (detail) console.error(`Fyso Biz setup: sync paused (${reason}): ${detail}`);
    if (!repeated) notify('paused', repo
      ? `Sync paused: ${reason}. The setup was published to ${repo} instead of Fyso Biz: set "repo: biz" in project/distribution.yaml and publish again. Nothing was changed.`
      : `Sync paused: ${reason}. Nothing was changed.`);
    return {status: 'paused', reason, ...(repo ? {repo} : {})};
  }

  /** An answer with no capabilities where the person had some: it must not drive removals. */
  function emptied(report, state) {
    return !report.frozen && !report.admin && report.capabilities.length === 0 && (state.lastCapabilities || 0) > 0;
  }

  /** An answer without the setup this project had: nothing may be applied or removed from it. */
  function suspicious(report, state) {
    return !report.frozen && (emptied(report, state) || Boolean(state.version && !report.setup));
  }

  /** The grant's owner (never a token): looked up once per stored grant, so `status` can say whose connection this is. */
  async function noteConnection(bearer) {
    let at;
    try {
      at = store.profileSavedAt?.();
      const state = readState(env), failed = state.connectionFailed;
      if (!at || !access.identity || state.connection?.at === at) return;
      // A lookup that failed is retried after a while, or at once for another stored grant: not on every sync.
      if (failed?.grant === at && now() - Date.parse(failed.at) < CONNECTION_RETRY_MS) return;
      const person = await access.identity(bearer);
      const text = value => typeof value === 'string' && value ? value.slice(0, 200) : null;
      if (!text(person?.subject)) throw Error('invalid_identity');
      save({connectionFailed: null, connection: {subject: text(person.subject), ...(text(person.email) && {email: text(person.email)}), ...(text(person.name) && {name: text(person.name)}), at}});
    } catch {
      // The owner is a convenience: remember the failure so the next syncs leave Biz alone for a while.
      try { if (at) save({connectionFailed: {grant: at, at: new Date(now()).toISOString()}}); } catch { /* state unwritable: tried again next time */ }
    }
  }

  async function sync() {
    const state = readState(env);
    if (!state.connected && !state.frozen) return {status: 'disconnected'};
    let bearer, report;
    try {
      bearer = await token();
      report = await readReport(bearer);
    } catch (error) {
      return pause(pauseReason(error), error);
    }
    await noteConnection(bearer);
    if (report.frozen && !state.version && !state.frozen) {
      // Never received a setup: nothing to freeze or delete, and nothing to apply.
      if (!state.noAccess) save({noAccess: true});
      return {status: 'no_access'};
    }
    if (state.noAccess) save({noAccess: false});
    if (report.frozen) {
      // A frozen answer between two "not frozen" ones: the confirmation starts again.
      if (state.unfreezePending) save({unfreezePending: null});
      if (state.frozen && !(state.pendingSecrets || []).length) return {status: 'frozen', changed: false};
      // A frozen answer right after an empty one for a project that had access is more likely Biz's own fault than a
      // revocation: pause once and freeze only when the next sync is told the same.
      if (!state.frozen && state.version && state.paused?.reason === 'unexpected_empty_response') return pause('frozen_unconfirmed');
      return {status: 'frozen', changed: true, ...freeze()};
    }
    if (emptied(report, state)) {
      if (state.unfreezePending) save({unfreezePending: null});
      return pause('unexpected_empty_response');
    }
    if (state.frozen) {
      // A person who lost access and a Biz that answered without its `frozen` flag look alike, and unfreezing restores
      // writes: only an explicit `frozen: false`, twice in a row (as freezing waits for a second `frozen` after a doubtful
      // answer), lifts it. An answer without the flag confirms nothing and starts the count again.
      if (report.frozen !== false) {
        if (state.unfreezePending) save({unfreezePending: null});
        return pause('unexpected_empty_response');
      }
      if (!state.unfreezePending) {
        save({unfreezePending: {at: new Date(now()).toISOString()}, paused: null});
        notify('unfreeze_pending', 'Biz says access is back; the project stays read-only until the next sync confirms it.');
        return {status: 'frozen', changed: false, unfreezePending: true};
      }
      // Access is back. Lifting the freeze only restores writes and removes nothing, so a missing setup does not hold it
      // (it used to: the project could never recover). Register the key again and take the setup as a first delivery.
      save({frozen: false, etag: null, pendingSecrets: [], frozenAt: null, restoreSecrets: true, unfreezePending: null});
      notify('unfrozen', report.setup
        ? 'Access restored: the setup is applied again, secrets included when the published version was encrypted for your key (otherwise they arrive with the next version).'
        : 'Access restored: writes are allowed again. Fyso Biz has no setup to apply, so nothing else changed.');
      // The key is public: register it with or without a setup, so a setup published later is encrypted for this installation.
      try { await access.registerRecipient(bearer, ageKey()); } catch { /* the next publish or sync registers it again */ }
    }
    if (suspicious(report, state)) { const {reason, repo} = missingSetup(state); return pause(reason, undefined, {repo}); }
    const result = {status: 'noop'};
    if (report.admin && isPublisher()) {
      try {
        const recipients = await access.recipients(bearer);
        if (!readState(env).publishPaused && ((report.recipientsPending || 0) > 0 || recipients.etag !== readState(env).recipientsEtag)) {
          // The publisher's own key counts as pending until registered: register it, or every run would publish.
          await access.registerRecipient(bearer, ageKey());
          let output;
          try { output = distPublish(); } catch (error) {
            if (error.message !== 'stale_base') throw error;
            // Biz has a newer version: merge it once (the admin's edits are kept), then publish again.
            snapshot();
            distMerge();
            output = distPublish();
          }
          await afterPublish(bearer, output, {reason: 'recipients changed'});
          report = await readReport(bearer);
          result.status = 'published';
        }
      } catch (error) {
        if (error.message === 'not_connected') return {status: 'disconnected'};
        if (error.message === 'setup_not_installed') notify('setup_not_installed', 'Automatic publishing needs the current setup installed first: open the Setup tab and connect.');
        else if (error.message === 'merge_conflict') {
          save({publishPaused: {files: error.files, at: new Date(now()).toISOString()}});
          notify('merge_conflict', `Automatic publishing paused: the latest setup conflicts with local edits in ${error.files.join(', ') || 'some files'}. Nothing was changed; resolve them and publish from the panel.`);
        } else notify('publish_failed', `Could not publish: ${error.detail || describe(error)}`.slice(0, 500));
      }
    }
    noteReport(report);
    const latest = readState(env);
    if (latest.etag === report.etag) {
      if (latest.paused) save({paused: null});
      return result;
    }
    try {
      const applied = await reconcile(report, bearer, {selfPublished: Boolean(report.setup) && latest.selfPublished === report.setup.version});
      const removedCount = Object.values(applied.removed).reduce((n, items) => n + items.length, 0);
      notify('applied', `Setup ${applied.version || '(none)'} applied${removedCount ? `; removed ${removedCount} item(s) not allowed by policy` : ''}${applied.replaced ? `; ${applied.replaced} locally edited file(s) replaced${applied.patched ? ' (a patch is kept in .data/dist)' : ''}` : ''}${applied.secretsPending?.length ? `; secrets pending until the publisher adds your key: ${applied.secretsPending.join(', ')}` : ''}`);
      return {...result, status: 'applied', ...applied};
    } catch (error) {
      if (error.message === 'merge_conflict') {
        // A publisher whose edits conflict with a newer setup: nothing was changed; pause auto-publishing until the person resolves it.
        if (!readState(env).publishPaused) save({publishPaused: {files: error.files, at: new Date(now()).toISOString()}});
        notify('merge_conflict', `The latest setup conflicts with local edits in ${error.files.join(', ') || 'some files'}. Nothing was changed; resolve them in the Setup tab.`);
        return {status: 'conflict', files: error.files};
      }
      if (error.message === 'not_connected') return {status: 'disconnected'};
      notify('failed', `Sync failed (${error.message}); the next run tries again`);
      // The short cause (a failed command's first line and stderr tail, no secrets) for whoever reads the result.
      const detail = error.cause ? describe(error) : '';
      return {status: 'failed', error: error.message, ...(detail && {detail})};
    }
  }

  /** The team sync an extension update left waiting for a grant's reauthorization (managed-teams-pending.cjs), with where to do it. */
  function teamSyncPending() {
    const marker = pendingTeams.read(env);
    if (!marker) return null;
    let login = null;
    try { login = marker.grant === 'agent' ? auth.addresses(env).login : null; } catch { /* no gateway address */ }
    return {...marker, ...(login && {login})};
  }

  /** Whose connection the sync uses and since when: the identity Biz gave for the stored grant, never the grant itself. */
  function connectionOf(state) {
    const owner = state.connection;
    if (!owner || typeof owner.subject !== 'string') return null;
    // Another grant was stored (or it was removed) since the owner was recorded: whose it is now is not known yet.
    if (typeof store.profileSavedAt === 'function' && store.profileSavedAt() !== owner.at) return null;
    const text = value => typeof value === 'string' && value ? value : null;
    return {subject: owner.subject, email: text(owner.email), name: text(owner.name), at: text(owner.at)};
  }

  /** What the panel shows. */
  function status() {
    const state = readState(env), grant = store.profileStatus();
    return {connected: Boolean(state.connected) && grant.connected, grant: grant.connected, frozen: state.frozen === true, paused: state.paused || null,
      publishPaused: state.publishPaused || null, version: state.version ?? null, shownVersion: newerVersion(state.selfPublished, state.version), selfPublished: state.selfPublished ?? null, noAccess: state.noAccess === true, appliedAt: state.appliedAt ?? null, teamSyncPending: teamSyncPending(), notices: collapseNotices(state.notices), pendingSecrets: (state.pendingSecrets || []).length, secretsPending: state.secretsPending || [], connection: connectionOf(state), unfreezePending: state.frozen === true && Boolean(state.unfreezePending)};
  }

  // Preview shares the lock because dist:plan touches Git. Disconnect shares it so it cannot
  // remove the grant or setup state while a panel operation or the sync workflow is using them.
  function setupLock() {
    const lock = path.join(auth.dataDir(env), 'setup.lock');
    const dir = path.dirname(lock);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const held = fs.statSync(lock, {throwIfNoEntry: false});
    if (held) {
      try {
        const name = fs.readdirSync(lock).find(name => /^owner\..+\.json$/.test(name));
        const file = name && path.join(lock, name);
        let owner;
        if (file) {
          try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); }
          catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        }
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
          if (ownerIsAlive(owner)) throw Error('busy');
        } else if (now() - held.mtimeMs <= 30 * 60 * 1000) throw Error('busy');
        if (file) fs.unlinkSync(file);
        fs.rmdirSync(lock);
      } catch (error) {
        if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw Error('busy');
        throw error;
      }
    }
    // Publish a nonempty directory in one rename so contenders always see the owner.
    // The unique filename lets only one contender remove a dead owner's record.
    const staging = fs.mkdtempSync(path.join(dir, '.setup-lock-'));
    const name = `owner.${path.basename(staging)}.json`;
    try {
      fs.writeFileSync(path.join(staging, name), JSON.stringify({pid: process.pid, at: now(), start: processStart(process.pid)}), {mode: 0o600});
      fs.renameSync(staging, lock);
    } catch (error) {
      fs.rmSync(staging, {recursive: true, force: true});
      if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw Error('busy');
      throw error;
    }
    return () => {
      fs.renameSync(lock, staging);
      fs.rmSync(staging, {recursive: true, force: true});
    };
  }
  const exclusive = fn => async (...args) => {
    const release = setupLock();
    try { return await fn(...args); } finally { release(); }
  };

  function noteStatusReport(report) {
    let release;
    try { release = setupLock(); } catch (error) {
      if (error.message === 'busy') return false;
      throw error;
    }
    try { return noteReport(report); } finally { release(); }
  }

  return {preview: exclusive(connectPreview), apply: exclusive(apply), disconnect, publishPreview: exclusive(publishPreview), publicationPending, publish: exclusive(publish), mergeAndPublish: exclusive(mergeAndPublish), sync: exclusive(sync), status, freeze, readReport, removalsOf, noteReport: noteStatusReport, reauthorized};
}

module.exports = {setup, redactPaths, collapseNotices, stderrTail, publishPreviewOf, removalsOf, inspect, readState, writeState, isFrozen, ERRORS, jsonOf};

if (require.main === module) (async () => {
  const command = process.argv[2];
  const managed = setup();
  if (command === 'status') return console.log(JSON.stringify(managed.status()));
  if (command !== 'sync') throw Error('usage: managed-setup.cjs <sync|status>');
  if (!process.env.FYSO_BIZ_ACCESS_ORGANIZATION) return console.log(JSON.stringify({status: 'disabled'}));
  try {
    console.log(JSON.stringify(await managed.sync()));
  } catch (error) {
    if (error.message !== 'busy') throw error;
    console.log(JSON.stringify({status: 'busy'}));
  }
})().catch(error => {
  console.error(`Fyso Biz setup: ${ERRORS.includes(error.message) ? error.message : 'sync_failed'}`);
  process.exitCode = 1;
});
