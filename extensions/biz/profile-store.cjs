// Durable, encrypted store for the people's Biz panel sessions (.data/ext/biz/profile/).
//
// One file per session, named by sha256 of the browser cookie's secret. The file holds
// the session's tokens encrypted (AES-256-GCM) under a random data key, and that data key
// wrapped under keys derived (HKDF) from the cookie secret and, once issued, from the
// remote MCP token's digest. Neither secret is stored, so the project folder alone yields
// no token: opening a session needs the person's cookie or remote MCP token.
// Without a folder (`dir` null) nothing is written: sessions live in the caller's memory only.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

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
  'bearerExpiresAt', 'name', 'email', 'organization'];

function profileStore({dir, now = Date.now}) {
  const file = index => path.join(dir, `${index}.json`);
  let remotes = null; // remote index -> session index, built from the files on first use

  function read(index) {
    if (!dir) return null;
    let contents;
    try { contents = fs.readFileSync(file(index), 'utf8'); } catch {
      // Leave the encrypted record intact so the next request can retry a transient read failure.
      return null;
    }
    try { return JSON.parse(contents); } catch {
      remove(index);
      return null;
    }
  }
  function remove(index) {
    if (dir) try { fs.rmSync(file(index), {force: true}); } catch { /* an unwritable store only keeps stale ciphertext */ }
    if (remotes) for (const [remote, owner] of remotes) if (owner === index) remotes.delete(remote);
  }

  /** Durable before it returns: the caller may spend the old refresh token only after this. */
  function write(session) {
    if (!dir) return;
    const record = {
      version: VERSION, endsAt: session.endsAt, key: session.wraps.cookie,
      remote: session.wraps.remote, data: seal(session.dataKey, JSON.stringify(Object.fromEntries(FIELDS.map(k => [k, session[k]]))), `data ${session.index}`),
    };
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const target = file(session.index), temporary = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, target);
    } finally { fs.rmSync(temporary, {force: true}); }
    const folder = fs.openSync(dir, 'r');
    try { fs.fsyncSync(folder); } finally { fs.closeSync(folder); }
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
        remotes = new Map();
        let names = [];
        try { names = dir ? fs.readdirSync(dir) : []; } catch { /* no store: nobody is signed in */ }
        for (const name of names) {
          const match = /^([0-9a-f]{64})\.json$/.exec(name);
          const record = match && read(match[1]);
          if (record?.remote?.index) remotes.set(record.remote.index, match[1]);
        }
      }
      const index = remotes.get(lookup.index);
      const record = index && read(index);
      if (!record || record.remote?.index !== lookup.index) return null;
      return unlock(index, record, record.remote.key, lookup.key);
    },
    cookieIndex: secret => cookieKey(secret)?.index ?? null,
    remoteIndex: digest => remoteKey(digest)?.index ?? null,
  };
}

module.exports = {profileStore};
