const {test} = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {config, dispatch: dispatchNative, status, send} = require('../extensions/biz/dispatch.cjs');
const dispatch = options => dispatchNative({access:async()=>true,...options});
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'biz-dispatch-')); fs.mkdirSync(path.join(root,'project'));
  const env={FYSO_ROOT:root,FYSO_DATA:path.join(root,'.data'),FYSO_OMB_PORT:'12345',FYSO_BIZ_URL:'https://example.invalid'};
  const configure=value=>fs.writeFileSync(path.join(root,'project/biz-dispatch.json'),JSON.stringify(value));
  return {env,configure};
}
const remote = requests => ({initialize:async()=>{},call:async()=>({agente:'Project A',solicitudes:requests})});
test('disabled unless explicitly configured',async()=>{
  const {env}=fixture(); assert.deepEqual(await dispatch({env}),{enabled:false,sent:0});
});
test('an empty poll does not wake the configured bot', async () => {
  const {env, configure} = fixture();
  configure({enabled:true, kind:'bot', target:'bot-id'});
  const deliver = () => assert.fail('an empty poll must not dispatch');
  assert.deepEqual(await dispatch({env, mcp:remote([]), deliver}), {enabled:true, sent:0, uncertain:0, skipped:0});
  assert.deepEqual(status(env).entries, []);
});
test('unavailable Biz tools defer reservation and the original request can be delivered later', async () => {
  const {env,configure}=fixture(); configure({enabled:true, default:'bot-id'});
  const sent=[];
  let available=false;
  const access=async()=>available;
  const mcp=remote([{id:'assigned',agenteDestino:'Project A'}]);
  const deliver=async(_t,_p,id)=>sent.push(id);
  assert.deepEqual(await dispatch({env,mcp,deliver,access}), {enabled:true,sent:0,uncertain:0,skipped:0,waitingForAccess:true});
  assert.deepEqual(status(env).entries, []);
  available=true;
  await Promise.all([dispatch({env,mcp,deliver,access}),dispatch({env,mcp,deliver,access})]);
  assert.deepEqual(sent, ['assigned']);
});
test('only requests explicitly assigned to this identity are delivered once',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,kind:'room',target:'room-id'}); const sent=[];
  const mcp=remote([{id:'1',agenteDestino:'Project A'},{id:'2',agenteDestino:null},{id:'3',agenteDestino:'Project B'}]);
  const deliver=async (...args)=>sent.push(args);
  assert.equal((await dispatch({env,mcp,deliver})).sent,1);
  assert.equal((await dispatch({env,mcp,deliver})).sent,0);
  assert.deepEqual(sent.map(x=>x[2]),['1']); assert.equal(status(env).entries[0].state,'sent');
});
test('ambiguous delivery is recorded and never automatically retried',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,kind:'bot',target:'bot-id'}); let count=0;
  const mcp=remote([{id:'one',agenteDestino:'Project A'}]), deliver=async()=>{count++;throw Error('lost acknowledgement');};
  assert.equal((await dispatch({env,mcp,deliver})).uncertain,1);
  await dispatch({env,mcp,deliver}); assert.equal(count,1); assert.equal(status(env).entries[0].state,'uncertain');
});
test('unassigned and reserved requests do not starve later eligible work',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,kind:'bot',target:'bot-id'}); const sent=[];
  const deliver=async (_target,_port,id)=>sent.push(id);
  const assigned=Array.from({length:101},(_,i)=>({id:`assigned-${i}`,agenteDestino:'Project A'}));
  const unassigned=Array.from({length:101},(_,i)=>({id:`other-${i}`,agenteDestino:null}));
  assert.equal((await dispatch({env,mcp:remote([...unassigned,...assigned]),deliver})).sent,100);
  assert.equal((await dispatch({env,mcp:remote([...unassigned,...assigned]),deliver})).sent,1);
  assert.equal(sent.at(-1),'assigned-100');
});
test('invalid identity, target and project port fail closed',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,kind:'bot',target:'-bad'});
  await assert.rejects(dispatch({env}),/invalid_dispatch_config/);
  configure({enabled:true,kind:'bot',target:'x'});
  await assert.rejects(dispatch({env:{...env,FYSO_OMB_PORT:''}}),/missing_project_port/);
  await assert.rejects(dispatch({env,mcp:{initialize:async()=>{},call:async()=>({solicitudes:[]})}}),/invalid_available_requests/);
});
test('concurrent polls reserve a request only once',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,kind:'bot',target:'bot-id'}); let count=0;
  const mcp=remote([{id:'one',agenteDestino:'Project A'}]);
  const deliver=async()=>{count++; await new Promise(resolve=>setTimeout(resolve,10));};
  await Promise.all([dispatch({env,mcp,deliver}),dispatch({env,mcp,deliver})]); assert.equal(count,1);
});
test('native send captures the conversation receipt and passes a stable send id',async()=>{
  const bin=fs.mkdtempSync(path.join(os.tmpdir(),'biz-bin-'));
  fs.writeFileSync(path.join(bin,'openmausbot'), '#!/bin/sh\nprintf "{\\"threadId\\":\\"thread-1\\"}\\n"\n', {mode:0o755});
  const previous=process.env.PATH; process.env.PATH=bin+path.delimiter+previous;
  try {
    const receipt=await send({kind:'room',target:'room-id'},'12345','request-1');
    assert.equal(receipt.threadId,'thread-1'); assert.match(receipt.sendId,/^biz_[a-f0-9]{64}$/);
  } finally { process.env.PATH=previous; }
});

const assigned = (id, departamentoId) => ({id, agenteDestino:'Project A', ...(departamentoId && {departamentoId})});
test('the file written before departments read as one default bot and keeps working', async()=>{
  const {env,configure}=fixture(); configure({enabled:true,kind:'bot',target:'old-bot'}); const sent=[];
  assert.deepEqual(config(env.FYSO_ROOT),{default:{kind:'bot',target:'old-bot'},departments:{}});
  await dispatch({env,mcp:remote([assigned('1','d1'),assigned('2')]),deliver:async(target,_p,id)=>sent.push([target.target,id])});
  assert.deepEqual(sent,[['old-bot','1'],['old-bot','2']]);
  assert.equal(status(env).target.target,'old-bot');
});
test('each request goes to its department bot, else the default, else it is skipped with a reason and not reserved',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,departments:{d1:'bot-d1',d2:'bot-d2'}}); const sent=[];
  const deliver=async(target,_p,id)=>sent.push([target.target,id]);
  const requests=[assigned('a','d1'),assigned('b','d2'),assigned('c','d3'),assigned('d'),{id:'e',agenteDestino:null,departamentoId:'d1'}];
  const result=await dispatch({env,mcp:remote(requests),deliver});
  assert.deepEqual(sent,[['bot-d1','a'],['bot-d2','b']]); assert.equal(result.skipped,2);
  assert.deepEqual(status(env).skipped,[{id:'c',department:'d3',reason:'department_not_mapped'},{id:'d',department:'',reason:'no_department'}]);
  assert.equal(status(env).entries.length,2); assert.equal(status(env).entries.find(x=>x.id==='a').department,'d1');
  // Mapping the department later delivers the request that was skipped.
  configure({enabled:true,default:'fallback',departments:{d1:'bot-d1'}}); sent.length=0;
  await dispatch({env,mcp:remote(requests),deliver});
  assert.deepEqual(sent,[['fallback','c'],['fallback','d']]); assert.deepEqual(status(env).skipped,[]);
});
test('a department not in the map uses the default bot; a room default is still supported',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,default:{kind:'room',target:'room-1'},departments:{d1:'bot-d1'}}); const sent=[];
  await dispatch({env,mcp:remote([assigned('a','d1'),assigned('b','d9')]),deliver:async(target,_p,id)=>sent.push([target.kind,target.target,id])});
  assert.deepEqual(sent,[['bot','bot-d1','a'],['room','room-1','b']]);
});
test('an ambiguous delivery of one department never blocks the others and is never retried',async()=>{
  const {env,configure}=fixture(); configure({enabled:true,departments:{d1:'bot-d1',d2:'bot-d2'}}); let calls=[];
  const deliver=async(target,_p,id)=>{calls.push(id); if(target.target==='bot-d1') throw Error('lost');};
  const mcp=remote([assigned('a','d1'),assigned('b','d2')]);
  assert.deepEqual(await dispatch({env,mcp,deliver}),{enabled:true,sent:1,uncertain:1,skipped:0});
  await dispatch({env,mcp,deliver}); assert.deepEqual(calls,['a','b']);
});
test('a Biz that filters by department is asked once per mapped department, only without a default bot',async()=>{
  const {env,configure}=fixture(); const asked=[];
  const mcp=filter=>({initialize:async()=>{},tools:async()=>[{name:'solicitudes_disponibles',inputSchema:{type:'object',properties:filter?{departamento_id:{type:'string'}}:{}}}],
    call:async(name,args={})=>{asked.push(args);return {agente:'Project A',solicitudes:args.departamento_id==='d1'?[assigned('a','d1')]:args.departamento_id==='d2'?[assigned('b','d2')]:[assigned('a','d1'),assigned('b','d2'),assigned('x','d3')]};}});
  const sent=[]; const deliver=async(_t,_p,id)=>sent.push(id);
  configure({enabled:true,departments:{d1:'x',d2:'y'}}); await dispatch({env,mcp:mcp(true),deliver});
  assert.deepEqual(asked,[{departamento_id:'d1'},{departamento_id:'d2'}]); assert.deepEqual(sent,['a','b']);
  // Without the filter, or with a default bot that needs every department, one unfiltered read.
  asked.length=0; configure({enabled:true,departments:{d1:'x',d2:'y',d4:'z'}}); await dispatch({env,mcp:mcp(false),deliver}); assert.deepEqual(asked,[{}]);
  asked.length=0; configure({enabled:true,default:'fb',departments:{d1:'x'}}); await dispatch({env,mcp:mcp(true),deliver}); assert.equal(asked.length,1); assert.equal(asked[0].departamento_id,undefined);
});
test('invalid department maps fail closed',()=>{
  const {env,configure}=fixture();
  for (const bad of [{enabled:true,departments:{'bad id':'x'}},{enabled:true,departments:{d1:'-x'}},{enabled:true,departments:[]},{enabled:true,default:5},{enabled:true,kind:'bot',target:'-x'}]) {
    configure(bad); assert.throws(()=>config(env.FYSO_ROOT),/invalid_dispatch_config/);
  }
  configure({enabled:true}); assert.equal(config(env.FYSO_ROOT),null);
  configure({enabled:false,default:'x'}); assert.equal(config(env.FYSO_ROOT),null);
});
