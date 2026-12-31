// Shared context in the panel: the notes of a department read through `buscar_contexto`, and the
// "share from the wiki" flow. A wiki page (`project/wiki/`, the folder the SilverBullet extension
// and Dagu's wiki use) stays local unless a person shares one fact from it as a Biz note.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {execFileSync} = require('node:child_process');

// Biz's limits (fyso-business src/modules/contexto-compartido/crear-nota.ts).
const MAX_TITLE = 200, MAX_BODY = 4000, MAX_WHY = 4000;
const TYPES = ['decision', 'contexto', 'aprendizaje'];
const WIKI_DIR = 'project/wiki', MAX_PAGES = 500, MAX_DEPTH = 6, MAX_PAGE_BYTES = 256 * 1024;
const LIST_LIMIT = 20, LIST_PAGES = 5;
// What `crear_nota` answers with a code.
const SHARE_REFUSALS = ['acceso_denegado', 'departamento_inexistente', 'parece_secreto', 'no_durable', 'falta_porque', 'nota_parecida', 'parametro_invalido', 'departamento_requerido',
  'datos_personales', 'ya_rechazada'];

const wikiRoot = (env = process.env) => path.resolve(env.FYSO_ROOT || process.cwd(), WIKI_DIR);

/** A relative page path inside the wiki, or null: no traversal, no hidden or non-markdown file. */
function safeRelative(value) {
  if (typeof value !== 'string' || !value || value.length > 300 || /[\0\\]/.test(value) || path.isAbsolute(value) || /^[a-z]:/i.test(value)) return null;
  const parts = value.split('/');
  if (parts.length > MAX_DEPTH || parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) return null;
  return /\.md$/i.test(value) ? parts.join('/') : null;
}

/** The markdown pages of the wiki, confined to its folder. Symbolic links are never followed. */
function listPages(env = process.env) {
  const root = wikiRoot(env), pages = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (pages.length >= MAX_PAGES) return;
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (depth < MAX_DEPTH) walk(full, depth + 1); }
      else if (entry.isFile() && safeRelative(path.relative(root, full).split(path.sep).join('/'))) pages.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root, 1);
  return pages;
}

/** The content of one page, or null when it is not a regular markdown file inside the wiki. */
function readPage(relative, env = process.env) {
  const safe = safeRelative(relative);
  if (!safe) return null;
  try {
    const root = fs.realpathSync(wikiRoot(env)), file = path.join(root, ...safe.split('/'));
    if (fs.lstatSync(file).isSymbolicLink()) return null;
    const real = fs.realpathSync(file), inside = path.relative(root, real);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size > MAX_PAGE_BYTES) return null;
    return {path: safe, text: fs.readFileSync(real, 'utf8')};
  } catch { return null; }
}

const clip = (text, max) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1), space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/**
 * What a page proposes as a note: its heading as the title and its first paragraph as the text,
 * trimmed to Biz's limits. No model is involved; the person reviews and edits it.
 */
function proposal(page) {
  const body = page.text.replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(body)?.[1];
  const paragraph = body.split(/\n\s*\n/).map(block => block.trim())
    .find(block => block && !/^(#{1,6}\s|```|---|\|)/.test(block)) || '';
  const fallback = path.posix.basename(page.path, '.md').replace(/[-_]+/g, ' ');
  return {path: page.path, title: clip(heading || fallback, MAX_TITLE), text: clip(paragraph.replace(/\s*\n\s*/g, ' '), MAX_BODY)};
}

/** Scan the exact text to share with the project's pinned gitleaks, as the team publication does. */
function scanText(parts, root, run = execFileSync) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-note-scan-'));
  try {
    parts.forEach((text, index) => fs.writeFileSync(path.join(dir, `part-${index}.txt`), text, {mode: 0o600}));
    run('mise', ['exec', '--', 'gitleaks', 'dir', dir, '--no-banner', '--redact', '--exit-code', '10'],
      {cwd: root, stdio: 'ignore', windowsHide: true, timeout: 60_000});
  } catch (error) {
    throw Error(error.status === 10 ? 'secret_detected' : 'secret_scan_failed');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

const str = value => typeof value === 'string' ? value : '';

/** Validate the body of a share request; returns the note arguments or throws `invalid_input`. */
function parseShare(data) {
  const title = str(data?.title).trim(), text = str(data?.text).trim(), why = str(data?.why).trim();
  if (!safeRelative(data?.path) || !str(data?.department).trim() || data.department.length > 200 || !TYPES.includes(data.type) ||
      !title || title.length > MAX_TITLE || !text || text.length > MAX_BODY || why.length > MAX_WHY || (data.type === 'decision' && !why)) throw Error('invalid_input');
  return {path: data.path, department: data.department, type: data.type, title, text, why};
}

/** Notes of a department plus the organization's, newest first, with who wrote them and from which request. */
async function listNotes(mcp, {department = '', query = '', type = ''}, tools) {
  const names = new Set(tools.map(tool => tool.name));
  if (!names.has('buscar_contexto')) throw Error('context_not_supported');
  const search = query.trim().slice(0, 500);
  if (type && !TYPES.includes(type)) throw Error('invalid_input');
  let name = '';
  if (department) {
    const context = await mcp.call('contexto', {departamento_id: department});
    if (context?.departamento?.id !== department || typeof context.departamento.nombre !== 'string') throw Error('department_mismatch');
    name = context.departamento.nombre;
  }
  const notes = [], documents = [];
  let more = false, unavailable = false;
  for (let page = 1; page <= LIST_PAGES && notes.length < LIST_LIMIT; page++) {
    const result = await mcp.call('buscar_contexto', {...(search && {consulta: search}), ...(department && {departamento_id: department}), pagina: page});
    if (!Array.isArray(result?.notas)) throw Error('invalid_response');
    const mine = scope => scope === null || scope === undefined || !department || scope === name;
    for (const note of result.notas) if (note && typeof note.id === 'string' && mine(note.departamento) && (!type || note.tipo === type)) notes.push(note);
    if (page === 1) {
      for (const piece of Array.isArray(result.fragmentos) ? result.fragmentos : []) {
        if (mine(piece.departamento)) documents.push({id: str(piece.documentoId), title: str(piece.titulo), file: str(piece.nombreArchivo), department: piece.departamento ?? null, excerpt: str(piece.contenido).slice(0, 600)});
      }
      unavailable = result.documentosNoDisponibles === true;
    }
    more = result.hayMas === true;
    if (!more) break;
  }
  const shown = notes.slice(0, LIST_LIMIT);
  const full = names.has('ver_nota') ? await Promise.all(shown.map(note => mcp.call('ver_nota', {nota_id: note.id}).catch(() => null))) : [];
  return {
    department: name || null,
    notes: shown.map((note, index) => {
      const detail = full[index];
      return {id: note.id, type: str(note.tipo), title: str(note.titulo), text: str(detail?.cuerpo) || str(note.extracto), why: str(detail?.porque) || undefined,
        department: note.departamento ?? null, createdAt: str(note.creadaEn), author: str(detail?.autor) || undefined,
        byAgent: detail?.generadaPorAgente === true, request: str(detail?.solicitudOrigenId) || undefined};
    }),
    documents: documents.slice(0, 3), documentsUnavailable: unavailable, more: more || notes.length > LIST_LIMIT,
  };
}

/** What `crear_nota` answered: the note, or, in a Biz where a person approves first, the proposal that waits. Null when it is neither. */
function shareResult(result, type) {
  if (typeof result?.propuesta?.id === 'string') return {pending: true, id: result.propuesta.id, expiresAt: str(result.propuesta.venceEl)};
  return typeof result?.id === 'string' ? {id: result.id, type: result.tipo || type} : null;
}

/** One page of the proposals of the person whose connection `mcp` is (theirs and their bots'), newest first, with no note text. */
async function listProposals(mcp, page = 1) {
  if (!(await mcp.tools()).some(tool => tool.name === 'listar_propuestas_contexto')) throw Error('proposals_not_supported');
  const result = await mcp.call('listar_propuestas_contexto', {de: 'mias', pagina: page});
  if (!Array.isArray(result?.propuestas)) throw Error('invalid_response');
  return {
    proposals: result.propuestas.filter(item => typeof item?.id === 'string').map(item => ({id: item.id, action: str(item.accion), title: str(item.titulo),
      department: typeof item.departamento === 'string' ? item.departamento : null, state: str(item.estado), bot: str(item.bot) || undefined,
      reason: str(item.motivo) || undefined, createdAt: str(item.creadaEn), expiresAt: str(item.venceEl)})),
    page, more: result.hayMas === true,
  };
}

module.exports = {MAX_TITLE, MAX_BODY, TYPES, SHARE_REFUSALS, safeRelative, listPages, readPage, proposal, scanText, parseShare, shareResult, listNotes, listProposals, wikiRoot};
