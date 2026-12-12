// Regression for installations upgraded from v0.8.11: a panel session record that release wrote must
// survive a renewal the OAuth token endpoint answers with HTTP 408 (no invalid_grant/invalid_client
// body), and keep working after a restart. v0.8.6 to v0.8.12 read any 4xx but 429 as a refused grant
// and deleted the record; PR #57 (v0.8.13) ends a session only on an explicit OAuth rejection.
//
// Self-contained on purpose (no helpers): the same file runs unchanged against extensions/biz from
// the v0.8.11 tag, where it fails. Everything is synthetic and written under a temporary directory.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {profileSessions} = require('../extensions/biz/profile-session.cjs');
const {store} = require('../extensions/biz/auth.cjs');

const BIZ = 'https://biz.test';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// The v0.8.11 on-disk format (extensions/biz/profile-store.cjs at that tag), written here independently
// of the runtime: record version 1, HKDF-SHA256 key derivation, AES-256-GCM boxes (iv | tag | body).
const V0811 = {
  version: 1,
  fields: ['user', 'subject', 'clientId', 'accessToken', 'refreshToken', 'accessExpiresAt', 'accessLifetime', 'lastSeenAt'],
  derive: (secret, purpose) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), `fyso-ext-biz profile ${purpose} v1`, 32)),
  seal(key, plaintext, aad) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(aad));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  },
  open(key, box, aad) {
    const raw = Buffer.from(box, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)).setAAD(Buffer.from(aad));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  },
};

/** Writes one session record as v0.8.11 did; returns the browser cookie secret that opens it. */
function writeV0811Record(dir, {endsAt, ...fields}) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const index = crypto.createHash('sha256').update(secret).digest('hex');
  const dataKey = crypto.randomBytes(32);
  const data = Object.fromEntries(V0811.fields.map(name => [name, fields[name]]));
  const record = {
    version: V0811.version, endsAt,
    key: V0811.seal(V0811.derive(Buffer.from(secret), 'cookie'), dataKey, `key ${index}`),
    remote: null,
    data: V0811.seal(dataKey, JSON.stringify(data), `data ${index}`),
  };
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.writeFileSync(path.join(dir, `${index}.json`), JSON.stringify(record), {mode: 0o600});
  return {secret, file: path.join(dir, `${index}.json`)};
}

/** The stored fields, decrypted with the cookie secret, or null when the record is gone. */
function readRecord(file, secret) {
  if (!fs.existsSync(file)) return null;
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const index = path.basename(file, '.json');
  const dataKey = V0811.open(V0811.derive(Buffer.from(secret), 'cookie'), record.key, `key ${index}`);
  return JSON.parse(V0811.open(dataKey, record.data, `data ${index}`).toString('utf8'));
}

test('a v0.8.11 panel session survives an OAuth renewal timeout (HTTP 408) and a restart, and renews with its original refresh token', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fyso-ext-biz-upgrade-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const env = {
    FYSO_DATA: path.join(root, '.data'),
    FYSO_BIZ_URL: BIZ,
    FYSO_WEB_SCHEME: 'https',
    FYSO_WEB_DOMAIN: 'demo.test',
    FYSO_BIZ_ACCESS_ORGANIZATION: 'org',
    FYSO_BIZ_ACCESS_PROJECT: 'project',
  };
  let clock = Date.UTC(2026, 11, 2, 12);
  const now = () => clock;

  // Signed in on v0.8.11 a day ago; the access token expires in one minute, inside the renewal margin.
  const {secret, file} = writeV0811Record(path.join(env.FYSO_DATA, 'ext', 'biz', 'profile'), {
    endsAt: clock + 29 * DAY,
    user: 'ana', subject: 'person-1', clientId: 'synthetic-client',
    accessToken: 'synthetic-access-1', refreshToken: 'synthetic-refresh-1',
    accessExpiresAt: clock + 60_000, accessLifetime: HOUR, lastSeenAt: clock - 60_000,
  });

  // Stubbed Biz: OAuth metadata, and a token endpoint that answers from a queue.
  const tokenReplies = [
    () => new Response('Request Timeout', {status: 408, headers: {'Content-Type': 'text/plain'}}),
    () => Response.json({access_token: 'synthetic-access-2', token_type: 'Bearer', expires_in: 3600, refresh_token: 'synthetic-refresh-2'}),
  ];
  const refreshTokensSent = [];
  async function transport(url, init = {}) {
    if (url === `${BIZ}/.well-known/oauth-authorization-server`) {
      return Response.json({issuer: BIZ, authorization_endpoint: `${BIZ}/oauth/authorize`, token_endpoint: `${BIZ}/oauth/token`,
        registration_endpoint: `${BIZ}/oauth/register`, code_challenge_methods_supported: ['S256']});
    }
    if (url === `${BIZ}/oauth/token`) {
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('grant_type'), 'refresh_token');
      refreshTokensSent.push(body.get('refresh_token'));
      const reply = tokenReplies.shift();
      assert.ok(reply, 'no more token endpoint calls expected');
      return reply();
    }
    throw new Error(`unexpected request to ${url}`);
  }
  const access = {
    invalidate() {},
    async report() { return {capabilities: ['app:panel'], admin: false, departments: [], policy: null, reauthorizeRequired: false}; },
  };
  const start = () => profileSessions({env, auth: store({env, transport, now}), access, now, log() {}});
  const request = () => ({url: '/', method: 'GET', headers: {'remote-user': 'person-1', 'remote-groups': 'org', cookie: `__Host-fyso_biz_profile=${secret}`}});

  // The renewal times out: the person stays signed in with the token they have.
  const before = await start().current(request());
  assert.deepEqual(refreshTokensSent, ['synthetic-refresh-1']);
  assert.ok(before, 'a 408 from the token endpoint must not sign the person out');
  assert.equal(before.accessToken, 'synthetic-access-1');
  const stored = readRecord(file, secret);
  assert.ok(stored, 'a 408 from the token endpoint must not delete the stored session');
  assert.equal(stored.refreshToken, 'synthetic-refresh-1');

  // Restart: a new handler over the same store opens the session from the original cookie and renews it
  // with the original refresh token.
  clock += 30_000;
  const after = await start().current(request());
  assert.ok(after, 'the original cookie still opens the session after a restart');
  assert.equal(after.subject, 'person-1');
  assert.deepEqual(refreshTokensSent, ['synthetic-refresh-1', 'synthetic-refresh-1']);
  assert.equal(after.accessToken, 'synthetic-access-2');
  assert.equal(readRecord(file, secret).refreshToken, 'synthetic-refresh-2', 'the rotated refresh token is stored');
  assert.equal(tokenReplies.length, 0);
});
