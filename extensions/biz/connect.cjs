// The connection hook (framework connect-extensions): Node, so native Windows, which has no Bash,
// runs it as Linux and macOS do. connect.sh calls it on frameworks that run Bash hooks.
const {spawnSync} = require('node:child_process');

/**
 * What the hook runs, in order. `required`: a failure fails the hook.
 * - Biz-managed access: the web login signs people in with Fyso Business. It needs no Biz
 *   connection, so it runs first; a failure is reported (until it is set up nobody can sign in to this Biz-managed environment).
 * - The Biz Partner bot.
 * - The Biz project's people into the people directory, whenever a people project is configured
 *   (`biz_people_project`, or managed access). It uses the project's own Biz connection, not
 *   managed access. It runs first so a failed team apply does not hold it back, and it is not
 *   fatal: a failed sync changes nothing, records its error and is retried by the hourly
 *   ext-biz-people-sync workflow.
 * - Biz-managed access: deliver the teams Biz configured for this project.
 */
function steps(env = process.env) {
  return [
    ...(env.FYSO_BIZ_ACCESS_ORGANIZATION ? [{script: 'extensions/biz/web-login.cjs', required: false}] : []),
    {script: 'extensions/biz/bot.cjs', required: true},
    ...(env.FYSO_BIZ_PEOPLE_PROJECT || env.FYSO_BIZ_ACCESS_PROJECT ? [{script: 'extensions/biz/people-sync.cjs', required: false}] : []),
    ...(env.FYSO_BIZ_ACCESS_ORGANIZATION ? [{script: 'extensions/biz/managed-teams.cjs', required: true}] : []),
  ];
}

/** Run the steps; the exit code of the first required one that fails, else 0. */
function connect({env = process.env, run = script => spawnSync(process.execPath, [script], {stdio: 'inherit', env}).status} = {}) {
  for (const {script, required} of steps(env)) {
    const status = run(script);
    if (status !== 0 && required) return status || 1;
  }
  return 0;
}

module.exports = {steps, connect};
if (require.main === module) process.exitCode = connect();
