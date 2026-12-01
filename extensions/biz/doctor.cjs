// The extension's check (framework doctor): Node, so native Windows runs it as Linux and macOS do.
// doctor.sh calls it on frameworks that run Bash checks.
const {spawnSync} = require('node:child_process');

const node = (args, options = {}) => spawnSync(process.execPath, args, {encoding: 'utf8', ...options});

function doctor({env = process.env, run = node, say = line => console.log(line)} = {}) {
  if (env.FYSO_PUBLICATION_SERVICE) {
    const publication = run(['extensions/biz/publication.cjs', 'doctor'], {stdio: 'inherit'});
    if (publication.status !== 0) return publication.status || 1;
  }
  const status = run(['extensions/biz/biz.cjs', 'status'], {stdio: ['ignore', 'pipe', 'inherit']});
  let connected = false;
  try { connected = JSON.parse(status.stdout).connected === true; } catch { /* not connected */ }
  if (status.status !== 0 || !connected) {
    say('Fyso Biz: not connected yet (panel → Fyso Biz → Connect)');
    return 0;
  }
  const check = run(['extensions/biz/biz.cjs', 'check'], {stdio: ['ignore', 'ignore', 'inherit']});
  if (check.status !== 0) return check.status || 1;
  say('Fyso Biz MCP: authenticated and context available');
  return 0;
}

module.exports = {doctor};
if (require.main === module) process.exitCode = doctor();
