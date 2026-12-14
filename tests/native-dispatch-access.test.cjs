const {test} = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {dispatchAccess, refreshNativeBiz} = require('../extensions/biz/native-dispatch-access.cjs');

const bot = target => ({kind:'bot', target});
const room = target => ({kind:'room', target});
const necessary = ['tomar_solicitud', 'ver_solicitud', 'registrar_avance', 'cerrar_solicitud'].map(name => `mcp:fyso-biz:${name}`);
const exposed = async () => necessary.map(selector => ({name:selector.split(':').at(-1)}));
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-native-access-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const env = {FYSO_ROOT:root, FYSO_DATA:path.join(root,'.data'), FYSO_OMB_PORT:'48001'};
  fs.mkdirSync(path.join(env.FYSO_DATA,'omb'), {recursive:true});
  fs.writeFileSync(path.join(env.FYSO_DATA,'omb','environment-id'),'isolated-native');
  if (options.modern !== false) {
    const target = path.join(root,'framework','scripts','project-mcp.cjs');
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.writeFileSync(target,'');
  }
  const fleet = options.fleet ?? {bots:[{id:'ready',toolScope:{allow:necessary}},{id:'cached'},{id:'restricted',mcpServers:[]},
    {id:'denied',toolScope:{deny:['mcp:fyso-biz:cerrar_solicitud']}}], groups:[
    {id:'member-room',memberIds:['cached','ready'],defaultResponder:{kind:'member',botId:'ready'}},
    {id:'auto-room',memberIds:['cached','ready'],defaultResponder:{kind:'auto'}},
    {id:'mentions-room',memberIds:['ready'],defaultResponder:{kind:'mentions'}},
  ]};
  const server = {name:'fyso-biz', enabled:true, offFor:['cached'], envKeys:[`FYSO_PROJECT_MCP_${'A'.repeat(64)}`], ...options.server};
  const calls = [];
  const request = async (url, init) => {
    assert.equal(new URL(url).origin, 'http://127.0.0.1:48001');
    calls.push({route:new URL(url).pathname, method:init.method, body:init.body});
    if (url.endsWith('/.well-known/openmausbot/environment')) return Response.json({environmentId:options.id ?? 'isolated-native'});
    if (url.endsWith('/api/mcp/servers')) return Response.json({servers:options.missing ? [] : [server]});
    if (url.endsWith('/api/bots?messages=0')) return Response.json(fleet);
    if (url.endsWith('/api/mcp/servers/fyso-biz') && init.method === 'PATCH') return Response.json({ok:true});
    assert.fail('unexpected native request');
  };
  return {env, request, calls};
}

test('only the configured recipients with all required tools are eligible', async t => {
  const f=fixture(t), canDispatch=dispatchAccess(f.env, f.request, exposed);
  assert.equal(await canDispatch(bot('ready')),true);
  for (const target of [bot('cached'),bot('restricted'),bot('denied'),bot('unknown'),room('auto-room'),room('mentions-room')]) {
    assert.equal(await canDispatch(target),false);
  }
  assert.equal(await canDispatch(room('member-room')),true);
  assert.equal(f.calls.length,2);
});

test('a current native project waits for its registration and an older project retains stdio delivery', async t => {
  const modern=fixture(t,{missing:true}), legacy=fixture(t,{modern:false,missing:true});
  assert.equal(await dispatchAccess(modern.env,modern.request,exposed)(bot('ready')),false);
  assert.equal(await dispatchAccess(legacy.env,legacy.request,exposed)(bot('ready')),true);
  const disabled=fixture(t,{server:{enabled:false}});
  assert.equal(await dispatchAccess(disabled.env,disabled.request,exposed)(bot('ready')),false);
  assert.equal(await dispatchAccess(modern.env,()=>{throw Error('network');},exposed)(bot('ready')),false);
  const connected=fixture(t);
  assert.equal(await dispatchAccess(connected.env,connected.request,async()=>[{name:'tomar_solicitud'}])(bot('ready')),false);
});

test('consent refreshes only the live owned Fyso Biz registration in this project', async t => {
  const f=fixture(t);
  await refreshNativeBiz(f.env, f.request);
  assert.deepEqual(f.calls.at(-1),{route:'/api/mcp/servers/fyso-biz',method:'PATCH',body:'{"enabled":true}'});
  for (const extra of [{id:'different'},{missing:true},{server:{enabled:false}},{server:{offFor:[]}},{server:{envKeys:[]}}]) {
    const other=fixture(t,extra);
    await refreshNativeBiz(other.env,other.request);
    assert.equal(other.calls.some(c=>c.method==='PATCH'),false);
  }
  const native=fixture(t);
  await refreshNativeBiz({...native.env,FYSO_DATA:path.join(native.env.FYSO_ROOT,'unstarted')},native.request);
  assert.deepEqual(native.calls,[]);
});
