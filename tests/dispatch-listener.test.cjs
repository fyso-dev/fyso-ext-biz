const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {dispatch} = require('../extensions/biz/dispatch.cjs');
const {listen} = require('../extensions/biz/dispatch-listener.cjs');

const available = id => ({id, agenteDestino:'Project A'});
const event = 'event: work_available\ndata: {}\n\n';
const deferred = () => Promise.withResolvers();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-wake-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.mkdirSync(path.join(root, 'project'));
  const env = {FYSO_ROOT:root, FYSO_DATA:path.join(root, '.data'), FYSO_BIZ_URL:'https://biz.example', FYSO_OMB_PORT:'12345'};
  const configure = enabled => fs.writeFileSync(path.join(root, 'project/biz-dispatch.json'), JSON.stringify({enabled, default:'bot'}));
  configure(true);
  const delivered = [];
  const pending = [];
  let toolsAvailable = true;
  const mcp = {initialize:async () => {}, call:async () => ({agente:'Project A', solicitudes:pending})};
  const deliver = async (_target, _port, id) => { delivered.push(id); };
  const runDispatch = () => dispatch({env, mcp, deliver, access:async()=>toolsAvailable});
  const controller = new AbortController();
  t.after(() => controller.abort());
  const reads = [];
  const readWaiters = [];
  const reconcile = async () => {
    const result = await runDispatch();
    reads.push(result);
    readWaiters[reads.length - 1]?.resolve();
    return result;
  };
  const waitReads = n => reads.length >= n ? Promise.resolve() : (readWaiters[n - 1] ??= deferred()).promise;
  const options = {env, signal:controller.signal, credential:async () => ({oauth:true, token:'oauth-access-token'}), reconcile, report:() => {}};
  return {env, configure, delivered, pending, runDispatch, controller, waitReads, options,
    setToolsAvailable:value=>{toolsAvailable=value;}};
}

function sse() {
  let stream;
  const response = new Response(new ReadableStream({start(controller) { stream = controller; }}), {headers:{'Content-Type':'text/event-stream'}});
  const encode = new TextEncoder();
  return {response, emit:chunk => stream.enqueue(encode.encode(chunk)), disconnect:() => stream.close()};
}

test('the authorized listener wakes once on duplicate split frames and ignores event data', {timeout:3000}, async t => {
  const f = fixture(t);
  const stream = sse();
  const listening = listen({...f.options, transport:async (url, options) => {
    assert.equal(url, 'https://biz.example/mcp/events/work-available');
    assert.equal(options.headers.Authorization, 'Bearer oauth-access-token');
    assert.equal(options.redirect, 'error');
    return stream.response;
  }});
  await f.waitReads(2);
  assert.deepEqual(f.delivered, []);
  f.pending.push(available('original'));
  stream.emit(': heartbeat\n\nevent: work_');
  stream.emit('available\r\ndata: {"id":"ignored"}\r\n\r\n' + event);
  await f.waitReads(3);
  await f.runDispatch();
  f.controller.abort();
  await listening;
  assert.deepEqual(f.delivered, ['original']);
});

test('a reconnect reconciles an assignment that arrived while disconnected', {timeout:3000}, async t => {
  const f = fixture(t);
  const first = sse(), next = sse();
  let attempts = 0;
  const listening = listen({...f.options, transport:async () => (++attempts === 1 ? first : next).response, sleep:async () => {}});
  await f.waitReads(2);
  first.disconnect();
  f.pending.push(available('during-disconnect'));
  await f.waitReads(3);
  assert.equal(attempts, 2);
  assert.deepEqual(f.delivered, ['during-disconnect']);
  f.controller.abort();
  await listening;
});

test('the listener retries an assignment waiting for Biz tools without another signal', {timeout:3000}, async t => {
  const f=fixture(t), stream=sse();
  const listening=listen({...f.options, transport:async()=>stream.response});
  await f.waitReads(2);
  f.setToolsAvailable(false);
  f.pending.push(available('existing-wake'));
  stream.emit(event);
  await f.waitReads(3);
  assert.deepEqual(f.delivered,[]);
  f.setToolsAvailable(true);
  await f.waitReads(4);
  assert.deepEqual(f.delivered,['existing-wake']);
  f.controller.abort();
  await listening;
});

test('the scheduled dispatch can deliver while the stream is unavailable', {timeout:3000}, async t => {
  const f = fixture(t);
  const retry = deferred();
  const listening = listen({...f.options, transport:async () => new Response(null, {status:503}), sleep:() => retry.promise});
  await f.waitReads(1);
  f.pending.push(available('scheduled'));
  await f.runDispatch();
  assert.deepEqual(f.delivered, ['scheduled']);
  f.controller.abort();
  retry.resolve();
  await listening;
  assert.match(fs.readFileSync(path.join(__dirname, '../project/workflows/ext-biz-dispatch.yaml'), 'utf8'), /\*\/15 \* \* \* \*/);
});

test('disabled dispatch and an active personal token do not connect to OAuth SSE', {timeout:3000}, async t => {
  for (const enabled of [false, true]) {
    const f = fixture(t);
    f.configure(enabled);
    await listen({...f.options, credential:async () => ({oauth:false, token:'fyb_example'}), transport:async () => assert.fail('unexpected stream'),
      report:assert.fail, sleep:async () => f.controller.abort()});
    assert.deepEqual(f.delivered, []);
  }
});
