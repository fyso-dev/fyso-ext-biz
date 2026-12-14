const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {syncContext} = require('../extensions/biz/context-sync.cjs');
const {store} = require('../extensions/biz/auth.cjs');

const local = (t, department) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-context-sync-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  return {FYSO_DATA: path.join(root, '.data'), FYSO_BIZ_DEPARTMENT: department, FYSO_BIZ_URL:'https://biz.example.invalid'};
};
const organization = {tipo:'organizacion'};
const sales = {tipo:'departamento', departamentoId:'sales', nombre:'Ventas'};
const support = {tipo:'departamento', departamentoId:'support', nombre:'Soporte'};
const note = (id, alcance = organization, estado = 'vigente') => ({id, titulo:`Title ${id}`, cuerpo:`Full body of ${id}`, tipo:'contexto', estado, alcance, autor:'fixture@example.invalid'});
const current = file => JSON.parse(fs.readFileSync(file, 'utf8')).notes;
const personal = token => ({token, oauth:false});
const connected = token => ({token, oauth:true});

function server(pages, notes, {department = 'sales', failPage} = {}) {
  const calls = [];
  return {
    calls, origin:'https://biz.example.invalid', initialize:async () => {},
    tools:async () => ['contexto', 'buscar_contexto', 'ver_nota'].map(name => ({name})),
    async call(name, args) {
      calls.push([name, args]);
      if (name === 'contexto') return {departamento:{id:department}};
      if (name === 'ver_nota') {
        if (!notes[args.nota_id]) throw Object.assign(Error('tool_denied'), {bizCode:'nota_inexistente'});
        return notes[args.nota_id];
      }
      assert.equal(name, 'buscar_contexto');
      const page = args.pagina;
      if (page === failPage) throw Error('connection_failed');
      const more = page < pages.length;
      return {pagina:page, notas:pages[page - 1].map(id => ({id})), hayMas:more, ...(more && {siguientePagina:page + 1})};
    },
  };
}

test('refreshes all pages with complete authorized notes and replaces the old copy', async t => {
  const env = local(t, 'sales'), credential = personal('synthetic-credential');
  const wiki = path.join(env.FYSO_DATA, '..', 'project', 'wiki');
  fs.mkdirSync(wiki, {recursive:true});
  const localNote = path.join(wiki, 'local.md');
  fs.writeFileSync(localNote, 'local knowledge');
  const mcp = server([['org', 'd1', 'foreign'], ['archive', 'vanishing']], {
    org:note('org'), d1:note('d1', sales), foreign:note('foreign', support), archive:note('archive', sales, 'archivada'),
  });
  const first = await syncContext({mcp, credential, env});
  assert.deepEqual(mcp.calls.filter(([name]) => name === 'buscar_contexto'), [
    ['buscar_contexto', {pagina:1, departamento_id:'sales'}], ['buscar_contexto', {pagina:2, departamento_id:'sales'}],
  ]);
  assert.equal(first.count, 2);
  assert.deepEqual(current(first.file).map(({id, text, department}) => [id, text, department]), [
    ['org', 'Full body of org', null], ['d1', 'Full body of d1', {id:'sales', name:'Ventas'}],
  ]);
  assert.equal(fs.statSync(first.file).mode & 0o077, 0);
  assert.doesNotMatch(fs.readFileSync(first.file, 'utf8'), /fixture@example\.invalid|synthetic-credential/);

  const second = await syncContext({mcp:server([['d2']], {d2:note('d2', sales)}), credential, env});
  assert.equal(second.file, first.file);
  assert.deepEqual(current(first.file).map(row => row.id), ['d2']);
  assert.equal(fs.readFileSync(localNote, 'utf8'), 'local knowledge');
});

test('a partial or repeated page leaves the previous complete snapshot intact', async t => {
  const env = local(t), credential = personal('synthetic-credential');
  const first = await syncContext({mcp:server([['original']], {original:note('original')}), credential, env});
  const stored = fs.readFileSync(first.file, 'utf8');
  const broken = server([['new'], ['other']], {new:note('new')}, {failPage:2});
  await assert.rejects(syncContext({mcp:broken, credential, env}), /connection_failed/);
  const repeat = server([['new'], ['new']], {new:note('new')});
  await assert.rejects(syncContext({mcp:repeat, credential, env}), /invalid_response/);
  assert.equal(fs.readFileSync(first.file, 'utf8'), stored);
});

test('the selected department must be granted and different credentials get different copies', async t => {
  const env = local(t, 'sales');
  const refused = server([[]], {}, {department:'support'});
  await assert.rejects(syncContext({mcp:refused, credential:personal('sales-grant'), env}), /department_mismatch/);
  assert.deepEqual(refused.calls, [['contexto', {departamento_id:'sales'}]]);
  const first = await syncContext({mcp:server([['one']], {one:note('one')}), credential:personal('sales-grant'), env});
  const second = await syncContext({mcp:server([[]], {}), credential:personal('other-grant'), env});
  assert.notEqual(first.file, second.file);
  assert.equal(current(first.file)[0].id, 'one');
  assert.deepEqual(current(second.file), []);
});

function oldGrant(env, token = 'agent-original') {
  const dir = path.join(env.FYSO_DATA, 'ext', 'biz');
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, 'oauth.json'), JSON.stringify({
    origin:env.FYSO_BIZ_URL, clientId:'agent-client', accessToken:token, refreshToken:'agent-refresh',
    expiresAt:Date.now() + 3600000, connectedAt:'2026-12-14T05:00:00Z',
  }));
}

test('OAuth refresh replaces the same copy and definitive grant rejection removes only that connection', async t => {
  const env = local(t);
  oldGrant(env);
  let permitRenewal = true;
  const auth = store({env, transport:async url => {
    if (url.endsWith('/.well-known/oauth-authorization-server')) return Response.json({
      authorization_endpoint:`${env.FYSO_BIZ_URL}/oauth/authorize`, token_endpoint:`${env.FYSO_BIZ_URL}/oauth/token`,
      registration_endpoint:`${env.FYSO_BIZ_URL}/oauth/register`, code_challenge_methods_supported:['S256'],
    });
    assert.equal(url, `${env.FYSO_BIZ_URL}/oauth/token`);
    if (!permitRenewal) return Response.json({error:'invalid_grant'}, {status:400});
    return Response.json({access_token:'agent-renewed', token_type:'bearer', refresh_token:'rotated'});
  }});
  const first = await syncContext({mcp:server([['old']], {old:note('old')}), credential:connected('agent-original'), env});
  const token = await auth.refreshAccessToken('agent-original');
  const second = await syncContext({mcp:server([['current']], {current:note('current')}), credential:connected(token), env});
  assert.equal(second.file, first.file);
  assert.deepEqual(current(first.file).map(n => n.id), ['current']);
  const unrelated = await syncContext({mcp:server([[]], {}), credential:personal('personal'), env});
  permitRenewal = false;
  await assert.rejects(auth.refreshAccessToken(token), /access_denied/);
  assert.equal(fs.existsSync(second.file), false);
  assert.equal(fs.existsSync(unrelated.file), true);
});

test('fresh OAuth consent removes the previous connection without touching personal copies', async t => {
  const env = local(t);
  oldGrant(env);
  const auth = store({env, transport:async url => url.endsWith('/oauth/token')
    ? Response.json({access_token:'new-consent', token_type:'bearer', refresh_token:'fresh'})
    : Response.json({authorization_endpoint:`${env.FYSO_BIZ_URL}/oauth/authorize`, token_endpoint:`${env.FYSO_BIZ_URL}/oauth/token`,
      registration_endpoint:`${env.FYSO_BIZ_URL}/oauth/register`, code_challenge_methods_supported:['S256']})});
  const previous = await syncContext({mcp:server([['old']], {old:note('old')}), credential:connected('agent-original'), env});
  const personalCopy = await syncContext({mcp:server([[]], {}), credential:personal('personal'), env});
  await auth.finish({origin:env.FYSO_BIZ_URL, scope:'mcp', clientId:'agent-client', redirectUri:'http://localhost/callback', verifier:'fixture'}, 'new-code');
  assert.equal(fs.existsSync(previous.file), false);
  assert.equal(fs.existsSync(personalCopy.file), true);
  const next = await syncContext({mcp:server([[]], {}), credential:connected(await auth.accessToken()), env});
  assert.notEqual(next.file, previous.file);
});

test('a scope refusal removes only that snapshot and keeps unrelated scope copies', async t => {
  const env = local(t, 'sales'), credential = personal('agent');
  const broad = await syncContext({mcp:server([['org']], {org:note('org')}), credential, env:{...env, FYSO_BIZ_DEPARTMENT:''}});
  const scoped = await syncContext({mcp:server([['sales']], {sales:note('sales', sales)}), credential, env});
  const denied = server([[]], {}, {department:'support'});
  await assert.rejects(syncContext({mcp:denied, credential, env}), /department_mismatch/);
  assert.equal(fs.existsSync(scoped.file), false);
  assert.equal(fs.existsSync(broad.file), true);
});

test('logout retires the copy and an in-flight refresh cannot restore it', async t => {
  const env = local(t), credential = connected('agent-original');
  oldGrant(env);
  const first = await syncContext({mcp:server([['old']], {old:note('old')}), credential, env});
  const inFlight = server([['old']], {old:note('old')});
  const blocked = Promise.withResolvers(), started = Promise.withResolvers();
  inFlight.initialize = () => { started.resolve(); return blocked.promise; };
  const refresh = syncContext({mcp:inFlight, credential, env});
  await started.promise;
  store({env}).logout();
  assert.equal(fs.existsSync(first.file), false);
  blocked.resolve();
  await assert.rejects(refresh, /not_connected/);
  assert.equal(fs.existsSync(first.file), false);
});

test('a slow refresh owns the view until it finishes, and a dead writer is recoverable', async t => {
  const env = local(t), credential = personal('agent');
  const slow = server([['old']], {old:note('old')});
  const fast = server([['new']], {new:note('new')});
  const blocked = Promise.withResolvers(), started = Promise.withResolvers();
  slow.initialize = () => { started.resolve(); return blocked.promise; };
  const refresh = syncContext({mcp:slow, credential, env});
  await started.promise;
  await assert.rejects(syncContext({mcp:fast, credential, env}), /context_sync_busy/);
  assert.deepEqual(fast.calls, []);
  blocked.resolve();
  const first = await refresh;
  const lock = `${first.file}.lock`;
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.interrupted.json'), JSON.stringify({pid:2 ** 31 - 1}));
  const next = await syncContext({mcp:fast, credential, env});
  assert.equal(first.file, next.file);
  assert.deepEqual(current(next.file).map(n => n.id), ['new']);
  assert.equal(fs.existsSync(lock), false);
});
