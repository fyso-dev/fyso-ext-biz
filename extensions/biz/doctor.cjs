// The extension's check (framework doctor): Node, so native Windows runs it as Linux and macOS do.
// doctor.sh calls it on frameworks that run Bash checks.
const fs = require('node:fs'), path = require('node:path');
const {spawnSync} = require('node:child_process');
const {listNames} = require('./read-state.cjs'), {CONTEXT_MAX_AGE} = require('./mcp-proxy.cjs');

const node = (args, options = {}) => spawnSync(process.execPath, args, {encoding: 'utf8', ...options});

/** Delete the notes earlier versions copied to disk (biz:context-sync), and starting contexts too old to serve (auth.cjs `keepStart`). */
function sweepContexts(dir) {
  for (const grant of listNames(dir)) {
    const folder = path.join(dir, grant), kept = fs.statSync(path.join(folder, 'start.json'), {throwIfNoEntry: false});
    if (!kept || Date.now() - kept.mtimeMs > CONTEXT_MAX_AGE) { fs.rmSync(folder, {recursive: true, force: true}); continue; }
    for (const name of listNames(folder)) if (name !== 'start.json') fs.rmSync(path.join(folder, name), {recursive: true, force: true});
  }
}

function doctor({env = process.env, run = node, say = line => console.log(line)} = {}) {
  if (env.FYSO_DATA) sweepContexts(path.join(env.FYSO_DATA, 'ext', 'biz', 'context'));
  if (env.FYSO_PUBLICATION_SERVICE) {
    const publication = run(['extensions/biz/publication.cjs', 'doctor'], {stdio: 'inherit'});
    if (publication.status !== 0) return publication.status || 1;
  }
  if (env.FYSO_MCP_RELAY_SERVICE) {
    const relay = run(['extensions/biz/mcp-relay.cjs', 'doctor'], {stdio: 'inherit'});
    if (relay.status !== 0) return relay.status || 1;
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
