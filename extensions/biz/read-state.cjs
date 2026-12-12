// Reads of persisted state (OAuth clients, grants, sessions, rotations). One rule for all of them:
// only ENOENT means "absent". Any other error (EIO, EACCES, ...) is a failed read, never an empty
// answer, so callers must not conclude "not connected" or "register again" from it.
const fs = require('node:fs');

/** The text of a file, or null when it is absent (ENOENT). Any other read error throws. */
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The names in a folder; empty only when the folder is absent (ENOENT). Any other error throws. */
function listNames(dir) {
  try { return fs.readdirSync(dir); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

module.exports = {readText, listNames};
