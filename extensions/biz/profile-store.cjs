// Durable, encrypted store for the people's Biz panel sessions (.data/ext/biz/profile/).
//
// One file per session, named by sha256 of the browser cookie's secret. The file holds
// the session's tokens encrypted (AES-256-GCM) under a random data key, and that data key
// wrapped under keys derived (HKDF) from the cookie secret and, once issued, from the
// remote MCP token's digest. Neither secret is stored, so the project folder alone yields
// no token: opening a session needs the person's cookie or remote MCP token.
// Next to the sessions, a refresh rotation (native sign-in) leaves one `<remote index>.rotation.json`: the pair being
// handed out, sealed under a key derived from the old refresh token's digest (same invariant: the folder alone yields no token).
// It is removed, durably, before the exchange answers 200 (that is what spends the old refresh token); one that is still there
// belongs to a refresh that never answered, and the retry with the old refresh token finishes it. An expired one (the old
// session's `endsAt`) is dropped.
// Without a folder (`dir` null) nothing is written: sessions live in the caller's memory only.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const {readText, listNames} = require('./read-state.cjs');

const VERSION = 1;
const COOKIE = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const derive = (secret, purpose) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), `fyso-ext-biz profile ${purpose} v${VERSION}`, 32));

function seal(key, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}
function open(key, box, aad) {
  const raw = Buffer.from(box, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)).setAAD(Buffer.from(aad));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
}

/** Lookup material for a cookie secret or a remote token digest; null when malformed. */
const cookieKey = secret => COOKIE.test(secret || '') ? {index: sha256(secret), key: derive(Buffer.from(secret), 'cookie')} : null;
const remoteKey = digest => DIGEST.test(digest || '') ? {index: sha256(digest), key: derive(Buffer.from(digest, 'hex'), 'remote')} : null;

const FIELDS = ['user', 'subject', 'clientId', 'accessToken', 'refreshToken', 'accessExpiresAt', 'accessLifetime', 'lastSeenAt',
  // Native sign-in sessions (native-sign-in.cjs): the opaque access token's expiry and the person.
  'bearerExpiresAt', 'name', 'email', 'organization',
  // The session was opened with the cookie every host of a Biz-managed environment receives.
  'shared'];

function profileStore({dir, now = Date.now}) {
  const file = index => path.join(dir, `${index}.json`);
  let remotes = null; // remote index -> session index, built from the files on first use

  /** The text of a file of the store, or null when it is absent (ENOENT). Any other read error throws: a failed read is never an absent file. */
  const slurp = readText;
  /** The names in the folder; empty only when the folder is absent (ENOENT). Any other error throws: a failed listing is not an empty folder. */
  const names = () => dir ? listNames(dir) : [];
  /** The record of a session file: null when absent, or malformed (which signs that person out). Throws when the file cannot be read. */
  function read(index) {
    if (!dir) return null;
    const text = slurp(file(index));
    if (text === null) return null;
    try { return JSON.parse(text); } catch {
      remove(index);
      return null;
    }
  }
  function forget(index) {
    if (remotes) for (const [remote, owner] of remotes) if (owner === index) remotes.delete(remote);
  }
  function remove(index) {
    if (dir) try { fs.rmSync(file(index), {force: true}); } catch { /* an unwritable store only keeps stale ciphertext */ }
    forget(index);
  }

  /** A rename or unlink is durable only once the folder is fsynced. */
  function syncFolder() {
    const folder = fs.openSync(dir, 'r');
    try { fs.fsyncSync(folder); } finally { fs.closeSync(folder); }
  }

  /** Replace a file of the store atomically (temp file, fsync, rename, fsync of the folder). */
  function place(target, record) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const temporary = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, target);
    } finally { try { fs.rmSync(temporary, {force: true}); } catch { /* a leftover temp file holds no more than the record */ } }
    syncFolder();
  }
  const replace = (index, record) => place(file(index), record);
  const rotationFile = remote => path.join(dir, `${remote}.rotation.json`);
  const rotationKey = digest => derive(Buffer.from(digest, 'hex'), 'rotation');

  /** Durable before it returns: the caller may spend the old refresh token only after this. */
  function write(session) {
    if (!dir) return;
    replace(session.index, {
      version: VERSION, endsAt: session.endsAt, key: session.wraps.cookie,
      remote: session.wraps.remote, data: seal(session.dataKey, JSON.stringify(Object.fromEntries(FIELDS.map(k => [k, session[k]]))), `data ${session.index}`),
    });
    if (remotes) {
      for (const [remote, owner] of remotes) if (owner === session.index) remotes.delete(remote);
      if (session.wraps.remote) remotes.set(session.wraps.remote.index, session.index);
    }
  }

  function unlock(index, record, wrapped, key) {
    try {
      if (record?.version !== VERSION || typeof record.endsAt !== 'number') throw Error('invalid_record');
      if (record.endsAt <= now()) { remove(index); return null; }
      const dataKey = open(key, wrapped, `key ${index}`);
      const data = JSON.parse(open(dataKey, record.data, `data ${index}`).toString('utf8'));
      if (typeof data.user !== 'string' || typeof data.refreshToken !== 'string' || typeof data.accessToken !== 'string') throw Error('invalid_record');
      return {...Object.fromEntries(FIELDS.map(k => [k, data[k]])), index, endsAt: record.endsAt, dataKey,
        wraps: {cookie: record.key, remote: record.remote || null}};
    } catch {
      // Unreadable or tampered: nobody can use it, so it signs that person out.
      remove(index);
      return null;
    }
  }

  return {
    /** A new session for a cookie secret, not yet written. */
    create(secret, fields) {
      const {index, key} = cookieKey(secret);
      const dataKey = crypto.randomBytes(32);
      return {...fields, index, dataKey, wraps: {cookie: seal(key, dataKey, `key ${index}`), remote: null}};
    },
    /** Attach a remote MCP token digest to the session (replaces the previous one). */
    attachRemote(session, digest) {
      const {index, key} = remoteKey(digest);
      session.wraps.remote = {index, key: seal(key, session.dataKey, `key ${session.index}`)};
    },
    write,
    remove,
    /** Like `remove`, but the session is unopenable for good once it returns, or it throws: delete the file and fsync the folder, else tombstone it (`unlock` drops expired records).
     *  A failed discard leaves the remote lookup alone: the file may still open, so the caller can retry. */
    discard(index) {
      if (dir) {
        try { fs.rmSync(file(index), {force: true}); syncFolder(); } catch { replace(index, {version: VERSION, endsAt: 0}); }
      }
      forget(index);
    },
    /** The session a cookie secret opens, or null. */
    fromCookie(secret) {
      const lookup = cookieKey(secret);
      if (!lookup) return null;
      const record = read(lookup.index);
      return record ? unlock(lookup.index, record, record.key, lookup.key) : null;
    },
    /** The session a remote MCP token digest opens, or null. */
    fromRemote(digest) {
      const lookup = remoteKey(digest);
      if (!lookup) return null;
      if (!remotes) {
        // Built aside and kept only when complete: a failed read must not leave a partial map that reads as "nobody".
        const built = new Map();
        for (const name of names()) {
          const match = /^([0-9a-f]{64})\.json$/.exec(name);
          const record = match && read(match[1]);
          if (record?.remote?.index) built.set(record.remote.index, match[1]);
        }
        remotes = built;
      }
      const index = remotes.get(lookup.index);
      const record = index && read(index);
      if (!record || record.remote?.index !== lookup.index) return null;
      return unlock(index, record, record.remote.key, lookup.key);
    },
    /** Write-ahead record of a refresh rotation, keyed by the old refresh token's digest: `old` and `next` are session indexes (hashes), `pair` the response body, sealed; `endsAt` is when the old session ends (the record is useless after). Durable before it returns, or it throws. */
    writeRotation(digest, {endsAt, old, next, pair}) {
      const lookup = remoteKey(digest);
      if (!dir || !lookup) return;
      place(rotationFile(lookup.index), {version: VERSION, endsAt, old, next, pair: seal(rotationKey(digest), JSON.stringify(pair), `rotation ${lookup.index}`)});
    },
    /** The rotation the old refresh token's digest opens, with its pair, or null (none, tampered, malformed). Throws when the record cannot be read: that is not "none". */
    readRotation(digest) {
      const lookup = remoteKey(digest);
      if (!dir || !lookup) return null;
      const text = slurp(rotationFile(lookup.index));
      if (text === null) return null;
      try {
        const record = JSON.parse(text);
        if (record?.version !== VERSION || typeof record.endsAt !== 'number' || !DIGEST.test(record.old) || !DIGEST.test(record.next)) return null;
        const pair = JSON.parse(open(rotationKey(digest), record.pair, `rotation ${lookup.index}`).toString('utf8'));
        if (!COOKIE.test(pair?.access_token) || !COOKIE.test(pair?.refresh_token)) return null;
        return {endsAt: record.endsAt, old: record.old, next: record.next, pair};
      } catch { return null; }
    },
    /** Remove a rotation record durably (delete, fsync the folder); throws when that fails. Then, with `restore` (the default), the record stays:
     *  when the delete had already taken effect it is put back as it was (best effort, not fsynced: a record that does not survive reads as "none",
     *  never as a pair). Without it the record is only dropped, as when a record that could not be written is cleaned up. */
    removeRotation(remote, {restore = true} = {}) {
      if (!dir) return;
      const target = rotationFile(remote), text = restore ? slurp(target) : null;
      try {
        fs.rmSync(target, {force: true});
        syncFolder();
      } catch (error) {
        if (text !== null) try { if (!fs.existsSync(target)) fs.writeFileSync(target, text, {mode: 0o600}); } catch { /* the retry finds no record */ }
        throw error;
      }
    },
    /** The pending rotations in the folder, from their plaintext part (no token): `{remote, endsAt, old, next}`; malformed ones have `endsAt` 0 and no indexes. Throws when the folder or a record cannot be read: a failed listing is not "no rotations". */
    rotations() {
      const found = [];
      for (const name of names()) {
        const match = /^([0-9a-f]{64})\.rotation\.json$/.exec(name);
        if (!match) continue;
        const text = slurp(path.join(dir, name));
        if (text === null) continue;   // removed meanwhile
        try {
          const record = JSON.parse(text);
          if (record?.version === VERSION && typeof record.endsAt === 'number' && DIGEST.test(record.old) && DIGEST.test(record.next)) { found.push({remote: match[1], endsAt: record.endsAt, old: record.old, next: record.next}); continue; }
        } catch { /* malformed: nobody can open it */ }
        found.push({remote: match[1], endsAt: 0, old: null, next: null});
      }
      return found;
    },
    /** Whether the session's file is in the folder (it may not open for whoever asks). Throws when that cannot be told (any error but ENOENT). */
    exists: index => Boolean(dir) && fs.statSync(file(index), {throwIfNoEntry: false}) !== undefined,
    cookieIndex: secret => cookieKey(secret)?.index ?? null,
    remoteIndex: digest => remoteKey(digest)?.index ?? null,
  };
}

module.exports = {profileStore};
