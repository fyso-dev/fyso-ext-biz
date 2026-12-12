// Deliver the system Fyso Biz configured for this project (Biz-managed access). The
// connection hook runs it when the install names a Biz organization
// (`biz_access_organization`; `biz_access_project` is the optional legacy scope). Biz lists the
// teams of the person's departments (`departamentos_framework`), or, when `biz_access_project` is
// set, the project's teams (`proyectos_framework`, legacy); each team comes down through the normal department pull
// (teams-sync.cjs), its bots are recorded as managed by Biz through the framework's
// `managed-bots.cjs`, and the proposed team file is applied through the panel's own
// plan/apply (`panel-actions.sh`). Teams go one at a time so each apply is reviewed
// against the team file the previous one left. A team already at Biz's version is
// skipped, so running the hook again changes nothing.
const fs = require('node:fs'), path = require('node:path'), {execFileSync} = require('node:child_process');
const sync = require('./teams-sync.cjs');
const biz = require('./biz.cjs');
const departmentsSection = require('./team-departments.cjs');

const OWNER = 'biz';
const ERRORS = ['managed_bots_not_supported', 'managed_teams_not_supported', 'organization_mismatch', 'project_not_assigned',
  'unexpected_response', 'apply_failed', 'name_taken'];

/** Managed access is configured when the organization is set; the project is the optional legacy scope. */
function configured(env = process.env) {
  return Boolean(env.FYSO_BIZ_ACCESS_ORGANIZATION);
}

/** The framework's managed-bots helper, or a clear error on an older framework. */
function managedBots(root) {
  const file = path.join(root, 'framework/scripts/managed-bots.cjs');
  if (!fs.existsSync(file)) throw Error('managed_bots_not_supported');
  return require(file);
}

/**
 * The panel's own plan/apply; stdout's last line is its JSON. Its Node form (panel-actions.cjs)
 * where the framework has it, the only one native Windows can run; panel-actions.sh on older ones.
 */
function panelActions(root, env = process.env) {
  const node = fs.existsSync(path.join(root, 'framework/scripts/panel-actions.cjs'));
  const [command, prefix] = node ? [process.execPath, ['framework/scripts/panel-actions.cjs']] : ['framework/scripts/panel-actions.sh', []];
  return (op, params) => {
    const out = execFileSync(command, [...prefix, op], {cwd: root, encoding: 'utf8', windowsHide: true,
      env: {...env, FYSO_ROOT: env.FYSO_ROOT || root, ...params}, stdio: ['ignore', 'pipe', 'inherit'], timeout: 300000});
    return JSON.parse(out.trim().split('\n').at(-1));
  };
}

const teamList = teams => {
  if (!Array.isArray(teams)) return [];
  if (teams.some(t => !t?.equipo_id)) throw Error('unexpected_response');
  return teams.map(t => ({equipoId: String(t.equipo_id), name: t.nombre ?? null}));
};

/**
 * The teams of the person's departments (`departamentos_framework`), checked against this
 * install's organization. The departments replace the project: a team shared by two departments
 * is delivered once.
 */
async function departmentTeams(mcp, env) {
  const result = await mcp.call('departamentos_framework', {});
  if (!result || !Array.isArray(result.departamentos)) throw Error('unexpected_response');
  if (result.organizacion !== env.FYSO_BIZ_ACCESS_ORGANIZATION) throw Error('organization_mismatch');
  const seen = new Map(), teamDepartments = new Map();
  const departments = result.departamentos.map(d => {
    const department = {id: String(d?.departamento_id ?? ''), name: d?.nombre ?? null};
    for (const team of teamList(d?.equipos)) {
      if (!seen.has(team.equipoId)) seen.set(team.equipoId, team);
      // A team in several departments lists all of them in its brief (team-departments.cjs).
      teamDepartments.set(team.equipoId, [...(teamDepartments.get(team.equipoId) || []), department]);
    }
    return department;
  });
  return {project: null, departments, teams: [...seen.values()], teamDepartments};
}

/** The project's teams as Biz assigned them (legacy path), checked against this install's answers. */
async function assignedTeams(mcp, env) {
  const organization = env.FYSO_BIZ_ACCESS_ORGANIZATION, project = env.FYSO_BIZ_ACCESS_PROJECT;
  if (!project) throw Error('project_not_assigned');
  const result = await mcp.call('proyectos_framework', {proyecto_id: project});
  if (!result || !Array.isArray(result.proyectos)) throw Error('unexpected_response');
  if (result.organizacion !== organization) throw Error('organization_mismatch');
  const found = result.proyectos.find(p => String(p?.proyecto_id) === project);
  if (!found) throw Error('project_not_assigned');
  return {project: {id: project, name: found.nombre ?? null, level: found.nivel ?? null}, departments: [], teams: teamList(found.equipos)};
}

const recordById = (state, equipoId) => Object.entries(state.departments).find(([, r]) => r?.equipoId === equipoId);

async function localDigest(tpl, root, department, expected) {
  try {
    const exported = await tpl.exportDepartment(department, {root});
    return exported.legacyDigest && exported.legacyDigest === expected ? expected : exported.digest;
  } catch { return null; }
}

/**
 * Deliver the project's teams. Returns `{managed: false}` when managed access is not
 * configured; otherwise the project and, per team, whether it was applied now. With `rejectGrant`, Biz refusing the
 * grant on a team's request is thrown (as on `initialize`) instead of recorded as that team's failure.
 */
async function deliver({mcp, root, env = process.env, tpl, helper, actions, git, yaml, access, credential, withdrawIds = [], deferRetirement = false, retryPull = run => run(), rejectGrant = false}) {
  if (!configured(env)) return {managed: false};
  if (require('./managed-setup.cjs').isFrozen(env)) return {managed: true, skipped: 'frozen', project: null, departments: [], teams: []};
  // By department, a grant Biz cannot identify (old OAuth grant) would look like a person with no
  // departments, and the sync would unflag their teams. Skip instead and change nothing; the panel
  // tab asks the person to reconnect. `credential` is the person's profile token
  // (`framework_access`), never the agent grant. An access report that cannot be read still lets
  // new teams come in, but blocks everything destructive: unflagging and re-recording departments.
  const {guard, allowedIds} = access && !env.FYSO_BIZ_ACCESS_PROJECT
    ? await guardOf(access, credential) : {guard: 'ok'};
  if (guard === 'frozen' || guard === 'reauthorize_required') {
    return {managed: true, skipped: guard, project: null, departments: [], teams: []};
  }
  const destructive = guard === 'ok';
  if (deferRetirement && !destructive) return {managed: true, skipped: 'unreadable', unreadable: true, teams: []};
  helper ??= managedBots(root);
  tpl ??= sync.templates(root);
  actions ??= panelActions(root, env);
  await mcp.initialize();
  const tools = await mcp.tools();
  // A configured project keeps the legacy path (same teams and errors as before); without one,
  // the person's departments are the source, so Biz must offer `departamentos_framework`.
  const legacy = Boolean(env.FYSO_BIZ_ACCESS_PROJECT);
  const byDepartment = !legacy;
  const offered = tools.some(t => t.name === (legacy ? 'proyectos_framework' : 'departamentos_framework'));
  if (!offered) throw Error('managed_teams_not_supported');
  const assignment = byDepartment ? await departmentTeams(mcp, env) : await assignedTeams(mcp, env);
  const {project, departments: assigned} = assignment;
  const departmentsOf = team => assignment.teamDepartments?.get(team.equipoId) || [];
  const teams = allowedIds ? assignment.teams.filter(team => allowedIds.has(team.equipoId)) : assignment.teams;
  // Biz's current versions, to skip a team that is already applied.
  const versions = {};
  if (tools.some(t => t.name === 'listar_equipos')) {
    for (const e of (await mcp.call('listar_equipos')).equipos || []) versions[String(e.id)] = Number(e.version) || null;
  }
  // The owner's record is replaced on every call: it always carries every department so far.
  const owned = new Map();
  const todo = [], results = [];
  const state = sync.readState(root);
  const teamFile = () => fs.readFileSync(path.join(root, 'project/bots/team.yaml'), 'utf8');
  // dist:update replaces the declaration. OMB's additive apply can still export a
  // department that the setup omitted, even when none of its bots remain in the file.
  const file = (yaml ?? require('./team.cjs').yamlModule()).parse(teamFile().replaceAll('${FYSO_ROOT}', '__FYSO_ROOT__')) || {};
  const declared = new Map((file.teams || []).map(t => [t.name, new Set()]));
  for (const bot of file.bots || []) declared.get(bot.team)?.add(bot.name);
  const assignedIds = new Set(teams.map(t => t.equipoId));
  const assignedTeamIds = assignment.teams.map(team => team.equipoId);
  const confirmed = allowedIds && new Set(assignedTeamIds).size === allowedIds.size
    && assignedTeamIds.every(id => allowedIds.has(id));
  const withdrawn = new Set(confirmed ? withdrawIds : []);
  const previous = new Map(teams.map(team => recordById(state, team.equipoId)).filter(Boolean));
  for (const entry of Object.entries(state.departments)) if (!previous.has(entry[0])) previous.set(...entry);
  for (const [name, record] of previous) {
    if (!record.managed || (!assignedIds.has(record.equipoId) &&
        (byDepartment ? destructive && withdrawn.has(record.equipoId) : destructive))) continue;
    if (declared.has(name)) owned.set(name, (record.bots || []).filter(bot => declared.get(name).has(bot)));
  }
  const recordOwnership = (teamYaml, entries) => helper.record({root, owner: OWNER, teamYaml,
    departments: [...entries.keys()], bots: [...new Set([...entries.values()].flat())]});
  for (const team of teams) {
    const entry = recordById(state, team.equipoId), record = entry?.[1];
    const current = record && !record.pending && versions[team.equipoId] != null && versions[team.equipoId] === record.version
      && departmentsSection.same(record.departments, departmentsOf(team))
      && declared.has(entry[0]) && (record.bots || []).every(name => declared.get(entry[0]).has(name))
      && await localDigest(tpl, root, entry[0], record.digest) === record.digest;
    if (current) { owned.set(entry[0], record.bots || []); results.push({equipoId: team.equipoId, department: entry[0], version: record.version, applied: false}); }
    else todo.push(team);
  }
  // Every team's package is requested, with the pull's own single retry, before the first one is applied: Biz
  // can refuse the grant on any of them, and a refusal must leave the project as it was. A pull writes the
  // agents and each apply builds on the team file the previous one left, so the pulls themselves stay one per
  // team; each reads its package (or its error) from here, as often as it asks, and never reaches the network
  // (`mcp` is already initialized).
  const exported = new Map();
  for (const team of todo) {
    try { exported.set(team.equipoId, {value: await retryPull(() => mcp.call('exportar_equipo', {equipo_id: team.equipoId}))}); }
    catch (error) {
      if (rejectGrant && refusedGrant(error)) throw error;
      // Already retried above: the pull's own retry must not wait and ask again for the same answer.
      exported.set(team.equipoId, {error: Object.assign(error, {retried: true})});
    }
  }
  const download = {initialize: async () => {}, call: (name, args) => {
    const fetched = name === 'exportar_equipo' ? exported.get(String(args?.equipo_id)) : undefined;
    if (!fetched) return mcp.call(name, args);
    return fetched.error ? Promise.reject(fetched.error) : Promise.resolve(fetched.value);
  }};
  let ownershipWritten = false;
  for (const team of todo) {
    let pulled;
    try {
      pulled = await retryPull(() => sync.pull({mcp: download, root, tpl, equipoId: team.equipoId, overwrite: true, unattended: true, git, yaml, departments: departmentsOf(team)}));
      const proposed = new Map(owned);
      proposed.delete(pulled.department);
      proposed.set(pulled.department, pulled.bots.map(bot => bot.name));
      const params = {TEAM_B64: pulled.teamB64, TEAM_BASE_B64: pulled.teamBaseB64};
      try {
        await recordOwnership(Buffer.from(pulled.teamB64, 'base64').toString('utf8'), proposed);
        const plan = await actions('plan', params);
        const applied = await actions('apply', {...params, REMOVAL_REVISION: plan?.removalRevision ?? ''});
        if (typeof applied?.commit !== 'string') throw Error('missing apply commit');
      } catch (error) {
        await recordOwnership(teamFile(), owned);
        throw Object.assign(Error('apply_failed'), {cause: error});
      }
      ownershipWritten = true;
      owned.delete(pulled.department);
      owned.set(pulled.department, proposed.get(pulled.department));
      pulled.recordPull();
      await settle({root, tpl, equipoId: team.equipoId, git});
      results.push({equipoId: team.equipoId, department: pulled.department, version: pulled.version, applied: true});
    } catch (error) {
      // The hook renews the grant (or waits for consent) instead of reporting the team as failed.
      if (rejectGrant && refusedGrant(error)) throw error;
      if (error.message === 'no_package') results.push({equipoId: team.equipoId, skipped: 'no_package'});
      else {
        const failure = {equipoId: team.equipoId, department: pulled?.department ?? error.department ?? team.name,
          error: deliveryError(error)};
        if (Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) failure.httpStatus = error.status;
        if (error.bizCode) failure.bizCode = error.bizCode;
        results.push(failure);
      }
    }
  }
  if (!ownershipWritten && destructive) await recordOwnership(teamFile(), owned);
  await markManaged({root, equipoIds: results.filter(r => !r.error && !r.skipped).map(r => r.equipoId), git,
    unflag: destructive && legacy, assignedIds});

  return {managed: true, project, departments: assigned, teams: results,
    ...(destructive && byDepartment && deferRetirement ? {assignedTeamIds} : {}),
    ...(destructive ? {} : {unreadable: true})};
}

/**
 * The access report guards delivery: `frozen` stops it, `reauthorize_required` (Biz cannot
 * identify the grant) skips it, and `unreadable` blocks removals. A missing credential is never `ok`.
 */
async function guardOf(access, credential) {
  if (!credential) return {guard: 'unreadable'};
  try {
    const report = await access.report(credential);
    if (report.frozen === true) return {guard: 'frozen'};
    if (report.reauthorizeRequired === true) return {guard: 'reauthorize_required'};
    const allowedIds = report.policy && !report.admin
      ? new Set(report.departments.flatMap(department => department.teams.map(team => team.id))) : null;
    return {guard: 'ok', allowedIds};
  } catch { return {guard: 'unreadable'}; }
}

/** The pull is applied, as the panel's status() records it: the department matches the package. */
async function settle({root, tpl, equipoId, git}) {
  const state = sync.readState(root), entry = recordById(state, equipoId);
  if (!entry?.[1].pending || await localDigest(tpl, root, entry[0], entry[1].digest) !== entry[1].digest) return null;
  delete entry[1].pending;
  return sync.saveState(root, state, `biz: applied department ${entry[0]}`, git);
}

/** Flag the departments Biz manages for this project (the panel reads it); unflag the rest. */
async function markManaged({root, equipoIds, git, unflag = true, assignedIds = new Set(equipoIds)}) {
  const state = sync.readState(root);
  let changed = false;
  for (const record of Object.values(state.departments)) {
    const managed = equipoIds.includes(record?.equipoId);
    if (managed && !record.managed) { record.managed = true; changed = true; }
    if (unflag && !assignedIds.has(record?.equipoId) && record?.managed) { delete record.managed; changed = true; }
  }
  return changed ? sync.saveState(root, state, 'biz: record the departments Biz manages', git) : null;
}

function deliveryError(error) {
  if (Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return 'biz_http_error';
  const code = String(error.message).split(':', 1)[0];
  return [...ERRORS, ...sync.ERRORS, 'invalid_package', 'unsafe_path', 'secret_detected', 'slug_taken',
    'unsupported_format', 'too_large', 'too_many_skills', 'connection_failed', 'tool_denied', 'remote_error'].includes(code)
    ? code : 'managed_teams_failed';
}

/**
 * One more attempt when Biz could not be reached. A delivery makes three requests per team, so a
 * single dropped connection would otherwise fail the whole hook (and an install). Delivering
 * again is safe: a team already applied is skipped. A refusal or any coded answer is not retried.
 */
async function retryUnreachable(run, {wait = 2000, sleep = ms => new Promise(r => setTimeout(r, ms))} = {}) {
  try { return await run(); }
  catch (error) {
    if (error.message !== 'connection_failed' || error.retried) throw error;
    console.error('Fyso Biz: managed teams: Fyso Biz did not answer; trying once more');
    await sleep(wait);
    return run();
  }
}

/** Biz refused the grant itself (HTTP 401, or its `reauthorize_required`): the token may be renewed, or consent is needed. */
const refusedGrant = error => error?.status === 401 || error?.bizCode === 'reauthorize_required';

/** The grant cannot be recovered without the person: refused for good by Biz (renewal rejected, or nothing to renew with). */
const needsConsent = grant => Object.assign(Error('reauthorize_required'), {grant});

/**
 * Check the profile grant (`framework_access`, the access report's credential) before delivering. Biz can
 * refuse it before it expires (HTTP 401, or its report asking to reauthorize): it is renewed once with its
 * refresh token and the report read again. Returns the token to use; throws `needsConsent('profile')` when
 * only the person can recover it. A report that cannot be read for any other reason is left to the
 * delivery's own guard, as before.
 */
async function profileCredential({store, access, token}) {
  const refused = async candidate => {
    try { return (await access.report(candidate)).reauthorizeRequired === true; } catch (error) { return error.status === 401; }
  };
  if (!await refused(token)) return token;
  let renewed;
  try { renewed = await store.refreshProfileAccessToken(token); } catch (error) {
    if (['access_denied', 'not_connected'].includes(error.message)) throw needsConsent('profile');
    throw error;
  }
  if (await refused(renewed)) throw needsConsent('profile');
  return renewed;
}

/**
 * The connection hook: deliver the teams, or say that they wait for the person's authorization. Returns the
 * exit code. Failures that are not a refused grant keep failing the hook.
 */
async function run({env = process.env, root = process.cwd(), transport = fetch, log = console.error, out = console.log, deliverTeams = deliver} = {}) {
  if (!configured(env)) return 0;
  const pending = require('./managed-teams-pending.cjs'), auth = require('./auth.cjs');
  const store = auth.store({env, transport});
  // The extension is installed and its files are untouched; only the delivery waits. Not a failure of the update.
  const wait = grant => {
    const marker = pending.record(grant, {env});
    let where = '';
    try { where = ` (${grant === 'agent' ? auth.addresses(env).login : auth.addresses(env).page})`; } catch { /* no gateway address */ }
    log(`Fyso Biz: extension installed; team sync pending reauthorization: reauthorize the ${grant} grant${where}. Nothing was changed; the sync resumes after you authorize again.`);
    out(JSON.stringify({managed: true, installed: true, pending: {reason: marker.reason, grant, action: marker.action, since: marker.since}}));
    return 0;
  };
  try {
    let credential;
    try { credential = await biz.token(env, {transport}); } catch (error) {
      if (error.message === 'access_denied') return wait('agent');
      if (error.message !== 'not_connected') throw error;
      // A grant that is saved but cannot be renewed (no refresh token) needs the person; one never made, nothing yet.
      if (store.status().connected) return wait('agent');
      // Managed access connects with the person's profile grant, so a project that has not connected has no
      // agent grant yet: nothing to deliver, and that is not a failure (it must not fail `mise run up`).
      log('Fyso Biz: managed teams skipped: not connected yet (connect from the panel)');
      return 0;
    }
    const access = require('./project-access.cjs').projectAccess({env, transport, root});
    // The guard reads the access report with the profile grant (scope framework_access), not the agent grant above.
    let profile;
    try { profile = await store.profileAccessToken(); } catch (error) {
      if (error.message === 'access_denied') return wait('profile');
      // A grant that is saved but can no longer be renewed (expired, no refresh token) needs the person; one never made, nothing yet.
      if (error.message === 'not_connected' && store.profileSaved()) return wait('profile');
      /* never connected: the guard blocks destructive steps */
    }
    if (profile && !env.FYSO_BIZ_ACCESS_PROJECT) profile = await profileCredential({store, access, token: profile});
    const client = token => biz.client(env.FYSO_BIZ_URL || '', token, transport, {oauth: credential.oauth});
    // `rejectGrant`: Biz can refuse the grant on a team's own request (`exportar_equipo`) after `initialize` went through;
    // that is the same refusal, handled below by renewing the grant, not a failed team.
    const attempt = mcp => retryUnreachable(() => deliverTeams({mcp, root, env, access, credential: profile, retryPull: retryUnreachable, rejectGrant: true}));
    let result;
    try { result = await attempt(client(credential.token)); } catch (error) {
      if (!credential.oauth || !refusedGrant(error)) throw error;
      // Biz refused the agent's grant before it expired: renew it once and go on with a new client.
      let renewed;
      try { renewed = await store.refreshAccessToken(credential.token); } catch (failure) {
        if (['access_denied', 'not_connected'].includes(failure.message)) return wait('agent');
        throw failure;
      }
      try { result = await attempt(client(renewed)); } catch (again) {
        if (refusedGrant(again)) return wait('agent');
        throw again;
      }
    }
    if (result.skipped === 'reauthorize_required') return wait('profile');
    if (result.skipped) log('Fyso Biz: managed teams skipped: access revoked');
    else if (result.unreadable) log('Fyso Biz: managed teams: the access report could not be read; nothing was removed');
    let code = 0;
    for (const team of (result.teams || []).filter(t => t.skipped === 'no_package')) {
      log(`Fyso Biz: managed teams: team ${team.equipoId} has no package in Fyso Biz yet; skipped`);
    }
    for (const team of result.teams || []) {
      if (!team.error) continue;
      // Biz refuses the team to an agent whose departments it left: the setup sync withdraws it, not a failure.
      if (team.bizCode === 'acceso_denegado') {
        log(`Fyso Biz: managed teams: Fyso Biz no longer assigns this agent team ${team.department || team.equipoId}; the next setup sync withdraws it`);
        continue;
      }
      const {stderrTail} = require('./managed-setup.cjs');
      const detail = [team.httpStatus && `HTTP ${team.httpStatus}`, team.bizCode, team.department].filter(Boolean).join(', ');
      log(`Fyso Biz: managed teams failed: ${team.error}${detail ? ` (${stderrTail({stderr: detail})})` : ''}`);
      code = 1;
    }
    // The delivery went through: whatever waited for authorization is done.
    if (code === 0) pending.clear(env);
    out(JSON.stringify(result));
    return code;
  } catch (error) {
    if (error?.message === 'reauthorize_required' && error.grant) return wait(error.grant);
    // Biz refuses an agent left with no current department (a move or an archive): nothing is assigned to deliver.
    // The setup sync withdraws those teams from the profile report, so this is not a failure of the update.
    if (error.bizCode === 'acceso_denegado') {
      log('Fyso Biz: managed teams: Fyso Biz assigns this agent no team now; the next setup sync withdraws the departments it left');
      return 0;
    }
    const {stderrTail} = require('./managed-setup.cjs');
    const http = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599;
    const code = http ? 'biz_http_error' : [ERRORS, sync.ERRORS, biz.ERRORS].some(codes => codes.includes(error.message))
      ? error.message : 'managed_teams_failed';
    const remoteCode = error.bizCode ?? (Number.isInteger(error.rpc?.code) ? error.rpc.code : null);
    const detail = [http ? `HTTP ${error.status}` : null, remoteCode, error.department].filter(Boolean).join(', ');
    log(`Fyso Biz: managed teams failed: ${code}${detail ? ` (${stderrTail({stderr: detail})})` : ''}`);
    return 1;
  }
}

module.exports = {OWNER, ERRORS, configured, deliver, managedBots, panelActions, retryUnreachable, run};

if (require.main === module) run().then(code => { process.exitCode = code; });
