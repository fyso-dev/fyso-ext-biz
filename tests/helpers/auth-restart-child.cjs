// A fresh process for tests/auth.test.cjs: one sign-in start (`store().begin`) against a fake Biz that counts its
// registrations in a file, so a test can restart the service on the same FYSO_DATA. Settings come from the environment:
//   RESTART_COUNT_FILE   file with one line per registration request Biz received (shared by every process of a test)
//   RESTART_REGISTER     what Biz answers to a registration: ok (default) | network | http500 | http403
//   RESTART_FAIL_CLIENT  `1`: saving client.json fails (EIO), the pending file stays writable
//   RESTART_FAIL_PENDING `1`: writing the pending file fails (EIO)
//   RESTART_DELAY        milliseconds Biz waits before answering a registration (so concurrent processes overlap)
//   RESTART_GO_AT        epoch milliseconds to wait for before starting, so several processes begin together
// Prints one JSON line: {clientId} or {error, cause}; exits 1 on an error.
const fs = require('node:fs'), path = require('node:path');
const {store, addresses} = require('../../extensions/biz/auth.cjs');

const BIZ = process.env.FYSO_BIZ_URL, count = process.env.RESTART_COUNT_FILE, mode = process.env.RESTART_REGISTER || 'ok';
const eio = () => Object.assign(Error('EIO: i/o error'), {code: 'EIO'});
const renameSync = fs.renameSync;
fs.renameSync = function (from, to, ...rest) {
  const name = path.basename(String(to));
  if ((process.env.RESTART_FAIL_CLIENT === '1' && name === 'client.json') || (process.env.RESTART_FAIL_PENDING === '1' && name === 'client.pending.json')) throw eio();
  return renameSync.call(this, from, to, ...rest);
};

const reply = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
const transport = async url => {
  if (url.endsWith('/.well-known/oauth-authorization-server')) {
    return reply({authorization_endpoint: `${BIZ}/oauth/authorize`, token_endpoint: `${BIZ}/oauth/token`, registration_endpoint: `${BIZ}/oauth/register`, code_challenge_methods_supported: ['S256']});
  }
  if (url.endsWith('/oauth/register')) {
    fs.appendFileSync(count, 'register\n');
    const n = fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length;
    if (process.env.RESTART_DELAY) await new Promise(resolve => setTimeout(resolve, Number(process.env.RESTART_DELAY)));
    if (mode === 'network') throw new TypeError('fetch failed');
    if (mode === 'http500') return reply({}, 500);
    if (mode === 'http403') return reply({error: 'access_denied'}, 403);
    return reply({client_id: `client-${n}`});
  }
  return new Response('', {status: 404});
};

const start = () => store({env: process.env, transport, now: () => 1000}).begin(addresses(process.env).callback);
// Busy-wait to the shared start time: every process is already loaded, so their first file reads land together.
while (Date.now() < Number(process.env.RESTART_GO_AT || 0)) { /* wait */ }
start().then(
  request => console.log(JSON.stringify({clientId: request.clientId})),
  error => { console.log(JSON.stringify({error: error.message, cause: error.cause?.code})); process.exitCode = 1; });
