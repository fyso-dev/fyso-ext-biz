const path = require('node:path');
const {createHash} = require('node:crypto');
const {dataDir} = require('./auth.cjs');
const {writePrivate} = require('./atomic-write.cjs');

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

/** Refresh the private copy for the credential and department that made the reads. */
async function syncContext({mcp, credential, env = process.env}) {
  const department = env.FYSO_BIZ_DEPARTMENT || '';
  const key = createHash('sha256').update(JSON.stringify([mcp.origin, credential, department])).digest('hex');
  const file = path.resolve(dataDir(env), 'context', `${key}.json`);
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

  const syncedAt = new Date().toISOString();
  writePrivate(file, {version: 1, syncedAt, notes});
  return {file, syncedAt, count: notes.length};
}

module.exports = {syncContext};
