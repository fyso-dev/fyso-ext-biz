const fs = require('node:fs'), path = require('node:path');
const {createHash} = require('node:crypto');
const {dataDir, store} = require('./auth.cjs');
const {preparePrivate, writePrivate} = require('./atomic-write.cjs');
const {lockPrivate} = require('./private-lock.cjs');

const hash = inputs => createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
const refused = error => [401, 403].includes(error?.status) ||
  ['access_denied', 'context_not_supported', 'department_mismatch', 'not_connected'].includes(error?.message) ||
  ['acceso_denegado', 'departamento_inexistente', 'reauthorize_required'].includes(error?.bizCode);

async function readNote(mcp, id, department) {
  let note;
  try {
    note = await mcp.call('ver_nota', {nota_id: id});
  } catch (error) {
    if (error.bizCode === 'nota_inexistente') return null;
    throw error;
  }
  const scope = note?.alcance;
  if (note?.id !== id || typeof note.titulo !== 'string' || typeof note.cuerpo !== 'string' ||
      !['vigente', 'reemplazada', 'archivada'].includes(note.estado) ||
      !(scope?.tipo === 'organizacion' || (scope?.tipo === 'departamento' && typeof scope.departamentoId === 'string'))) {
    throw Error('invalid_response');
  }
  if (note.estado !== 'vigente' || (department && scope.tipo === 'departamento' && scope.departamentoId !== department)) return null;
  return {id, title: note.titulo, text: note.cuerpo, type: note.tipo,
    ...(typeof note.porque === 'string' && {why: note.porque}),
    department: scope.tipo === 'organizacion' ? null : {id: scope.departamentoId, name: scope.nombre},
  };
}

async function readContext(mcp, department) {
  await mcp.initialize();
  const names = new Set((await mcp.tools()).map(tool => tool.name));
  if (!names.has('buscar_contexto') || !names.has('ver_nota') || (department && !names.has('contexto'))) {
    throw Error('context_not_supported');
  }
  if (department) {
    const result = await mcp.call('contexto', {departamento_id: department});
    if (result?.departamento?.id !== department) throw Error('department_mismatch');
  }

  const seen = new Set(), notes = [];
  let page = 1;
  for (;;) {
    const result = await mcp.call('buscar_contexto', {pagina: page, ...(department && {departamento_id: department})});
    if (!Array.isArray(result?.notas) || result.pagina !== page || typeof result.hayMas !== 'boolean' ||
        (result.hayMas && (!result.notas.length || result.siguientePagina !== page + 1))) throw Error('invalid_response');
    const ids = result.notas.map(note => {
      if (typeof note?.id !== 'string' || !note.id || seen.has(note.id)) throw Error('invalid_response');
      seen.add(note.id);
      return note.id;
    });
    for (const note of await Promise.all(ids.map(id => readNote(mcp, id, department)))) {
      if (note) notes.push(note);
    }
    if (!result.hayMas) break;
    page = result.siguientePagina;
  }

  return notes;
}

/** Refresh one private view, serializing its reads and publication. */
async function syncContext({mcp, credential, env = process.env}) {
  const department = env.FYSO_BIZ_DEPARTMENT || '';
  const oauth = credential.oauth && store({env});
  const grant = oauth ? oauth.contextGrant(credential.token) : `personal-${hash([mcp.origin, credential.token])}`;
  const checkGrant = () => {
    if (oauth && (!grant || oauth.contextGrant() !== grant)) throw Error('not_connected');
  };
  checkGrant();
  const dir = path.resolve(dataDir(env), 'context', grant);
  const file = path.join(dir, `${hash([department])}.json`);
  preparePrivate(dir);
  const release = lockPrivate(`${file}.lock`, {busy:'context_sync_busy', createDirectory:false});
  try {
    checkGrant();
    const notes = await readContext(mcp, department);
    checkGrant();
    const syncedAt = new Date().toISOString();
    // Disconnect removes the grant's directory. A late refresh cannot recreate it.
    writePrivate(file, {version: 1, syncedAt, notes}, {existingDirectory:true});
    return {file, syncedAt, count: notes.length};
  } catch (error) {
    if (refused(error)) fs.rmSync(file, {force:true});
    checkGrant();
    throw error;
  } finally {
    release();
  }
}

module.exports = {syncContext};
