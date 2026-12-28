import type { Bot } from './model';

const plain = (text:string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** An `@` starts a mention at the beginning or after a space or an opening mark, never inside an address. */
const starts = (text:string, at:number) => text[at] === '@' && (at === 0 || /[\s([{«"'¿¡]/.test(text[at - 1]));
const LONGEST = 60;

/** What the person is typing after an `@`, up to the caret: where it starts and which of their bots it may be. */
export function typing(text:string, caret:number, all:Bot[]):{at:number; found:Bot[]}|undefined {
  const at = text.lastIndexOf('@', caret - 1);
  if (at < 0 || caret - at > LONGEST || !starts(text, at)) return undefined;
  const wanted = plain(text.slice(at + 1, caret));
  if (wanted.includes('\n')) return undefined;
  // The start of any word counts: «@ventas» finds «Asistente de Ventas».
  const found = all.filter(m => plain(m.nombre).startsWith(wanted) || plain(m.nombre).split(/\s+/).some(word => word.startsWith(wanted)));
  return found.length ? {at, found} : undefined;
}

/** The mentions in a text, in order. `picked` decides between two of the same name. */
export function mentioned(text:string, all:Bot[], picked?:string):{at:number; end:number; to:Bot}[] {
  const list = [...all].sort((a, b) => b.nombre.length - a.nombre.length || Number(b.id === picked) - Number(a.id === picked));
  const found = [];
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    if (!starts(text, at)) continue;
    const to = list.find(m => {
      const after = text[at + 1 + m.nombre.length];
      return text.slice(at + 1, at + 1 + m.nombre.length).toLowerCase() === m.nombre.toLowerCase() && (after === undefined || !/[\p{L}\p{N}_-]/u.test(after));
    });
    if (to) found.push({at, end:at + 1 + to.nombre.length, to});
  }
  return found;
}

/** What is asked, without the name it starts with: the thread shows whom it is for. */
export const request = (text:string, {at, end}:{at:number; end:number}) =>
  (text.slice(0, at).trim() ? text : text.slice(end).replace(/^[\s,:]+/, '')).trim();
