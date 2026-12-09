// The team sync an extension install or update could not finish because Biz asks the person to authorize
// again (managed-teams.cjs). The extension itself is installed; only the delivery of the teams waits. The
// wait is one small marker, `.data/ext/biz/managed-teams-pending.json`:
//
//   {reason: 'reauthorize_required', grant: 'agent' | 'profile', since}
//
// The panel reads it (managed-setup.cjs status) and offers the reauthorization of that grant. When the new
// consent arrives (the gateway's agent callback, the panel's sign-in), `resume()` runs the delivery again in
// its own process, once: a lock directory holds off a second trigger while one runs. The delivery clears the
// marker when it succeeds and records it again when it is still pending; the extension update is never run again.
const fs = require('node:fs'), path = require('node:path'), childProcess = require('node:child_process');
const auth = require('./auth.cjs');
const {writePrivate} = require('./atomic-write.cjs');

const FILE = 'managed-teams-pending.json', LOCK = 'managed-teams-pending.lock', AGAIN = 'managed-teams-pending.again';
const REASON = 'reauthorize_required';
const ACTIONS = {agent: 'reauthorize-agent', profile: 'reauthorize-profile'};
// A delivery that never reported back (a killed gateway) must not block the next one forever.
const LOCK_TTL = 30 * 60 * 1000;

const markerFile = env => path.join(auth.dataDir(env), FILE);

/** The pending marker with the action the panel offers, or null (none, or not one this version wrote). */
function read(env = process.env) {
  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerFile(env), 'utf8')); } catch { return null; }
  if (marker?.reason !== REASON || !ACTIONS[marker.grant] || typeof marker.since !== 'string') return null;
  return {reason: REASON, grant: marker.grant, since: marker.since, action: ACTIONS[marker.grant]};
}

/** Record that the sync waits for this grant's reauthorization; the first `since` is kept. */
function record(grant, {env = process.env, now = Date.now} = {}) {
  if (!ACTIONS[grant]) throw Error('invalid_grant');
  const since = read(env)?.since ?? new Date(now()).toISOString();
  writePrivate(markerFile(env), {reason: REASON, grant, since});
  return read(env);
}

function clear(env = process.env) {
  fs.rmSync(markerFile(env), {force: true});
}

/** Take the lock that lets one delivery run; false while another holds it. */
function lock(env, now) {
  const dir = path.join(auth.dataDir(env), LOCK);
  fs.mkdirSync(path.dirname(dir), {recursive: true, mode: 0o700});
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(dir);
      let held = true;
      // Once: a second release must not remove the lock of whoever took it meanwhile.
      return () => { if (held) { held = false; fs.rmSync(dir, {recursive: true, force: true}); } };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let age = 0;
      try { age = now() - fs.statSync(dir).mtimeMs; } catch { continue; }
      if (age <= LOCK_TTL) return false;
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
  return false;
}

const againFile = env => path.join(auth.dataDir(env), AGAIN);

/**
 * Run the pending delivery now that the person authorized again. `{status: 'none'}` without a marker,
 * `{status: 'running'}` while another trigger's delivery holds the lock, otherwise `{status: 'started'}`:
 * the delivery runs in its own process (`done` settles with its exit code), the caller never waits for it.
 * A consent that arrives while a delivery runs is not lost: it leaves a flag, and when that delivery ends
 * (lock released) and the marker is still pending, the delivery runs once more with the new grant.
 */
function resume({env = process.env, root = process.cwd(), spawn = childProcess.spawn, now = Date.now, stdio = ['ignore', 'inherit', 'inherit']} = {}) {
  if (!read(env)) return {status: 'none'};
  let release = lock(env, now);
  if (!release) {
    fs.writeFileSync(againFile(env), new Date(now()).toISOString(), {mode: 0o600});
    // The delivery may have released between the failed lock and the flag: look once more, or nobody would resume.
    release = lock(env, now);
    if (!release) return {status: 'running'};
  }
  // This run takes the grant that just arrived: an earlier consent's flag is answered by it.
  fs.rmSync(againFile(env), {force: true});
  // Whoever held the lock before may have just delivered: look again under it.
  if (!read(env)) { release(); return {status: 'none'}; }
  let child;
  try { child = spawn(process.execPath, [path.join(__dirname, 'managed-teams.cjs')], {cwd: root, env, stdio, detached: true, windowsHide: true}); }
  catch (error) { release(); throw error; }
  child.unref?.();
  // The lock is released first; then a consent that arrived meanwhile (flag) runs the delivery again, once per flag.
  const finish = async code => {
    release();
    if (fs.existsSync(againFile(env))) {
      fs.rmSync(againFile(env), {force: true});
      if (read(env)) {
        const next = resume({env, root, spawn, now, stdio});
        if (next.status === 'started') return next.done;
      }
    }
    return code;
  };
  const done = new Promise(resolve => {
    child.once('error', () => resolve(finish(null)));
    child.once('exit', code => resolve(finish(code)));
  });
  return {status: 'started', done};
}

module.exports = {FILE, LOCK, AGAIN, ACTIONS, read, record, clear, resume};
