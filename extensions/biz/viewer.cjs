// Viewer-scoped panel API (C3). The agent connection belongs to one person, but several people sign in to the
// panel. When Biz-managed access is on, each request is resolved to the signed-in person's departments (the
// `departments` of their access report) and the department routes of api.cjs serve only those; writes only where
// the person is a Leader or Member. A person with an empty department list gets an empty scope (nothing). Without that information
// (managed access off, a local caller on the private socket, an administrator, a Biz whose report has no `departments`) the scope is
// `null` and nothing changes.
const WRITE_ROLES = new Set(['lider', 'miembro']);
const KNOWN_ROLES = new Set(['lider', 'miembro', 'lectura']);

/** Whether a department's role may change things: Leader or Member; a custom role needs operate level (2) somewhere. */
function writable(role) {
  if (!role) return false;
  if (WRITE_ROLES.has(role.id)) return true;
  if (KNOWN_ROLES.has(role.id)) return false;
  return ['objetivos', 'agentes'].some(area => role.levels?.[area] >= 2);
}

/** `{departments: Map(id -> {id, name, role, write, teams})}` of an access report, or `null` when it does not scope. */
function scopeOf(report) {
  // A report with no `departments` field (an older Biz) does not scope. One that carries the field, even empty, does: a
  // person with no department sees and writes nothing.
  if (!report || report.admin === true || !Array.isArray(report.departments)) return null;
  return {departments: new Map(report.departments.map(d => [d.id, {
    id: d.id, name: d.name, write: writable(d.role), teams: (d.teams || []).map(team => team.id),
    role: d.role ? (KNOWN_ROLES.has(d.role.id) ? d.role.id : 'custom') : null}]))};
}
// A signed-in person whose access cannot be read sees nothing: failing open would show every department.
const NOTHING = () => ({departments: new Map()});

/**
 * `async req => scope | null` for api.cjs. The scope comes from the SAME profile session that authorized the request:
 * `profiles.reportFor(req)` opens the session the request's profile cookie names (the one the gateway policy checked,
 * `profiles.current`), only when it belongs to the request's `Remote-User`. The Caddy snippet lets that cookie reach
 * /api/ext/biz/* for exactly this. Never the user's "latest" session: several profiles of one web user could be
 * several identities. A request with `Remote-User` whose session cannot be resolved (no cookie, another user's, ended,
 * Biz unreadable) gets an empty scope, never `null`.
 */
function viewerScope({env = process.env, profiles} = {}) {
  return async function viewer(req) {
    if (!env.FYSO_BIZ_ACCESS_ORGANIZATION || env.FYSO_BIZ_ACCESS_PROJECT) return null;
    const user = req.headers?.['remote-user'];
    if (typeof user !== 'string' || !user) return null;
    try {
      const report = await profiles.reportFor(req);
      return report ? scopeOf(report) : NOTHING();
    } catch { return NOTHING(); }
  };
}

module.exports = {viewerScope, scopeOf, writable};
