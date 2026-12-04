// What lets the extension run on a framework without Bash (native Windows): Node hooks, a Node
// readiness check and the openmausbot CLI without its .cmd shim. Linux and macOS behave as before.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {targets, ready} = require('../extensions/biz/ready.cjs');
const {doctor} = require('../extensions/biz/doctor.cjs');
const {omb} = require('../extensions/biz/omb.cjs');

test('readiness: the login port, plus the panel API on its socket or on authenticated loopback', async () => {
  assert.deepEqual(targets({FYSO_EXT_BIZ_PORT: '6110'}), [{host: '127.0.0.1', port: 6110, path: '/health'}]);
  assert.deepEqual(targets({FYSO_EXT_BIZ_PORT: '6110', FYSO_EXT_SOCKET: '/run/x.sock'})[1], {socketPath: '/run/x.sock', path: '/health'});
  assert.deepEqual(targets({FYSO_EXT_BIZ_PORT: '6110', FYSO_EXT_LISTEN: '127.0.0.1:51234', FYSO_EXT_SOCKET: '/run/x.sock'})[1], {host: '127.0.0.1', port: 51234, path: '/health'});
  const asked = [];
  assert.equal(await ready({FYSO_EXT_BIZ_PORT: '6110', FYSO_EXT_LISTEN: '127.0.0.1:51234'}, async t => (asked.push(t.port), true)), true);
  assert.deepEqual(asked, [6110, 51234]);
  assert.equal(await ready({FYSO_EXT_BIZ_PORT: '6110', FYSO_EXT_LISTEN: '127.0.0.1:51234'}, async t => t.port === 6110), false);
});

test('doctor: not connected is not a failure; a connected project must pass the MCP check', () => {
  const said = [];
  const runs = answers => {
    const calls = [];
    return {calls, run: args => (calls.push(args.join(' ')), answers[args[1]] ?? {status: 0, stdout: ''})};
  };
  let r = runs({status: {status: 0, stdout: '{"connected":false}'}});
  assert.equal(doctor({env: {}, run: r.run, say: line => said.push(line)}), 0);
  assert.deepEqual(r.calls, ['extensions/biz/biz.cjs status']);
  assert.match(said.pop(), /not connected yet/);
  r = runs({status: {status: 0, stdout: '{"connected":true}'}, check: {status: 4}});
  assert.equal(doctor({env: {}, run: r.run, say: line => said.push(line)}), 4);
  r = runs({status: {status: 0, stdout: '{"connected":true}'}, check: {status: 0}});
  assert.equal(doctor({env: {FYSO_PUBLICATION_SERVICE: 'https://p.example.test'}, run: r.run, say: line => said.push(line)}), 0);
  assert.deepEqual(r.calls, ['extensions/biz/publication.cjs doctor', 'extensions/biz/biz.cjs status', 'extensions/biz/biz.cjs check']);
  assert.match(said.pop(), /authenticated/);
  // A failed publication check fails at once; an unreadable or failed status reads as not connected.
  r = runs({doctor: {status: 2}});
  assert.equal(doctor({env: {FYSO_PUBLICATION_SERVICE: 'https://p.example.test'}, run: r.run, say: line => said.push(line)}), 2);
  assert.deepEqual(r.calls, ['extensions/biz/publication.cjs doctor']);
  r = runs({status: {status: 0, stdout: 'not json'}});
  assert.equal(doctor({env: {}, run: r.run, say: line => said.push(line)}), 0);
  r = runs({status: {status: 1, stdout: '{"connected":true}'}});
  assert.equal(doctor({env: {}, run: r.run, say: line => said.push(line)}), 0);
  assert.match(said.pop(), /not connected yet/);
  r = runs({status: {status: 0, stdout: '{"connected":true}'}, check: {status: null}});
  assert.equal(doctor({env: {}, run: r.run, say: line => said.push(line)}), 1);
});

test('openmausbot: the command on PATH, or its Node entry on native Windows', () => {
  assert.deepEqual(omb(['bots', '--json'], {platform: 'linux'}), ['openmausbot', ['bots', '--json']]);
  const [command, args] = omb(['bots', '--json'], {platform: 'win32', where: () => 'C:/mise/installs/npm-openmausbot/0.1.141'});
  assert.equal(command, process.execPath);
  assert.match(args[0].split('\\').join('/'), /npm-openmausbot\/0\.1\.141\/node_modules\/openmausbot\/cli\.js$/);
  assert.deepEqual(args.slice(1), ['bots', '--json']);
});

test('openmausbot runs through the framework helper where it has one', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {ombExec} = require('../extensions/biz/omb.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-omb-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, 'framework', 'scripts'), {recursive: true});
  fs.writeFileSync(path.join(root, 'framework', 'scripts', 'omb-cli.cjs'), 'module.exports={ombExec:(args,options)=>JSON.stringify({args,options})};');
  assert.deepEqual(JSON.parse(ombExec(['models', '--json'], {timeout: 5, root})), {args: ['models', '--json'], options: {timeout: 5}});
});

test('workflow steps start the same way on every system: no Bash, the project root from the workflow file', () => {
  const fs = require('node:fs'), path = require('node:path');
  const dir = path.join(__dirname, '..', 'project', 'workflows');
  const files = fs.readdirSync(dir);
  const yaml = require('../extensions/biz/team.cjs').yamlModule();
  assert.ok(files.length >= 8);
  for (const name of files) {
    const workflow = yaml.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    // Dagu resolves a relative working_dir from the workflow file, on every system; native Windows
    // does not expand ${FYSO_ROOT} there.
    assert.equal(workflow.working_dir, '../..', name);
    for (const {command, run} of workflow.steps) {
      assert.doesNotMatch(command ?? run, /\.sh\b/, `${name}: native Windows has no Bash`);
      if (!command) continue;
      assert.match(command, /^mise exec -- node framework\/scripts\/extensions\.cjs run biz -- node extensions\/biz\/[a-z-]+\.cjs\b/, name);
      assert.ok(workflow.env?.some(v => v.MISE_SOPS_AGE_KEY_FILE === '${FYSO_COMPOSIO_AGE_KEY_FILE}'), name);
    }
  }
});
