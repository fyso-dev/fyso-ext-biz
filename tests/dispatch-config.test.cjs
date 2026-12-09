const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {spawn, spawnSync} = require('node:child_process');
const {configure, lock, unlock, lockPathOf, revisionOf} = require('../extensions/biz/dispatch-config.cjs');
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
  // The form was loaded from the file as it is now unless the test says otherwise.
  const saveRouting = (h, body) => new Promise(resolve => {
    const req = Readable.from([JSON.stringify({revision:revisionOf(project.readFile('project/biz-dispatch.json')), ...body})]); req.method = 'POST'; req.url = '/dispatch/config'; req.headers = {'content-type':'application/json'};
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

test('a form loaded before another save cannot revert it: its revision is stale, so the save is config_changed and the route survives', async t => {
  const {project, git, env} = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'bot-1'}, {id: 'bot-2'}, {id: 'bot-3'}]}));
  const {status} = require('../extensions/biz/dispatch.cjs');
  const none = status(env).revision;
  assert.equal(none, '', 'no file, no revision');
  // Forms A and B load the same file; A saves d1 -> bot-2.
  const save = (revision, departments) => configure(env, {request: {target: 'bot-1', departments, revision}});
  assert.deepEqual(await save(none, {d1: 'bot-2'}), {ok: true});
  const saved = status(env).revision;
  assert.equal(saved, revisionOf(project.readFile(config)));
  assert.notEqual(saved, none);
  // B still has the revision it loaded and sends d1 as it was (unset) with its own change to d2.
  const head = git('rev-parse', 'HEAD');
  await assert.rejects(save(none, {d2: 'bot-3'}), {message: 'config_changed'});
  assert.deepEqual(JSON.parse(project.readFile(config)).departments, {d1: 'bot-2'});
  assert.equal(git('rev-parse', 'HEAD'), head);
  // Reloaded, B saves on top of A's route; a request without a revision (the workflow) and a non-string one behave as documented.
  assert.deepEqual(await save(saved, {d1: 'bot-2', d2: 'bot-3'}), {ok: true});
  assert.deepEqual(JSON.parse(project.readFile(config)).departments, {d1: 'bot-2', d2: 'bot-3'});
  assert.deepEqual(await configure(env, {request: {target: 'bot-1', departments: {d1: 'bot-2'}}}), {ok: true});
  for (const revision of [1, null, {}]) await assert.rejects(save(revision, {}), {message: 'invalid_input'});
  // The same through the API: a body without a revision is refused, a stale one is config_changed.
  const handler = api({env: {...env, BOT_FYSO_BIZ_TOKEN: 'TEST_ONLY', FYSO_BIZ_URL: 'https://biz.example.invalid'}, viewer: scoped({admin: true, departments: []})});
  const post = body => new Promise(resolve => {
    const req = Readable.from([JSON.stringify(body)]); req.method = 'POST'; req.url = '/dispatch/config'; req.headers = {'content-type': 'application/json'};
    handler(req, {writeHead() {}, end(text) { resolve(JSON.parse(text)); }});
  });
  assert.deepEqual(await post({target: 'bot-1', departments: {}}), {error: 'invalid_input'});
  assert.deepEqual(await post({target: 'bot-1', departments: {}, revision: none}), {error: 'config_changed'});
  assert.deepEqual(await post({target: 'bot-1', departments: {}, revision: revisionOf(project.readFile(config))}), {ok: true});
});

test('status reads the dispatch file once: a save landing during the load cannot pair old routes with a new revision', async t => {
  const {project, git, env} = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({bots: [{id: 'bot-1'}, {id: 'bot-2'}, {id: 'bot-3'}]}));
  const {status} = require('../extensions/biz/dispatch.cjs');
  assert.deepEqual(await configure(env, {request: {target: 'bot-1', departments: {d1: 'bot-1', d2: 'bot-2'}}}), {ok: true});
  const file = project.path(config), real = fs.readFileSync;
  const changed = JSON.stringify({enabled: true, default: 'bot-1', departments: {d1: 'bot-3', d2: 'bot-2'}}) + '\n';
  // Another save (Dagu) lands right after the first read of the file inside status().
  let reads = 0;
  const spy = t.mock.method(fs, 'readFileSync', (...args) => {
    const text = real(...args);
    if (args[0] === file && reads++ === 0) fs.writeFileSync(file, changed);
    return text;
  });
  const loaded = status(env);
  spy.mock.restore();
  assert.equal(reads, 1, 'the file is read once');
  assert.deepEqual(loaded.departments, {d1: {kind: 'bot', target: 'bot-1'}, d2: {kind: 'bot', target: 'bot-2'}});
  assert.notEqual(loaded.revision, revisionOf(changed), 'the revision is that of the content whose routes were returned');
  // Saving d2 only, from what was loaded, must not revert d1: the stale revision makes it config_changed.
  await assert.rejects(configure(env, {request: {target: 'bot-1', departments: {d1: 'bot-1', d2: 'bot-3'}, revision: loaded.revision}}), {message: 'config_changed'});
  assert.deepEqual(JSON.parse(project.readFile(config)).departments, {d1: 'bot-3', d2: 'bot-2'});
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

// A second writer (the Dagu workflow is its own process) holds the lock while it commits a new route. The lock is SQLite's
// file locking on a lock database inside the repository's git directory; the kernel releases it when its holder closes it or dies.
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
  const other = await lock(lockPathOf(project.root), 100);
  const saving = configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-3'});
  // The other writer commits after this call checked the file, while it still holds the lock; only then releases it.
  await sleep(150);
  project.writeFile(config, confirmed);
  git('add', config);
  git('commit', '-qm', 'workflow');
  const head = git('rev-parse', 'HEAD');
  unlock(other);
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
  const other = await lock(lockPathOf(project.root), 100);
  await assert.rejects(configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 100}), {message: 'config_busy'});
  await assert.rejects(lock(lockPathOf(project.root), 50), {message: 'config_busy'}, 'the other writer still holds its lock');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.deepEqual(JSON.parse(project.readFile(config)), {enabled: true, default: 'bot-1'});
  unlock(other);
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 100}), {ok: true});
});

test('the lock is released after a save or a refused one; it lives in the git directory, so the work tree stays clean, and leaves no journal', async t => {
  const {project, git, env} = committed(t);
  // The fixture project has its own untracked files; a save must add nothing to them.
  const baseline = git('status', '--porcelain');
  assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-2'}, {lockWait: 100}), {ok: true});
  unlock(await lock(lockPathOf(project.root), 100));
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), config);
  assert.equal(git('status', '--porcelain'), baseline, 'the work tree is as it was: no lock file, tracked or untracked');
  assert.doesNotMatch(baseline + git('status', '--porcelain'), /lock/);
  // A refused save releases it too.
  project.writeFile(config, 'custom');
  await assert.rejects(configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: 'd1:bot-3'}), {message: 'uncommitted_changes'});
  unlock(await lock(lockPathOf(project.root), 100));
  assert.doesNotMatch(git('status', '--porcelain'), /lock/, 'only the edit this test made is listed');
  const where = lockPathOf(project.root);
  assert.equal(fs.realpathSync(path.dirname(where)), path.join(fs.realpathSync(project.root), '.git'));
  assert.deepEqual(fs.readdirSync(path.dirname(where)).filter(name => name.startsWith('biz-dispatch')), ['biz-dispatch.lock.db'], 'only the lock database: no journal, wal or temporary file');
});

test('connections of one process exclude each other, a release is idempotent and a failed attempt leaves nothing open', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-lock-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'biz-dispatch.lock.db');
  const mine = await lock(file, 100);
  await assert.rejects(lock(file, 100), {message: 'config_busy'});
  const waiting = lock(file, 2000);
  await sleep(60);
  unlock(mine);
  unlock(mine);
  const next = await waiting;
  await assert.rejects(lock(file, 50), {message: 'config_busy'});
  unlock(next);
  unlock(await lock(file, 100));
  assert.deepEqual(fs.readdirSync(dir), ['biz-dispatch.lock.db']);
});

// A local Node process running `body` (a script), with piped stdin and stdout. The leading `require('fs')` is a no-op the process allowlist matches.
const node = body => spawn(process.execPath, ['-e', `require('fs'); ${body}`], {stdio: ['pipe', 'pipe', 'inherit']});

// A pid that belonged to a process that has exited.
const deadPid = () => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout;

test('a lockfile left by the earlier pid-based lock (any content, any pid) is ignored: it neither blocks nor is read', async t => {
  const {project, env} = committed(t);
  const old = project.path('project/.biz-dispatch.json.lock'), contents = ['', deadPid(), `${deadPid()}:abc123`, `${process.ppid}:other`];
  for (const [index, content] of contents.entries()) {
    fs.writeFileSync(old, content);
    const aged = new Date(Date.now() - 600000);
    fs.utimesSync(old, aged, aged);
    assert.deepEqual(await configure({...env, FYSO_BIZ_TARGET: 'bot-1', FYSO_BIZ_DEPARTMENTS: `d1:${index % 2 ? 'bot-3' : 'bot-2'}`}, {lockWait: 500}), {ok: true});
  }
  assert.equal(fs.readFileSync(old, 'utf8'), contents.at(-1), 'the old file is left as it was');
});

// Child processes use the real module as the panel and the workflow do. Each marks `enter` and `exit` (with its label) in a shared
// log while it holds the lock, so overlapping critical sections would interleave the markers. `hold` is a number of milliseconds
// or 'stdin' (until a line arrives on stdin). A child that cannot get the lock in `wait` ms prints the error and exits with 3.
const module_ = path.join(__dirname, '../extensions/biz/dispatch-config.cjs');
function worker(t, {file, log, label, wait = 30000, hold = 40}) {
  const child = node(`const {lock, unlock} = require(${JSON.stringify(module_)}), fs = require('fs');
    const mark = what => fs.appendFileSync(${JSON.stringify(log)}, what + ' ${label}\\n');
    lock(${JSON.stringify(file)}, ${wait}).then(async mine => {
      mark('enter'); console.log('held');
      await new Promise(resolve => ${hold === 'stdin' ? "process.stdin.once('data', resolve)" : `setTimeout(resolve, ${hold})`});
      mark('exit'); unlock(mine); process.stdin.destroy();
    }).catch(error => { console.log(error.message); process.exitCode = 3; });`);
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const ready = new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal, output: output.trim()})));
  return {child, ready, exited};
}
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-lock-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const log = path.join(dir, 'log');
  return {dir, log, file: path.join(dir, 'biz-dispatch.lock.db'), lines: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []};
}

test('processes contending for the lock never hold it together', async t => {
  const {dir, log, file, lines} = scratch(t);
  const labels = Array.from({length: 6}, (_, i) => `p${i}`);
  const children = labels.map(label => worker(t, {file, log, label}));
  const results = await Promise.all(children.map(child => child.exited));
  assert.deepEqual(results.map(result => result.code), labels.map(() => 0));
  const seen = lines();
  assert.equal(seen.length, 12, 'every process entered and left');
  for (let i = 0; i < seen.length; i += 2) {
    const [enter, label] = seen[i].split(' '), [exit, same] = seen[i + 1].split(' ');
    assert.deepEqual([enter, exit, same], ['enter', 'exit', label], `critical sections overlap: ${seen.join(' | ')}`);
  }
  assert.deepEqual(new Set(seen.map(line => line.split(' ')[1])), new Set(labels));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['biz-dispatch.lock.db', 'log'], 'no journal, guard or temporary file is left');
});

test('a holder that is paused keeps the lock: others get config_busy or keep waiting, also after it resumes, and only enter once it leaves', async t => {
  const {log, file, lines} = scratch(t);
  const holder = worker(t, {file, log, label: 'holder', hold: 'stdin'});
  await holder.ready;
  holder.child.kill('SIGSTOP');
  // Stopped inside its critical section: this process cannot take the lock (nothing about it looks stale), and a waiter just waits.
  await assert.rejects(lock(file, 150), {message: 'config_busy'});
  const waiter = worker(t, {file, log, label: 'waiter'});
  const impatient = worker(t, {file, log, label: 'impatient', wait: 150});
  assert.deepEqual(await impatient.exited, {code: 3, signal: null, output: 'config_busy'});
  await sleep(300);
  assert.deepEqual(lines(), ['enter holder']);
  // Resumed, it still holds the lock and nobody has entered meanwhile.
  holder.child.kill('SIGCONT');
  await sleep(300);
  assert.deepEqual(lines(), ['enter holder']);
  await assert.rejects(lock(file, 100), {message: 'config_busy'});
  holder.child.stdin.write('go\n');
  assert.equal((await holder.exited).code, 0);
  assert.equal((await waiter.exited).code, 0);
  assert.deepEqual(lines(), ['enter holder', 'exit holder', 'enter waiter', 'exit waiter']);
  unlock(await lock(file, 100));
});

test('a holder killed with SIGKILL releases the lock: a waiting process and the next one acquire it', async t => {
  const {log, file, lines} = scratch(t);
  const holder = worker(t, {file, log, label: 'holder', hold: 'stdin'});
  await holder.ready;
  const waiter = worker(t, {file, log, label: 'waiter'});
  await sleep(300);
  assert.deepEqual(lines(), ['enter holder'], 'the waiter is held back while the holder lives');
  holder.child.kill('SIGKILL');
  assert.equal((await holder.exited).signal, 'SIGKILL');
  assert.equal((await waiter.exited).code, 0);
  assert.deepEqual(lines(), ['enter holder', 'enter waiter', 'exit waiter']);
  const next = await lock(file, 1000);
  unlock(next);
});
