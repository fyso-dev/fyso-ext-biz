// Whose connection this environment has. The panel shows and writes shared context for the signed-in person only while the
// environment is connected as that same person, so nothing is read or written under a name that is not theirs.
const biz = require('./biz.cjs');

/**
 * `use` this environment's Biz as `subject`. Biz itself says whose connection it is (`identidad`): another person's, or one to
 * another organization, or nobody's is refused, and a Biz without that tool cannot be checked.
 */
async function asOwner({env, transport = fetch}, subject, use) {
  // A subject of its own: an identity with no person (`sub: null`) must never equal it.
  if (!subject) throw Error('person_unknown');
  const {token, oauth} = await biz.token(env, {transport});
  const mcp = biz.client(env.FYSO_BIZ_URL || '', token, transport, {oauth});
  await mcp.initialize();
  if (!(await mcp.tools()).some(tool => tool.name === 'identidad')) throw Error('identity_check_unavailable');
  const identity = await mcp.call('identidad');
  const organization = typeof identity?.organizacion === 'string' ? identity.organizacion : identity?.organizacion?.slug;
  if (identity.sub !== subject || organization !== env.FYSO_BIZ_ACCESS_ORGANIZATION) throw Error('environment_of_another');
  return use(mcp);
}

module.exports = {asOwner};
