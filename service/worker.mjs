const requestLimit = 1024 * 1024;
const responseLimit = 5 * 1024 * 1024;
const requestTimeout = 20_000;
const maxRequests = 16;

const error = (status, message) => new Response(message, {
  status, headers: { 'Cache-Control': 'no-store' },
});

async function boundedBytes(request, limit) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw Error('body_too_large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const boundedBody = async (request, limit) => (await boundedBytes(request, limit)).toBase64();

const hopHeaders = new Set(['connection', 'content-length', 'transfer-encoding', 'upgrade',
  'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'host']);

function forwardHeaders(headers) {
  const nominated = new Set((headers.get('connection') || '').toLowerCase().split(',').map(value => value.trim()));
  return [...headers].filter(([name]) => !hopHeaders.has(name) && !nominated.has(name) &&
    !name.startsWith('cf-') && !name.startsWith('x-forwarded-'));
}

// Work queued for one outbound connector, which collects it by long polling.
class LongPoll {
  constructor(ctx) {
    this.ctx = ctx;
    this.pending = new Map();
    this.waiter = null;
    this.lastPoll = 0;
  }

  releasePoll(job) {
    if (!this.waiter) return;
    const { finish, timer } = this.waiter;
    this.waiter = null;
    clearTimeout(timer);
    if (job) finish(this.dispatch(job));
    else finish(new Response(null, { status: 204 }));
  }

  dispatch(job) {
    job.dispatched = true;
    return Response.json(job.message);
  }

  next() {
    this.lastPoll = Date.now();
    for (const job of this.pending.values()) {
      if (!job.dispatched) return this.dispatch(job);
    }
    if (this.waiter) return error(409, 'Connector already polling');
    return new Promise(finish => {
      this.waiter = { finish, timer: setTimeout(() => this.releasePoll(null), 15_000) };
    });
  }
}

export class PanelPublication extends LongPoll {
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.split('/')[1];
    const enabled = await this.ctx.storage.get('enabled') === true;
    if (action === 'publish') {
      await this.ctx.storage.put('enabled', true);
      return Response.json({ enabled: true });
    }
    if (action === 'revoke') {
      await this.ctx.storage.put('enabled', false);
      for (const job of this.pending.values()) job.finish(error(404, 'Publication disabled'));
      this.releasePoll(null);
      return Response.json({ enabled: false });
    }
    if (action === 'status') return Response.json({ enabled, connected: enabled && Date.now() - this.lastPoll < 25_000 });
    if (!enabled) return error(404, 'Publication disabled');
    if (action === 'next') return this.next();
    if (action === 'complete') return this.complete(url.searchParams.get('id'), request);
    if (action === 'origin') return this.proxy(request, url);
    return error(404, 'Unknown operation');
  }

  async proxy(request, url) {
    if (request.headers.has('upgrade')) return error(501, 'Protocol upgrade unavailable');
    if (Date.now() - this.lastPoll >= 25_000) return error(503, 'Panel connector offline');
    if (this.pending.size >= maxRequests) return error(503, 'Panel connector busy');
    let body;
    try {
      body = await boundedBody(request, requestLimit);
    } catch {
      return error(413, 'Request body too large');
    }
    // Reading a body yields. Check revocation and capacity again before enqueuing.
    if (await this.ctx.storage.get('enabled') !== true) return error(404, 'Publication disabled');
    if (this.pending.size >= maxRequests) return error(503, 'Panel connector busy');
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      const finish = response => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(response);
      };
      const timer = setTimeout(() => finish(error(504, 'Panel origin timed out')), requestTimeout);
      const job = {
        message: {
          id,
          host: url.searchParams.get('host'),
          path: url.searchParams.get('path'),
          method: request.method,
          headers: forwardHeaders(request.headers),
          body,
        },
        finish,
      };
      this.pending.set(id, job);
      this.releasePoll(job);
    });
  }

  async complete(id, request) {
    const job = this.pending.get(id);
    if (!job?.dispatched) return error(404, 'Unknown request');
    try {
      const encoded = await boundedBody(request, responseLimit * 2);
      const result = JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(encoded)));
      const body = result.body ? Uint8Array.fromBase64(result.body) : null;
      if (body && body.length > responseLimit) throw Error('body_too_large');
      const headers = new Headers(result.headers);
      // Cookie fields are separate tuples on the wire. Preserve each one.
      const responseHeaders = new Headers(forwardHeaders(headers));
      responseHeaders.delete('set-cookie');
      for (const cookie of headers.getSetCookie()) responseHeaders.append('Set-Cookie', cookie);
      responseHeaders.set('Cache-Control', 'private, no-store');
      job.finish(new Response(body, { status: result.status, headers: responseHeaders }));
      return new Response(null, { status: 204 });
    } catch {
      job.finish(error(502, 'Invalid origin response'));
      return error(400, 'Invalid origin response');
    }
  }
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

// A JSON-RPC answer for the request(s) in `body`; notifications get none.
function rpcError(body, message) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { parsed = { id: null }; }
  const replies = [parsed].flat().filter(item => item?.id !== undefined)
    .map(item => ({ jsonrpc: '2.0', id: item.id, error: { code: -32000, message } }));
  if (!replies.length) return new Response(null, { status: 202 });
  return json(200, Array.isArray(parsed) ? replies : replies[0]);
}

const relayTimeout = 40_000; // The framework holds a relayed bot run for up to 25 s.

// One per instance ID. The first Fyso Business account to link an instance owns it.
export class McpRelay extends LongPoll {
  async fetch(request) {
    const url = new URL(request.url);
    const action = url.pathname.slice(1);
    const subject = url.searchParams.get('subject');
    let owner = await this.ctx.storage.get('owner');
    if (!owner && action === 'next') await this.ctx.storage.put('owner', owner = subject);
    if (!subject || owner !== subject) return error(403, 'MCP relay access denied');
    if (action === 'next') {
      await this.ctx.storage.put('seen', Date.now());
      // A link that just arrived is answered at once, so it learns right away that it is connected.
      if (Date.now() - this.lastPoll >= 25_000 && !this.pending.size) {
        this.lastPoll = Date.now();
        return new Response(null, { status: 204 });
      }
      return this.next();
    }
    if (action === 'complete') return this.complete(url.searchParams.get('id'), request);
    return this.call(request);
  }

  // A link running calls at capacity stops polling, so a dispatched call also counts as a sign of life.
  // A lastPoll of 0 means it said it is off.
  online() {
    if (this.lastPoll === 0) return false;
    return Date.now() - this.lastPoll < 25_000 || [...this.pending.values()].some(job => job.dispatched);
  }

  async offline(body) {
    const seen = await this.ctx.storage.get('seen');
    return rpcError(body, seen ? `This instance is offline since ${new Date(seen).toISOString()}.` : 'This instance is offline.');
  }

  async call(request) {
    let body;
    try {
      body = new TextDecoder().decode(await boundedBytes(request, requestLimit));
    } catch {
      return error(413, 'Request body too large');
    }
    if (!this.online()) return this.offline(body);
    if (this.pending.size >= maxRequests) return error(503, 'MCP relay busy');
    const id = crypto.randomUUID();
    return new Promise(resolve => {
      const finish = response => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(response);
      };
      const timer = setTimeout(() => finish(error(504, 'The instance took too long to answer')), relayTimeout);
      const job = { message: { id, body }, body, finish };
      this.pending.set(id, job);
      this.releasePoll(job);
    });
  }

  async complete(id, request) {
    const job = this.pending.get(id);
    if (!job?.dispatched) return error(404, 'Unknown request');
    try {
      const result = JSON.parse(new TextDecoder().decode(await boundedBytes(request, responseLimit * 2)));
      if (result.offline === true) {
        this.lastPoll = 0;
        job.finish(await this.offline(job.body));
      } else {
        const { status, body } = result;
        if (!Number.isInteger(status) || status < 200 || status > 599 || typeof body !== 'string' ||
            new TextEncoder().encode(body).length > responseLimit) throw Error('invalid_response');
        // The instance refusing its own credential says nothing about the client's: a 401 would send it to sign in again.
        job.finish(!body || status === 204 ? new Response(null, { status }) : json(status === 401 ? 403 : status, JSON.parse(body)));
      }
      return new Response(null, { status: 204 });
    } catch {
      job.finish(error(502, 'Invalid instance response'));
      return error(400, 'Invalid instance response');
    }
  }
}

const relayPath = /^\/(\.well-known\/oauth-protected-resource\/)?mcp\/instances\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const linkPath = /^\/mcp\/link\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/(next|complete)$/;

// The public MCP address and the link's control operations, both behind a Fyso Business `framework_access` token.
// The token stops here: the instance never sees it.
async function mcpRelay(request, env, url) {
  const organizations = (env.MCP_RELAY_ORGANIZATIONS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!organizations.length) return error(403, 'MCP relay disabled');
  const resource = relayPath.exec(url.pathname);
  const link = linkPath.exec(url.pathname);
  if (!resource && !link) return error(404, 'Unknown operation');
  const instance = link ? link[1] : resource[2];
  if (resource?.[1]) {
    if (request.method !== 'GET') return error(405, 'Use GET');
    return json(200, {
      resource: `${url.origin}/mcp/instances/${instance}`,
      authorization_servers: [env.BIZ_ORIGIN],
      scopes_supported: ['framework_access'],
      bearer_methods_supported: ['header'],
    });
  }
  if (request.method !== 'POST') return error(405, 'Use POST');
  if (request.headers.has('origin')) return error(403, 'This endpoint is for MCP clients, not browsers');
  const challenge = () => new Response('Sign in with Fyso Business', { status: 401, headers: {
    'Cache-Control': 'no-store',
    'WWW-Authenticate': `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp/instances/${instance}"`,
  } });
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return challenge();
  const profile = await fetch(new URL('/oauth/userinfo', env.BIZ_ORIGIN), {
    headers: { Authorization: auth }, redirect: 'manual', signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!profile || profile.status >= 500) return error(503, 'Fyso Biz identity unavailable');
  if (!profile.ok) return challenge();
  const identity = await profile.json().catch(() => null);
  if (typeof identity?.sub !== 'string' || !identity.sub || identity.scope !== 'framework_access' ||
      !organizations.includes(identity.organization)) return error(403, 'MCP relay access denied');
  const target = new URL(`https://relay.invalid/${link ? link[2] : 'call'}`);
  target.searchParams.set('subject', identity.sub);
  if (link?.[2] === 'complete') target.searchParams.set('id', url.searchParams.get('id') || '');
  return env.MCP_RELAY.get(env.MCP_RELAY.idFromName(instance)).fetch(new Request(target, request));
}

const actions = new Map([['publish', 'POST'], ['revoke', 'POST'], ['status', 'GET'],
  ['next', 'POST'], ['complete', 'POST']]);

function relay(env, domain) {
  return env.PUBLICATION_RELAY.get(env.PUBLICATION_RELAY.idFromName(domain));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.MCP_RELAY_HOST && url.hostname === env.MCP_RELAY_HOST) return mcpRelay(request, env, url);
    const assignments = JSON.parse(env.PUBLICATION_ASSIGNMENTS || '{}');
    if (url.hostname === env.PUBLICATION_CONTROL_HOST) {
      const [, prefix, domain, action, trailing] = url.pathname.split('/');
      if (prefix !== 'v1' || trailing !== undefined || actions.get(action) !== request.method) {
        return error(404, 'Unknown operation');
      }
      const owner = Object.hasOwn(assignments, domain) ? assignments[domain] : null;
      const auth = request.headers.get('authorization');
      if (!owner || !auth?.startsWith('Bearer ')) return error(403, 'Publication access denied');
      const profile = await fetch(new URL('/oauth/userinfo', env.BIZ_ORIGIN), {
        headers: { Authorization: auth }, redirect: 'manual', signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (!profile) return error(503, 'Fyso Biz identity unavailable');
      const identity = profile.ok ? await profile.json().catch(() => null) : null;
      if (identity?.sub !== owner || identity.email_verificado !== true) return error(403, 'Publication access denied');
      const target = new URL(`https://relay.invalid/${action}`);
      if (action === 'complete') target.searchParams.set('id', url.searchParams.get('id') || '');
      const response = await relay(env, domain).fetch(new Request(target, request));
      if (action !== 'status' && action !== 'publish') return response;
      return Response.json({ ...await response.json(), url: `https://panel.${domain}` }, {
        status: response.status, headers: { 'Cache-Control': 'no-store' },
      });
    }

    const [app, ...labels] = url.hostname.split('.');
    const domain = labels.join('.');
    if (!['panel', 'auth'].includes(app) || !Object.hasOwn(assignments, domain)) return error(404, 'Unknown host');
    const target = new URL('https://relay.invalid/origin');
    target.searchParams.set('host', url.hostname);
    target.searchParams.set('path', url.pathname + url.search);
    return relay(env, domain).fetch(new Request(target, request));
  },
};
