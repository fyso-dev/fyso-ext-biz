const {test} = require('node:test');
const assert = require('node:assert/strict');
const {anchorBelongs,client,collect,endpoint,vision,failureOf,krProgress,normalizeVision} = require('../extensions/biz/biz.cjs');
const text = data=>({content:[{type:'text',text:JSON.stringify(data)}]});
function fixture({deny=false,sse=false}={}) {
  const calls=[];
  const transport=async (url,options)=>{
    const request=JSON.parse(options.body);calls.push({url,options,request});
    const {method,params}=request;let result;
    if(method==='notifications/initialized') return new Response(null,{status:202});
    if(method==='initialize') result={protocolVersion:'2025-03-26'};
    if(method==='tools/list') result={tools:[{name:'contexto'},{name:'listar_solicitudes'},{name:'vision_objetivo',annotations:{readOnlyHint:true}}]};
    if(method==='tools/call') {
      if(deny) return new Response(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{isError:true,content:[{type:'text',text:'SECRET unauthorized data'}]}}));
      if(params.name==='contexto') result=text(params.arguments.departamento_id ? {departamento:{id:'d1',nombre:'Demo'},kpis:[{id:'k1',nombre:'Sales',valor_actual:null,umbral:0,umbral_max:5}],objetivos:[{id:'o1',nombre:'Grow',estado:'activo',keyResults:[{id:'kr1',kpi_id:'k1',valor_actual:0,meta:10}]}]} : {departamentos_disponibles:[{id:'d1',nombre:'Demo'}]});
      if(params.name==='listar_solicitudes') result=text({local:[{id:'r1',titulo:'Own',departamentoId:'d1',keyResultId:'kr1'},{id:'r2',titulo:'Other',departamentoId:'d2'}]});
      if(params.name==='vision_objetivo') result=text({objetivo:{id:'o1',nombre:'Grow'},palancas:[{id:'p1',titulo:'Improve',queHace:'Act',hipotesis:'Result',asignacion:{a:'cualquier_agente'},ultimasSolicitudes:[{id:'r1',titulo:'Work'}]}],decisionesAbiertas:[]});
    }
    const body=JSON.stringify({jsonrpc:'2.0',id:request.id,result});
    return new Response(sse?`event: message\ndata: ${body}\n\n`:body,{headers:{'content-type':sse?'text/event-stream':'application/json'}});
  };
  return {mcp:client('https://example.invalid','TEST_ONLY',transport),calls};
}
test('rejects origins that could redirect or expose the token',()=>{
  for(const origin of ['http://example.invalid','https://user:pass@example.invalid','https://example.invalid/api/mcp','https://example.invalid?x=1']) assert.throws(()=>endpoint(origin));
});
test('discovers departments before selecting a scope; exposes no token',async()=>{
  const {mcp,calls}=fixture();const data=await collect(mcp);
  assert.equal(data.departments[0].id,'d1');assert.equal(data.department,'');assert.equal(data.capabilities.levers,'available');assert.ok(!JSON.stringify(data).includes('TEST_ONLY'));
  assert.ok(calls.every(c=>c.options.redirect==='error'));assert.ok(calls.every(c=>!c.request.method.startsWith('tools/')||!c.request.params.name||['contexto','listar_solicitudes'].includes(c.request.params.name)));
});
test('preserves null vs zero, KR links, and selected-department request filtering',async()=>{
  const {mcp}=fixture();const data=await collect(mcp,'d1');
  assert.equal(data.kpis[0].value,null);assert.equal(data.kpis[0].target,0);assert.equal(data.kpis[0].targetMax,5);assert.equal(data.objectives[0].keyResults[0].value,0);
  assert.deepEqual(data.requests.map(r=>r.id),['r1']);assert.equal(data.requests[0].krId,'kr1');
});
test('reads native vision and lever requests using the live MCP shape over SSE',async()=>{
  const {mcp,calls}=fixture({sse:true});const plan=await vision(mcp,'o1');assert.equal(plan.levers[0].name,'Improve');assert.equal(plan.levers[0].requests[0].name,'Work');assert.equal(plan.levers[0].assignment,'cualquier_agente');assert.ok(calls.some(c=>c.request.params?.name==='vision_objetivo'));
});
test('denied scope fails closed without propagating remote text',async()=>{
  const {mcp}=fixture({deny:true});await assert.rejects(collect(mcp,'d2'),{message:'tool_denied'});
});
test('a mismatched department is never rendered as selected context',async()=>{
  const {mcp}=fixture();await assert.rejects(collect(mcp,'d2'),{message:'department_mismatch'});
});
test('optional request failure remains explicit while context succeeds',async()=>{
  const mcp={initialize:async()=>{},tools:async()=>[{name:'contexto'},{name:'listar_solicitudes'}],call:async(name)=>{if(name==='listar_solicitudes')throw Error('denied');return {departamento:{id:'d1'},kpis:[],objetivos:[]};}};
  const data=await collect(mcp,'d1');assert.equal(data.capabilities.requests,'failed');assert.deepEqual(data.warnings,['requests']);assert.equal(data.capabilities.levers,'unavailable');
});

test('nested result limits are explicit instead of silently hiding KRs',async()=>{
  const mcp={initialize:async()=>{},tools:async()=>[{name:'contexto'}],call:async()=>({departamento:{id:'d1'},objetivos:[{id:'o1',keyResults:Array.from({length:101},(_,i)=>({id:String(i)}))}]})};
  const data=await collect(mcp,'d1');assert.equal(data.objectives[0].keyResults.length,100);assert.equal(data.truncated,true);
});

test('key results come from listar_objetivos, matching the real contexto and listar_objetivos contracts',async()=>{
  const calls=[];
  const mcp={initialize:async()=>{},tools:async()=>[{name:'contexto'},{name:'listar_objetivos'}],call:async(name,args)=>{
    calls.push({name,args});
    if(name==='contexto')return {departamento:{id:'d1',nombre:'Demo'},kpis:[],objetivos:[{id:'o1',nombre:'Grow',key_results:1}]};
    return [{id:'o1',nombre:'Grow',estado:'activo',keyResults:[{id:'kr1',kpi_id:'k1',nombre:'Sales',valor_inicial:80,valor_actual:90,meta:100,estado:'activo'}]}];
  }};
  const data=await collect(mcp,'d1');
  assert.deepEqual(calls.find(c=>c.name==='listar_objetivos').args,{departamento_id:'d1'});
  assert.equal(data.capabilities.keyResults,'available');
  assert.equal(data.objectives[0].progress,0.5);
  assert.equal(data.objectives[0].keyResults.length,1);assert.equal(data.objectives[0].keyResults[0].id,'kr1');assert.equal(data.objectives[0].keyResults[0].progress,0.5);
});

test('anchorBelongs reads a KR from listar_objetivos, since the real contexto only counts key_results',async()=>{
  const mcp=(shape=a=>a)=>({initialize:async()=>{},call:async(name,args)=>{
    if(name==='contexto')return {departamento:{id:'d1'},objetivos:[{id:'o1',key_results:1},{id:'o2',key_results:1}]};
    assert.deepEqual(args,{departamento_id:'d1'});
    return shape([{id:'o1',keyResults:[{id:'kr1'}]},{id:'o2',departamento_id:'d1',keyResults:[{id:'kr2'}]},{id:'o3',departamento_id:'d9',keyResults:[{id:'kr3'}]}]);
  }});
  for(const shape of [a=>a,a=>({objetivos:a})]){
    assert.equal(await anchorBelongs(mcp(shape),{department:'d1',objective:'o1',kr:'kr1'}),true);
    assert.equal(await anchorBelongs(mcp(shape),{department:'d1',objective:'o2',kr:'kr2'}),true);
    assert.equal(await anchorBelongs(mcp(shape),{department:'d1',objective:'o1',kr:'kr2'}),false,'a KR of another objective');
    assert.equal(await anchorBelongs(mcp(shape),{department:'d1',objective:'o3',kr:'kr3'}),false,'an objective that contexto does not list for the department');
    assert.equal(await anchorBelongs(mcp(shape),{department:'d1',objective:'o1'}),true);
  }
  const missing={initialize:async()=>{},call:async name=>name==='contexto'?{departamento:{id:'d1'},objetivos:[{id:'o1'}]}:[]};
  assert.equal(await anchorBelongs(missing,{department:'d1',objective:'o1',kr:'kr1'}),false,'an objective listar_objetivos does not return');
});

test('a panel action failure is coded: its own codes stay, an HTTP error keeps its status, anything else is not "could not reach Biz"',()=>{
  assert.deepEqual(failureOf(Error('connection_failed')),{code:'connection_failed',detail:''});
  assert.deepEqual(failureOf(Error('uncommitted_changes')),{code:'uncommitted_changes',detail:''});
  assert.deepEqual(failureOf(Object.assign(Error('Request failed'),{status:503})),{code:'biz_http_error',detail:' (HTTP 503)'});
  assert.deepEqual(failureOf(Object.assign(Error('remote_error'),{bizCode:'acceso_denegado'}),{panel:true}),{code:'acceso_denegado',detail:''});
  assert.deepEqual(failureOf(Object.assign(Error('access_denied'),{status:401,bizCode:'reauthorize_required'})),{code:'access_denied',detail:' (reauthorize_required)'});
  for(const error of [new TypeError('x is not a function'),Error('Command failed: git commit'),Object.assign(Error('weird'),{status:'nope'}),null,undefined])assert.equal(failureOf(error).code,'operation_failed');
  assert.ok(['biz_http_error','operation_failed'].every(code=>require('../extensions/biz/biz.cjs').ERRORS.includes(code)));
});

test('a JSON-RPC refusal keeps Biz\'s code and never its text', async () => {
  const transport = async (url, options) => {
    const {id} = JSON.parse(options.body);
    return new Response(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32000, message: 'acceso_denegado: SECRET la credencial no tiene departamentos vigentes.'}}), {headers: {'content-type': 'application/json'}});
  };
  const error = await client('https://example.invalid', 'TEST_ONLY', transport).initialize().catch(e => e);
  assert.equal(error.message, 'remote_error');
  assert.equal(error.bizCode, 'acceso_denegado');
});

test('the panel workflow passes its selected Biz id and the local department separately', t => {
  const fs = require('node:fs'), path = require('node:path');
  const sync = require('../extensions/biz/teams-sync.cjs');
  const {publishDepartment} = require('../extensions/biz/biz.cjs');
  const {yamlModule} = require('../extensions/biz/team.cjs');
  const workflow = yamlModule().parse(fs.readFileSync(path.join(__dirname, '../project/workflows/ext-biz-team.yaml'), 'utf8'));
  const params = Object.assign({}, ...workflow.params);
  assert.equal(params.FYSO_BIZ_DEPARTMENT_ID, '');
  const mcp = {}, root = 'fixture';
  const publish = t.mock.method(sync, 'publish', () => ({}));
  for (const id of ['', 'd4']) {
    publishDepartment(mcp, {...params, FYSO_BIZ_LOCAL_DEPARTMENT: 'Local', FYSO_BIZ_DEPARTMENT_ID: id}, root);
    assert.deepEqual(publish.mock.calls.at(-1).arguments, [{mcp, root, department: 'Local', departmentId: id}]);
  }
});

test('KR progress mirrors Biz: (current - initial) / (target - initial) clamped, binary and degenerate cases',()=>{
  assert.equal(krProgress(80,90,100),0.5);
  assert.equal(krProgress(10,7.5,5),0.5);            // decreasing metric
  assert.equal(krProgress(80,70,100),0);              // moved away: clamped
  assert.equal(krProgress(80,120,100),1);             // overshoot: clamped
  assert.equal(krProgress(0,0.5,1),0);                // binary
  assert.equal(krProgress(0,1,1),1);
  assert.equal(krProgress(5,5,5),1);                  // target == initial
  assert.equal(krProgress(5,4,5),0);
  assert.equal(krProgress(null,10,100),0);            // no baseline yet
  assert.equal(krProgress(0,null,100),0);
});
test('overview carries the initial value and computes KR and objective progress server side; it has no levers field',async()=>{
  const mcp={initialize:async()=>{},tools:async()=>[{name:'contexto'}],call:async()=>({departamento:{id:'d1'},kpis:[],objetivos:[
    {id:'o1',nombre:'Grow',keyResults:[{id:'a',kpi_id:'k',valor_inicial:80,valor_actual:90,meta:100},{id:'b',kpi_id:'k',valor_inicial:10,valor_actual:7.5,meta:5},{id:'c',kpi_id:'k',valor_inicial:0,valor_actual:0,meta:1}]},
    {id:'o2',nombre:'Empty',keyResults:[]}]})};
  const data=await collect(mcp,'d1'),[o1,o2]=data.objectives;
  assert.deepEqual(o1.keyResults.map(k=>[k.initial,k.progress]),[[80,0.5],[10,0.5],[0,0]]);
  assert.equal(o1.progress,1/3);assert.equal(o2.progress,0);
  assert.ok(!('levers' in data));
});
// Biz's `contexto` counts the key results of an objective (`key_results: 2`); `listar_objetivos` carries them.
const summarized = () => {
  const calls=[];
  return {calls,mcp:{initialize:async()=>{},tools:async()=>[{name:'contexto'},{name:'listar_objetivos'}],call:async(name,args)=>{
    calls.push([name,args]);
    if(name==='contexto') return {departamento:{id:'d1',nombre:'Ventas'},kpis:[],objetivos:[{id:'o1',nombre:'Grow',key_results:2},{id:'o2',nombre:'Empty',key_results:0}]};
    if(name==='listar_objetivos') return [{id:'o1',keyResults:[{id:'a',nombre:'A',kpi_id:'k',valor_inicial:80,valor_actual:90,meta:100,estado:'activo'},{id:'b',nombre:'B',kpi_id:'k',valor_inicial:6,valor_actual:4,meta:2,estado:'activo'}]},{id:'o2',keyResults:[]}];
    throw Error('unexpected '+name);
  }}};
};
test('key results come from listar_objetivos when contexto only counts them',async()=>{
  const {mcp,calls}=summarized(),data=await collect(mcp,'d1'),[o1,o2]=data.objectives;
  assert.deepEqual(o1.keyResults.map(k=>[k.name,k.initial,k.value,k.target,k.progress]),[['A',80,90,100,0.5],['B',6,4,2,0.5]]);
  assert.equal(o1.progress,0.5);assert.equal(o2.progress,0);
  assert.deepEqual(calls.find(c=>c[0]==='listar_objetivos'),['listar_objetivos',{departamento_id:'d1'}]);
  assert.deepEqual(data.warnings,[]);
});
test('a failed listar_objetivos keeps the context and warns',async()=>{
  const {mcp}=summarized(),call=mcp.call;
  mcp.call=async(name,args)=>{ if(name==='listar_objetivos') throw Error('tool_denied'); return call(name,args); };
  const data=await collect(mcp,'d1');
  assert.deepEqual(data.objectives[0].keyResults,[]);assert.deepEqual(data.warnings,['keyResults']);
});
test('a key result is anchored only on an objective that has it, whichever shape contexto answers with',async()=>{
  assert.equal(await anchorBelongs(summarized().mcp,{department:'d1',objective:'o1',kr:'a'}),true);
  assert.equal(await anchorBelongs(summarized().mcp,{department:'d1',objective:'o1',kr:'zzz'}),false);
  assert.equal(await anchorBelongs(summarized().mcp,{department:'d1',objective:'o2',kr:'a'}),false);
  const inline={initialize:async()=>{},call:async()=>({objetivos:[{id:'o1',keyResults:[{id:'a'}]}]})};
  assert.equal(await anchorBelongs(inline,{department:'d1',objective:'o1',kr:'a'}),true);
});
test('a chosen department keeps the others pickable: Biz lists them only while none is chosen',async()=>{
  const calls=[];
  const mcp={initialize:async()=>{},tools:async()=>[{name:'contexto'}],call:async(name,args)=>{
    calls.push(args);
    return args.departamento_id ? {departamento:{id:'d2',nombre:'Operaciones'},kpis:[],objetivos:[]}
      : {departamentos_disponibles:[{id:'d1',nombre:'Ventas'},{id:'d2',nombre:'Operaciones'}]};
  }};
  const data=await collect(mcp,'d2');
  assert.deepEqual(data.departments.map(d=>d.id),['d1','d2']);assert.equal(data.department,'d2');
  // When that second read fails the chosen department is still shown.
  const broken={...mcp,call:async(name,args)=>{ if(!args.departamento_id) throw Error('tool_denied'); return mcp.call(name,args); }};
  assert.deepEqual((await collect(broken,'d2')).departments.map(d=>d.id),['d2']);
});
test('vision exposes the lever trigger: single, recurring or unknown',()=>{
  const plan=normalizeVision({objetivo:{id:'o1',nombre:'G'},palancas:[{id:'a',disparo:{tipo:'unico'}},{id:'b',disparo:{tipo:'recurrente',repeticion:{tipo:'diaria'}}},{id:'c'}]});
  assert.deepEqual(plan.levers.map(l=>l.trigger),['single','recurring','']);
});
