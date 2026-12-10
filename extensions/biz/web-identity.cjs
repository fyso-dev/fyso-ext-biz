// One authority per environment (D115). Biz-managed access (an organization is set, without panel
// publication, which keeps Tinyauth and its own provider) runs with `FYSO_AUTH_MODE=managed`: the
// extension's own session decides every browser request (`GET /session/check`, profile-session.cjs)
// and names the person by their Biz subject (`Remote-User`) with their organization in
// `Remote-Groups`. Tinyauth is never asked; were a request to carry a local user (no groups) anyway,
// groups are what tells the two apart. The policy and the panel sessions share this one answer.

/** Whether this environment accepts only people signed in with Fyso Business. */
const bizManaged = env => Boolean(env.FYSO_BIZ_ACCESS_ORGANIZATION) && !env.FYSO_PUBLICATION_SERVICE;

const text = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;

/**
 * The Biz person behind a gateway request, or null: a non-empty `Remote-User` and this environment's
 * organization among the comma-separated `Remote-Groups`. The gateway strips client-sent copies of these
 * headers, so they are the login's own. `email` and `name` are the person's own, only when Biz sent them.
 */
function bizIdentity(env, headers) {
  if (!bizManaged(env)) return null;
  const subject = headers['remote-user'];
  if (typeof subject !== 'string' || !subject) return null;
  const groups = String(headers['remote-groups'] ?? '').split(',').map(group => group.trim());
  if (!groups.includes(env.FYSO_BIZ_ACCESS_ORGANIZATION)) return null;
  return {subject, email: text(headers['remote-email']), name: text(headers['remote-name'])};
}

// The extension's own sign-in routes that a person without a session needs, on the panel host: the only
// requests `/session/check` lets through without a person (`X-Fyso-Session-Public: biz`), and the only ones the
// policy then accepts without `Remote-User`. Never setup, mcp-token, feedback or bot-model.
const PUBLIC_SIGN_IN = new Set([
  'GET /extensions/biz/sign-in',
  'GET /extensions/biz/oauth/callback',
  'GET /api/ext/biz/profile/sign-in',
  'GET /api/ext/biz/profile/login',
  'POST /api/ext/biz/profile/login',
  'POST /api/ext/biz/profile/switch-account',
  'POST /api/ext/biz/profile/handoff',
  'POST /api/ext/biz/profile/handoff/claim',
  'GET /api/ext/biz/profile/status',
]);
const publicSignIn = (method, path) => PUBLIC_SIGN_IN.has(`${method} ${path}`);

module.exports = {bizManaged, bizIdentity, publicSignIn};
