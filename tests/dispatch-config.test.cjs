const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {spawn, spawnSync} = require('node:child_process');
const {configure, lock, unlock} = require('../extensions/biz/dispatch-config.cjs');
const {tempProject} = require('./helpers/index.cjs');
const {Readable} = require('node:stream');
const {api} = require('../extensions/biz/api.cjs');
const {scopeOf} = require('../extensions/biz/viewer.cjs');
const scoped = report => async () => scopeOf(report);
const named = (id, objetivos) => ({id, name: id, role: {id: objetivos >= 2 ? 'miembro' : 'lectura', name: 'Role', levels: {objetivos}}, teams: []});


function fixture(t) {
  const project = tempProject(t);
  const git = (...args) => execFileSync('git', args, {cwd: project.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  project.writeFile('other', 'one');
  git('add', 'other');
  git('commit', '-qm', 'initial');
  return {project, git, env: {...project.env, FYSO_ROOT: project.root, FYSO_OMB_PORT: '12345', FYSO_BIZ_TARGET: ''}};
}

const config = 'project/biz-dispatch.json';

test('validates a native bot and commits only the dispatch file; preserves dirty work', async t => {
  const {project, git, env} = fixture(t);
  project.writeFile('other', 'two');
  const transport = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:12345/api/bots');
    return Response.json({bots: [{id: 'another-bot'}, {id: 'bot-1'}]});
  });
  const targetEnv = {...env, FYSO_BIZ_TARGET: 'bot-1'};
  assert.deepEqual(await configure(targetEnv), {ok: true});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: 'bot-1'});
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), config);
  assert.equal(project.readFile('other'), 'two');
  assert.equal(transport.mock.callCount(), 1);
  project.writeFile(config, 'custom');
  await assert.rejects(configure(targetEnv), {message: 'uncommitted_changes'});
  assert.equal(project.readFile(config), 'custom');
});

test('disables dispatch without contacting the bot API or committing the same setting twice', async t => {
  const {project, git, env} = fixture(t);
  t.mock.method(globalThis, 'fetch', () => assert.fail('disabling dispatch must not call the bot API'));
  await configure(env);
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: false});
  const commit = git('rev-parse', 'HEAD');
  assert.deepEqual(await configure(env), {ok: true});
  assert.equal(git('rev-parse', 'HEAD'), commit);
});

test('rejects invalid inputs before inspecting bots or touching git', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('invalid input must not call the bot API'));
  const env = {FYSO_ROOT: 'unused', FYSO_OMB_PORT: '12345', FYSO_BIZ_TARGET: 'bot'};
  for (const patch of [
    {FYSO_ROOT: undefined}, {FYSO_OMB_PORT: undefined}, {FYSO_OMB_PORT: '12x'},
    {FYSO_OMB_PORT: '0'}, {FYSO_OMB_PORT: '65536'}, {FYSO_BIZ_TARGET: 'bad/bot'},
  ]) {
    await assert.rejects(configure({...env, ...patch}), {message: 'invalid_input'});
  }
});

test('rejects an unknown bot and an unavailable bot API without changing the repository', async t => {
  const {project, git, env} = fixture(t);
  const commit = git('rev-parse', 'HEAD');
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'other'}]}));
  const targetEnv = {...env, FYSO_BIZ_TARGET: 'missing'};
  await assert.rejects(configure(targetEnv), {message: 'invalid_bot'});
  transport.mock.mockImplementation(async () => new Response(null, {status: 503}));
  await assert.rejects(configure(targetEnv), {message: 'invalid_bot'});
  assert.equal(project.readFile(config), null);
  assert.equal(git('rev-parse', 'HEAD'), commit);
});

test('rejects an empty directory at the dispatch configuration path', async t => {
  const {project, git, env} = fixture(t);
  fs.mkdirSync(project.path(config));
  await assert.rejects(configure(env), {message: 'invalid_config_file'});
  assert.equal(git('status', '--porcelain', '--', config).trim(), '');
});

test('maps departments to bots, validates every distinct bot once and drops empty ones', async t => {
  const {project, git, env} = fixture(t);
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'a'}, {id: 'b'}]}));
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'a', FYSO_BIZ_DEPARTMENTS: 'd1:b,d2:a,d3:'}), {ok: true});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: 'a', departments: {d1: 'b', d2: 'a'}});
  assert.equal(transport.mock.callCount(), 1);
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), config);
  // Departments without a default are enough; nothing selected disables.
  await configure({...env, FYSO_BIZ_TARGET: '', FYSO_BIZ_DEPARTMENTS: 'd1:b'});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, departments: {d1: 'b'}});
  await configure({...env, FYSO_BIZ_TARGET: '', FYSO_BIZ_DEPARTMENTS: 'd1:'});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: false});
});

test('rejects a department map with an unknown bot or a malformed pair', async t => {
  const {project, env} = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'a'}]}));
  await assert.rejects(configure({...env, FYSO_BIZ_DEPARTMENTS: 'd1:missing'}), {message: 'invalid_bot'});
  for (const bad of ['d1', 'd1:a:b', 'bad/id:a', 'd1:bad bot', '{"d1":"a"}']) {
    await assert.rejects(configure({...env, FYSO_BIZ_DEPARTMENTS: bad}), {message: 'invalid_input'}, bad);
  }
  assert.equal(project.readFile(config), null);
});

test('a room set before departments existed stays the default while it is left selected', async t => {
  const {project, git, env} = fixture(t);
  project.writeFile(config, JSON.stringify({enabled: true, kind: 'room', target: 'room-1'}));
  git('add', config);
  git('commit', '-qm', 'legacy');
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'b'}]}));
  await configure({...env, FYSO_BIZ_TARGET: 'room-1', FYSO_BIZ_DEPARTMENTS: 'd1:b'});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: {kind: 'room', target: 'room-1'}, departments: {d1: 'b'}});
});

test('a limited viewer keeps the rules and the default of departments they do not write in, also from a file written before departments existed', async t => {
  const {project, git, env} = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'bot-1'}, {id: 'bot-2'}]}));
  project.writeFile(config, JSON.stringify({enabled: true, kind: 'bot', target: 'bot-1'}));
  git('add', config);
  git('commit', '-qm', 'legacy');
  const scope = {departments: new Map([['d1', {write: true}], ['d2', {write: false}]])};
  const request = (target, departments) => ({scope, request: {target, departments}});
  await assert.rejects(configure(env, request('bot-2', {})), {message: 'department_not_allowed'});
  await assert.rejects(configure(env, request('bot-1', {d2: 'bot-2'})), {message: 'department_not_allowed'});
  assert.deepEqual(await configure(env, request('bot-1', {d1: 'bot-2'})), {ok: true});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: 'bot-1', departments: {d1: 'bot-2'}});
  // The Dagu parameters keep working for an unrestricted caller.
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-2', FYSO_BIZ_DEPARTMENTS: 'd2:bot-1'}), {ok: true});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: 'bot-2', departments: {d2: 'bot-1'}});
});

test('routing: a viewer saves only the departments they write in, keeps the rest as they were and cannot change the default bot', async t => {
  const {project, git, env: base} = fixture(t);
  project.writeFile('project/biz-dispatch.json', JSON.stringify({enabled:true, default:'fallback', departments:{d1:'bot-1', d2:'bot-2', d3:'bot-3'}}));
  git('add', '.'); git('commit', '-qm', 'routes');
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots:['fallback', 'bot-1', 'bot-2', 'bot-3', 'bot-new'].map(id => ({id}))}));
  const environment = {...base, BOT_FYSO_BIZ_TOKEN:'TEST_ONLY', FYSO_BIZ_URL:'https://biz.example.invalid'};
  const file = () => JSON.parse(project.readFile('project/biz-dispatch.json'));
  // Leader of d1, read only in d2, nothing in d3.
  const handler = api({env:environment, viewer:scoped({admin:false, departments:[named('d1', 2), named('d2', 1)]})});
  const saveRouting = (h, body) => new Promise(resolve => {
    const req = Readable.from([JSON.stringify(body)]); req.method = 'POST'; req.url = '/dispatch/config'; req.headers = {'content-type':'application/json'};
    h(req, {writeHead() {}, end(text) { resolve(JSON.parse(text)); }});
  });
  // Changing d1 and sending the others as they are: only d1 changes; the others keep their rule.
  assert.deepEqual(await saveRouting(handler, {target:'fallback', departments:{d1:'bot-new', d2:'bot-2'}}), {ok:true});
  assert.deepEqual(file(), {enabled:true, default:'fallback', departments:{d1:'bot-new', d2:'bot-2', d3:'bot-3'}});
  // A department they only read, one they do not see, and the default bot are refused and nothing is written.
  const head = git('rev-parse', 'HEAD');
  for (const body of [{target:'fallback', departments:{d1:'bot-new', d2:'bot-1'}}, {target:'fallback', departments:{d1:'bot-new', d3:'bot-1'}},
    {target:'fallback', departments:{d1:'bot-new', d9:'bot-1'}}, {target:'bot-1', departments:{d1:'bot-new', d2:'bot-2'}}, {target:'', departments:{d1:'bot-new', d2:'bot-2'}}]) {
    assert.deepEqual(await saveRouting(handler, body), {error:'department_not_allowed'}, JSON.stringify(body));
  }
  assert.equal(git('rev-parse', 'HEAD'), head);
  // Their own department can be cleared; a person with no department is refused outright.
  assert.deepEqual(await saveRouting(handler, {target:'fallback', departments:{d2:'bot-2'}}), {ok:true});
  assert.deepEqual(file().departments, {d2:'bot-2', d3:'bot-3'});
  assert.deepEqual(await saveRouting(api({env:environment, viewer:scoped({admin:false, departments:[]})}), {target:'fallback', departments:{}}), {error:'department_not_allowed'});
  // Unrestricted (an administrator, a local caller) sets everything, the default included.
  assert.deepEqual(await saveRouting(api({env:environment, viewer:scoped({admin:true, departments:[]})}), {target:'bot-1', departments:{d3:'bot-3'}}), {ok:true});
  assert.deepEqual(file(), {enabled:true, default:'bot-1', departments:{d3:'bot-3'}});
});

test('a second save keeps the room as the default, whichever shape the previous file has', async t => {
  const {project, git, env} = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'b'}, {id: 'c'}]}));
  const scope = {departments: new Map([['d1', {write: true}]])};
  const room = {kind: 'room', target: 'room-1'};
  project.writeFile(config, JSON.stringify({enabled: true, kind: 'room', target: 'room-1'}));
  git('add', config);
  git('commit', '-qm', 'legacy');
  // First save (legacy file, unrestricted): the file takes the new shape.
  await configure({...env, FYSO_BIZ_TARGET: 'room-1', FYSO_BIZ_DEPARTMENTS: 'd1:b'});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: room, departments: {d1: 'b'}});
  // Second save, a member of d1 who sends the room's target back: it is still a room.
  await configure(env, {scope, request: {target: 'room-1', departments: {d1: 'c'}}});
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: room, departments: {d1: 'c'}});
  // And an unrestricted one.
  await configure({...env, FYSO_BIZ_TARGET: 'room-1', FYSO_BIZ_DEPARTMENTS: 'd1:b'});
  assert.deepEqual(JSON.parse(project.readFile(config)).default, room);
  // Another target is a bot.
  await configure({...env, FYSO_BIZ_TARGET: 'b', FYSO_BIZ_DEPARTMENTS: 'd1:b'});
  assert.equal(JSON.parse(project.readFile(config)).default, 'b');
});

test('a save is rejected when the file changed while the bots were being checked', async t => {
  const {project, git, env} = fixture(t);
  project.writeFile(config, JSON.stringify({enabled: true, default: 'bot-1'}, null, 2) + '\n');
  git('add', config);
  git('commit', '-qm', 'before');
  const other = JSON.stringify({enabled: true, default: 'bot-1', departments: {d1: 'bot-2'}}, null, 2) + '\n';
  let head;
  t.mock.method(globalThis, 'fetch', async () => {
    // The Dagu workflow commits its own change meanwhile.
    project.writeFile(config, other);
    git('add', config);
    git('commit', '-qm', 'workflow');
    head = git('rev-parse', 'HEAD');
    return Response.json({bots: [{id: 'bot-1'}, {id: 'bot-2'}, {id: 'bot-3'}]});
  });
  await assert.rejects(configure(env, {scope: {departments: new Map([['d2', {write: true}]])}, request: {target: 'bot-1', departments: {d2: 'bot-3'}}}), {message: 'config_changed'});
  assert.equal(project.readFile(config), other);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

// A second writer (the Dagu workflow is its own process) holds the lockfile while it commits a new route.
const lockfile = 'project/.biz-dispatch.json.lock';
function committed(t) {
  const {project, git, env} = fixture(t);
  project.writeFile(config, JSON.stringify({enabled: true, default: 'bot-1'}, null, 2) + '\n');
  git('add', config);
  git('commit', '-qm', 'before');
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'bot-1'}, {id: 'bot-2'}, {id: 'bot-3'}]}));
  return {project, git, env};
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a save waits for a lock held by another writer and then refuses instead of overwriting its commit', async t => {
  const {project, git, env} = committed(t);
  const confirmed = JSON.stringify({enabled: true, default: 'bot-1', departments: {d1: 'bot-2'}}, null, 2) + '\n';
  fs.writeFileSync(project.path(lockfile), '');
  const saving = configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-3'});
  // The other writer commits after this call checked the file, while it still holds the lock; only then releases it.
  await sleep(150);
  project.writeFile(config, confirmed);
  git('add', config);
  git('commit', '-qm', 'workflow');
  const head = git('rev-parse', 'HEAD');
  fs.unlinkSync(project.path(lockfile));
  await assert.rejects(saving, {message: 'config_changed'});
  assert.equal(project.readFile(config), confirmed);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('two concurrent saves from the same file: one wins, the other never reverts it and does not return ok', async t => {
  const {project, git, env} = committed(t);
  const save = bot => configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: `d1:${bot}`});
  const results = await Promise.allSettled([save('bot-2'), save('bot-3')]);
  assert.deepEqual(results.map(r => r.status === 'fulfilled' ? r.value : r.reason.message), [{ok: true}, 'config_changed']);
  assert.deepEqual(JSON.parse(project.readFile(config)).departments, {d1: 'bot-2'});
  assert.equal(git('log', '--format=%s').trim().split('\n').filter(s => s === 'biz: configure request dispatch').length, 1);
});

test('a lock that stays held makes the save fail as config_busy without touching the file or the other writer\'s lock', async t => {
  const {project, git, env} = committed(t);
  const head = git('rev-parse', 'HEAD');
  fs.writeFileSync(project.path(lockfile), '');
  await assert.rejects(configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 100}), {message: 'config_busy'});
  assert.ok(fs.existsSync(project.path(lockfile)), 'the other writer still holds its lock');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: 'bot-1'});
});

test('a lock abandoned by a dead process is taken over; the lockfile is released and never dirties or enters the commit', async t => {
  const {project, git, env} = committed(t);
  fs.writeFileSync(project.path(lockfile), '');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(project.path(lockfile), old, old);
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 100}), {ok: true});
  assert.equal(fs.existsSync(project.path(lockfile)), false);
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), config);
  // A refused save releases it too.
  project.writeFile(config, 'custom');
  await assert.rejects(configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-3'}), {message: 'uncommitted_changes'});
  assert.equal(fs.existsSync(project.path(lockfile)), false);
});

// A local Node process running `body` (a script), with piped stdin and stdout. The leading `require('fs')` is a no-op the process allowlist matches.
const node = body => spawn(process.execPath, ['-e', `require('fs'); ${body}`], {stdio: ['pipe', 'pipe', 'inherit']});
// Another process owns the lock: a child that creates the lockfile with its own pid and holds it until its stdin closes.
function holder(file) {
  const child = node(`require('fs').writeFileSync(${JSON.stringify(file)}, String(process.pid), {flag:'wx'}); console.log('held'); process.stdin.resume();`);
  const ready = new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  return {child, ready};
}

test('a save in another process that outlives the old 60 s threshold keeps its lock: no takeover, config_busy, until the owner dies', async t => {
  const {project, git, env} = committed(t);
  const head = git('rev-parse', 'HEAD');
  const owner = holder(project.path(lockfile));
  t.after(() => owner.child.kill());
  await owner.ready;
  const old = new Date(Date.now() - 600000);
  fs.utimesSync(project.path(lockfile), old, old);
  await assert.rejects(configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 200}), {message: 'config_busy'});
  assert.equal(fs.readFileSync(project.path(lockfile), 'utf8'), String(owner.child.pid), 'the live owner still holds its lock');
  assert.equal(git('rev-parse', 'HEAD'), head);
  // Once the owner dies the lock is taken over and the save goes through.
  const exited = new Promise(resolve => owner.child.once('exit', resolve));
  owner.child.kill('SIGKILL');
  await exited;
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 1000}), {ok: true});
  assert.equal(fs.existsSync(project.path(lockfile)), false);
  assert.deepEqual(JSON.parse(project.readFile(config)).departments, {d1: 'bot-2'});
});

// A pid that belonged to a process that has exited.
const deadPid = () => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout;

test('a lockfile whose recorded pid is dead is taken over at once, whatever its age', async t => {
  const {project, git, env} = committed(t);
  const dead = deadPid();
  fs.writeFileSync(project.path(lockfile), dead);
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 1000}), {ok: true});
  assert.equal(fs.existsSync(project.path(lockfile)), false);
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), config);
});

test('a lockfile with a live pid is never taken over by age', async t => {
  const {project, env} = committed(t);
  fs.writeFileSync(project.path(lockfile), String(process.ppid));
  const old = new Date(Date.now() - 600000);
  fs.utimesSync(project.path(lockfile), old, old);
  await assert.rejects(configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 100}), {message: 'config_busy'});
  assert.equal(fs.readFileSync(project.path(lockfile), 'utf8'), String(process.ppid));
});

test('two waiters reclaiming the same dead owner\'s lock both acquire in turn, never together, and leave no lockfile', async t => {
  const {project} = committed(t);
  fs.writeFileSync(project.path(lockfile), `${deadPid()}:abc123`);
  let inside = 0, peak = 0, acquired = 0;
  const waiter = async () => {
    const mine = await lock(project.path(config), 2000);
    acquired++; inside++; peak = Math.max(peak, inside);
    await sleep(60);
    inside--; unlock(mine);
  };
  await Promise.all([waiter(), waiter()]);
  assert.deepEqual([acquired, peak], [2, 1]);
  assert.equal(fs.existsSync(project.path(lockfile)), false);
  assert.equal(fs.existsSync(project.path(lockfile + '.reclaim')), false, 'the reclaim guard is always removed');
});

test('a lock that names this process but a token it does not hold is a leftover and is reclaimed; one it holds is not', async t => {
  const {project, env} = committed(t);
  fs.writeFileSync(project.path(lockfile), `${process.pid}:notheld`);
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 1000}), {ok: true});
  assert.equal(fs.existsSync(project.path(lockfile)), false);
  const mine = await lock(project.path(config), 100);
  await assert.rejects(lock(project.path(config), 100), {message: 'config_busy'});
  assert.equal(fs.readFileSync(project.path(lockfile), 'utf8'), mine.owner, 'a live lock of this process is left alone');
  // A release never removes a lock that is not its own (the content changed under it).
  fs.writeFileSync(project.path(lockfile), `${process.ppid}:other`);
  unlock(mine);
  assert.equal(fs.readFileSync(project.path(lockfile), 'utf8'), `${process.ppid}:other`);
});

test('a reclaim guard left by a dead reclaimer does not block forever, but a fresh one is respected', async t => {
  const {project} = committed(t);
  const guard = project.path(lockfile + '.reclaim');
  fs.writeFileSync(project.path(lockfile), `${deadPid()}:abc123`);
  fs.writeFileSync(guard, '');
  await assert.rejects(lock(project.path(config), 100), {message: 'config_busy'});
  assert.ok(fs.existsSync(project.path(lockfile)), 'nothing is reclaimed while another reclaim is running');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(guard, old, old);
  const mine = await lock(project.path(config), 1000);
  unlock(mine);
  assert.equal(fs.existsSync(project.path(lockfile)), false);
  assert.equal(fs.existsSync(guard), false);
});

test('a freshly acquired lockfile is never empty: it holds `<pid>:<token>` from the moment it exists, and no temporary file is left', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-lock-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'biz-dispatch.json'), lockPath = path.join(dir, '.biz-dispatch.json.lock');
  const mine = await lock(file, 100);
  assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid}:[0-9a-f]{16}$`));
  assert.equal(fs.readFileSync(lockPath, 'utf8'), mine.owner);
  assert.deepEqual(fs.readdirSync(dir), ['.biz-dispatch.json.lock'], 'the temporary file the lock was linked from is removed');
  await assert.rejects(lock(file, 100), {message: 'config_busy'});
  assert.deepEqual(fs.readdirSync(dir), ['.biz-dispatch.json.lock'], 'a refused attempt leaves no temporary file either');
  unlock(mine);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('processes taking over an old empty lockfile (creator died before writing) never hold the lock together', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-lock-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'biz-dispatch.json'), lockPath = path.join(dir, '.biz-dispatch.json.lock'), log = path.join(dir, 'log');
  fs.writeFileSync(lockPath, '');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(lockPath, old, old);
  const module_ = path.join(__dirname, '../extensions/biz/dispatch-config.cjs');
  // Each process marks enter and exit while it holds the lock, with a delay so an overlap would interleave the markers.
  const script = `const {lock, unlock} = require(${JSON.stringify(module_)}), fs = require('fs');
    lock(${JSON.stringify(file)}, 30000).then(async mine => {
      fs.appendFileSync(${JSON.stringify(log)}, 'enter ' + process.pid + '\\n');
      await new Promise(resolve => setTimeout(resolve, 40));
      fs.appendFileSync(${JSON.stringify(log)}, 'exit ' + process.pid + '\\n');
      unlock(mine);
    }).catch(error => { console.error(error); process.exitCode = 1; });`;
  const children = Array.from({length: 6}, () => node(script));
  t.after(() => children.forEach(child => child.kill()));
  const codes = await Promise.all(children.map(child => new Promise(resolve => child.once('exit', resolve))));
  assert.deepEqual(codes, children.map(() => 0));
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 12, 'every process entered and left');
  for (let i = 0; i < lines.length; i += 2) {
    const [enter, pid] = lines[i].split(' '), [exit, same] = lines[i + 1].split(' ');
    assert.deepEqual([enter, exit, same], ['enter', 'exit', pid], `critical sections overlap: ${lines.join(' | ')}`);
  }
  assert.equal(new Set(lines.map(line => line.split(' ')[1])).size, 6);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['log'], 'no lockfile, guard or temporary file is left');
});
