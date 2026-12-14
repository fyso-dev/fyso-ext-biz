const fs = require('node:fs'), path = require('node:path');

// Linux start ticks and boot ID distinguish a reused PID. Where procfs is
// unavailable, an existing PID is conservatively treated as the owner.
function processStart(pid) {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (ticks && boot) return `${boot}:${ticks}`;
  } catch { /* procfs may be unavailable */ }
}

function ownerIsAlive({pid, start}) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code !== 'ESRCH'; }
  const current = start && processStart(pid);
  return !current || start === current;
}

/** Publish a nonempty lock directory atomically. Only one contender can remove a dead owner's record. */
function lockPrivate(lock, {now = Date.now, busy = 'busy', namePrefix = '.private-lock-', createDirectory = true} = {}) {
  const dir = path.dirname(lock);
  if (createDirectory) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const held = fs.statSync(lock, {throwIfNoEntry: false});
  if (held) {
    try {
      const name = fs.readdirSync(lock).find(name => /^owner\..+\.json$/.test(name));
      const file = name && path.join(lock, name);
      let owner;
      if (file) {
        try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
        if (ownerIsAlive(owner)) throw Error(busy);
      } else if (now() - held.mtimeMs <= 30 * 60 * 1000) throw Error(busy);
      if (file) fs.unlinkSync(file);
      fs.rmdirSync(lock);
    } catch (error) {
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw Error(busy);
      throw error;
    }
  }

  const staging = fs.mkdtempSync(path.join(dir, namePrefix));
  const name = `owner.${path.basename(staging)}.json`;
  try {
    fs.writeFileSync(path.join(staging, name), JSON.stringify({pid: process.pid, at: now(), start: processStart(process.pid)}), {mode: 0o600});
    fs.renameSync(staging, lock);
  } catch (error) {
    fs.rmSync(staging, {recursive: true, force: true});
    if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw Error(busy);
    throw error;
  }
  return () => {
    try { fs.renameSync(lock, staging); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    fs.rmSync(staging, {recursive: true, force: true});
  };
}

module.exports = {lockPrivate};
