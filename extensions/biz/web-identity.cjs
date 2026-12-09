// One authentication mode per environment. Biz-managed access (an organization is set, without panel
// publication, which declares its own provider) is the only way in: the web login's Fyso Business
// provider names the person by their Biz subject (`Remote-User`) and puts their organization in
// `Remote-Groups` (web-login.cjs, tinyauth.providers.yaml). A local Tinyauth user has no groups, so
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

module.exports = {bizManaged, bizIdentity};
