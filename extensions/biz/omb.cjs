// The openmausbot CLI as a program and its arguments. Elsewhere it is the command on PATH. On
// native Windows that command is a .cmd shim, which Node starts only through a shell, so its Node
// entry runs directly, as the framework's own Windows stack does (windows-stack.cjs).
const path = require('node:path');
const {execFileSync} = require('node:child_process');

let entry;
function omb(args, {platform = process.platform, where = () => execFileSync('mise', ['where', 'npm:openmausbot'], {encoding: 'utf8', windowsHide: true}).trim()} = {}) {
  if (platform !== 'win32') return ['openmausbot', args];
  entry ??= path.join(where(), 'node_modules', 'openmausbot', 'cli.js');
  return [process.execPath, [entry, ...args]];
}

/**
 * Run the CLI to its end and return its stdout. The framework's omb-cli.cjs where it has one: on
 * native Windows the pinned CLI aborts in libuv's shutdown after writing its answer, and that
 * helper reads such a run by its answer. Older frameworks: the CLI as it is.
 */
function ombExec(args, {timeout, root = process.cwd(), exists = require('node:fs').existsSync} = {}) {
  const helper = path.join(root, 'framework', 'scripts', 'omb-cli.cjs');
  if (exists(helper)) return require(helper).ombExec(args, {timeout});
  const [command, argv] = omb(args);
  return execFileSync(command, argv, {encoding: 'utf8', timeout, windowsHide: true});
}

module.exports = {omb, ombExec};
