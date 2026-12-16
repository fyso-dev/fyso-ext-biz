const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {threadId} = require('node:worker_threads');

const cleaned = new Set();
const temporaryName = /^.+\.[1-9]\d*\.\d+\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
const DAY = 24 * 60 * 60 * 1000;

function cleanTemporaryFiles(dir) {
  if (cleaned.has(dir)) return;
  const cutoff = Date.now() - DAY;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (!entry.isFile() || !temporaryName.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (stat?.isFile() && stat.mtimeMs < cutoff) fs.rmSync(file, {force: true});
  }
  cleaned.add(dir);
}

/** The folder a private file goes in: created owner-only, stale temporary files swept. Throws when it cannot be made ready. */
function preparePrivate(dir) {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  cleanTemporaryFiles(dir);
}

/** Directory fsync makes the rename itself durable. Some platforms (Windows) cannot open or fsync a directory: best effort. */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EISDIR', 'EPERM', 'EINVAL', 'EBADF', 'ENOTSUP', 'EACCES']);
function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    if (!DIRECTORY_SYNC_UNSUPPORTED.has(error.code)) throw error;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* nothing to flush */ }
  }
}

/** Durable: the temporary file is fsynced before the rename and the folder after it, so an acknowledged write survives a crash. */
function writePrivate(file, value, {existingDirectory = false} = {}) {
  const dir = path.dirname(file);
  if (existingDirectory) cleanTemporaryFiles(dir);
  else preparePrivate(dir);
  const temporary = `${file}.${process.pid}.${threadId}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, {force: true});
  }
  syncDirectory(dir);
}

module.exports = {writePrivate, preparePrivate, syncDirectory};
