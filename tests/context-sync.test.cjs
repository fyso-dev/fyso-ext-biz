const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {syncContext} = require('../extensions/biz/context-sync.cjs');

const local = (t, department) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-context-sync-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  return {FYSO_DATA: path.join(root, '.data'), FYSO_BIZ_DEPARTMENT: department};
};
const organization = {tipo:'organizacion'};
const sales = {tipo:'departamento', departamentoId:'sales', nombre:'Ventas'};
const support = {tipo:'departamento', departamentoId:'support', nombre:'Soporte'};
const note = (id, alcance = organization, estado = 'vigente') => ({id, titulo:`Title ${id}`, cuerpo:`Full body of ${id}`, tipo:'contexto', estado, alcance, autor:'fixture@example.invalid'});
const current = file => JSON.parse(fs.readFileSync(file, 'utf8')).notes;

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
  const env = local(t, 'sales'), credential = 'synthetic-credential';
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
  const env = local(t), credential = 'synthetic-credential';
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
  await assert.rejects(syncContext({mcp:refused, credential:'sales-grant', env}), /department_mismatch/);
  assert.deepEqual(refused.calls, [['contexto', {departamento_id:'sales'}]]);
  const first = await syncContext({mcp:server([['one']], {one:note('one')}), credential:'sales-grant', env});
  const second = await syncContext({mcp:server([[]], {}), credential:'other-grant', env});
  assert.notEqual(first.file, second.file);
  assert.equal(current(first.file)[0].id, 'one');
  assert.deepEqual(current(second.file), []);
});
