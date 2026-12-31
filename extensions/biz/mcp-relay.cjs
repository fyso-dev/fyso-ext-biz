'use strict';
// The outbound half of the framework's MCP relay (D130): long-polls the Fyso Biz relay service and hands each
// call to this project's MCP server on its private socket, with a credential only this machine knows.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {writePrivate} = require('./atomic-write.cjs');
const {readText} = require('./read-state.cjs');
const {store, dataDir} = require('./auth.cjs');
const {projectAccess} = require('./project-access.cjs');

const responseLimit = 5 * 1024 * 1024;
const STATUS_FRESH = 60_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const stateFile = env => path.join(dataDir(env), 'mcp-relay.json');
const statusFile = env => path.join(dataDir(env), 'mcp-relay-status.json');
function readJson(file) {
  try { return JSON.parse(readText(file)); } catch { return null; }
}

/** The Biz account the running link's credential belongs to, when `digest` is its SHA-256; otherwise null. */
function relaySubject(env, digest) {
  if (!env.FYSO_DATA || !DIGEST.test(digest)) return null;
  const saved = readJson(stateFile(env));
  return DIGEST.test(saved?.digest) && typeof saved.subject === 'string' &&
    crypto.timingSafeEqual(Buffer.from(saved.digest, 'hex'), Buffer.from(digest, 'hex')) ? saved.subject : null;
}

/** The account of an access token, asked once per token. */
function subjectReader(identity) {
  let last;
  return async token => {
    if (last?.token !== token) last = {token, subject: (await identity(token)).subject};
    return last.subject;
  };
}

/**
 * A secret for one Biz account, kept in memory: only its digest reaches the disk. Another account gets another
 * instance ID too, so neither a credential nor an address passes from one person to the next.
 */
function credential(env, subject) {
  const saved = readJson(stateFile(env));
  const instance = saved?.subject === subject && UUID.test(saved.instance) ? saved.instance : crypto.randomUUID();
  const secret = crypto.randomBytes(32).toString('base64url');
  writePrivate(stateFile(env), {instance, subject, digest: crypto.createHash('sha256').update(secret).digest('hex')});
  return {instance, secret, subject};
}

function serviceOrigin(env) {
  const service = new URL(env.FYSO_MCP_RELAY_SERVICE || '');
  if (service.protocol !== 'https:' || service.username || service.password ||
      service.search || service.hash || service.pathname !== '/') {
    throw Error('Set the HTTPS origin of the Fyso Biz MCP relay service.');
  }
  return service.origin;
}

/** The framework's own reading of `project/mcp-relay.json`; a framework without it would not limit the calls. */
function frameworkSwitch(root) {
  let relaySwitch;
  try { ({relaySwitch} = require(path.join(root, 'framework/scripts/mcp-access.cjs'))); } catch { /* older framework */ }
  if (typeof relaySwitch !== 'function') return {state: 'misconfigured', reason: 'Update the framework: this one has no MCP relay.'};
  return relaySwitch(root);
}
const switchedOn = current => current.state === 'enabled' && current.extension === 'biz';

/** One call to the project's MCP server. Path, host and method are fixed: the service only chooses the body. */
function localCall(socketPath, secret, body, signal) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath, method: 'POST', path: '/mcp',
      headers: {host: 'localhost', authorization: `Bearer fyso-ext-biz.${secret}`, 'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)},
      signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
    }, async response => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > responseLimit) throw Error('MCP response too large.');
          chunks.push(chunk);
        }
        resolve({status: response.statusCode, body: Buffer.concat(chunks).toString('utf8')});
      } catch (error) {
        reject(error);
      }
    });
    request.once('error', reject);
    request.end(body);
  });
}

async function run({env = process.env, root = process.cwd(), transport = fetch, signal,
  token = () => store({env}).profileAccessToken(), socketPath = `/tmp/fyso-mcp-${env.FYSO_HTTP_PORT}.sock`,
  identity = projectAccess({env}).identity, platform = process.platform, idle = 3000} = {}) {
  const service = serviceOrigin(env);
  const subjectOf = subjectReader(identity);
  let mine = null;
  const report = (state, reason) => {
    try { writePrivate(statusFile(env), {state, ...(reason && {reason}), at: Date.now()}); } catch { /* the doctor reports it as stale */ }
  };
  const control = async (instance, action, bearer, body) => transport(`${service}/mcp/link/${instance}/${action}`, {
    method: 'POST', redirect: 'error', body,
    headers: {Authorization: `Bearer ${bearer}`, ...(body && {'Content-Type': 'application/json'})},
    signal: AbortSignal.any([signal, AbortSignal.timeout(23_000)]),
  });
  // `owner` and `bearer` are those of the poll that received the job.
  async function serve(job, owner, bearer) {
    // Switching off, or connecting another account, applies to a call already on its way.
    const still = async () => {
      try { return switchedOn(frameworkSwitch(root)) && await subjectOf(await token()) === owner.subject; }
      catch { return false; }
    };
    let result = {offline: true};
    if (await still()) {
      try { result = await localCall(socketPath, owner.secret, String(job.body), signal); }
      catch { result = {status: 502, body: JSON.stringify({error: 'The project MCP server is not answering.'})}; }
    }
    const response = await control(owner.instance, `complete?id=${encodeURIComponent(job.id)}`, bearer, JSON.stringify(result));
    await response.body?.cancel();
  }

  const active = new Set();
  while (!signal.aborted) {
    try {
      const current = frameworkSwitch(root);
      if (platform === 'win32') report('idle', 'The MCP relay is not available on Windows.');
      else if (current.state === 'misconfigured') report('failing', current.reason);
      else if (!switchedOn(current)) report('idle', 'The MCP relay switch is off.');
      else {
        let bearer = null;
        try { bearer = await token(); }
        catch (error) {
          if (error.message === 'not_connected') report('idle', 'Connect Fyso Biz in the Setup tab.');
          else report('failing', 'The Fyso Biz sign-in could not be renewed.');
        }
        if (bearer) {
          if (active.size >= 4) await Promise.race(active);
          const subject = await subjectOf(bearer);
          if (mine?.subject !== subject) mine = credential(env, subject);
          const response = await control(mine.instance, 'next', bearer);
          if (response.status === 204) { report('connected'); continue; }
          if (response.ok) {
            const job = await response.json();
            report('connected');
            const operation = serve(job, mine, bearer).catch(() => {}).finally(() => active.delete(operation));
            active.add(operation);
            continue;
          }
          await response.body?.cancel();
          report('failing', `The relay service answered HTTP ${response.status}.`);
        }
      }
    } catch {
      if (signal.aborted) break;
      report('failing', 'The relay service is unreachable.');
    }
    await delay(idle, undefined, {signal}).catch(() => {});
  }
  await Promise.allSettled([...active]);
}

/** What the link is doing: `idle`, `connected` or `failing`, and the address to give an MCP client. */
function status({env = process.env, root = process.cwd(), platform = process.platform, now = Date.now} = {}) {
  const instance = readJson(stateFile(env))?.instance;
  const url = UUID.test(instance) ? `${serviceOrigin(env)}/mcp/instances/${instance}` : null;
  const answer = (state, reason) => ({state, ...(reason && {reason}), url});
  if (platform === 'win32') return answer('idle', 'The MCP relay is not available on Windows.');
  const current = frameworkSwitch(root);
  if (current.state === 'misconfigured') return answer('failing', current.reason);
  if (!switchedOn(current)) return answer('idle', 'The MCP relay switch is off.');
  const saved = fs.existsSync(statusFile(env)) ? readJson(statusFile(env)) : null;
  if (!saved || now() - saved.at > STATUS_FRESH) return answer('failing', 'The link process is not running.');
  return answer(saved.state, saved.reason);
}

async function main(action) {
  if (action === 'status' || action === 'doctor') {
    const current = status();
    if (action === 'status') return console.log(JSON.stringify(current));
    console.log(`Fyso Biz MCP relay: ${current.state}${current.reason ? ` (${current.reason})` : ''}${current.state === 'connected' ? ` at ${current.url}` : ''}`);
    if (current.state === 'failing') process.exitCode = 1;
    return;
  }
  if (action !== 'connect') throw Error('Expected connect, status or doctor.');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await run({signal: controller.signal});
}

module.exports = {relaySubject, subjectReader, run, status};
if (require.main === module) main(process.argv[2]).catch(() => {
  // Network and parse errors may embed untrusted provider data.
  console.error('Fyso Biz MCP relay failed. Verify the relay service address and the Fyso Biz connection.');
  process.exitCode = 1;
});
