import type { Page, Thread } from './model';

/** Who can be mentioned: one of this person's own bots, by name, or the bot of somebody else in the thread, whichever they choose. */
export type Mention = { key:string; name:string; para:string; bot?:string };
export function mentions(page:Page, thread:Thread, theirs:(name:string) => string):Mention[] {
  const others = page.personas.filter(p => p.bot && p.id !== page.yo.id && thread.personas.includes(p.id));
  return [...page.bots.map(b => ({key:b.id, name:b.nombre, para:page.yo.id, bot:b.id})), ...others.map(p => ({key:p.id, name:theirs(p.nombre), para:p.id}))];
}

const plain = (text:string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** An `@` starts a mention at the beginning or after a space or an opening mark, never inside an address. */
const starts = (text:string, at:number) => text[at] === '@' && (at === 0 || /[\s([{«"'¿¡]/.test(text[at - 1]));
const LONGEST = 60;

/** What the person is typing after an `@`, up to the caret: where it starts and the names it may be. */
export function typing(text:string, caret:number, all:Mention[]):{at:number; found:Mention[]}|undefined {
  const at = text.lastIndexOf('@', caret - 1);
  if (at < 0 || caret - at > LONGEST || !starts(text, at)) return undefined;
  const wanted = plain(text.slice(at + 1, caret));
  if (wanted.includes('\n')) return undefined;
  // The start of any word counts: «@ventas» finds «Asistente de Ventas».
  const found = all.filter(m => plain(m.name).startsWith(wanted) || plain(m.name).split(/\s+/).some(word => word.startsWith(wanted)));
  return found.length ? {at, found} : undefined;
}

/** The mentions in a text, in order. `picked` decides between two of the same name. */
export function mentioned(text:string, all:Mention[], picked?:string):{at:number; end:number; to:Mention}[] {
  const list = [...all].sort((a, b) => b.name.length - a.name.length || Number(b.key === picked) - Number(a.key === picked));
  const found = [];
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    if (!starts(text, at)) continue;
    const to = list.find(m => {
      const after = text[at + 1 + m.name.length];
      return text.slice(at + 1, at + 1 + m.name.length).toLowerCase() === m.name.toLowerCase() && (after === undefined || !/[\p{L}\p{N}_-]/u.test(after));
    });
    if (to) found.push({at, end:at + 1 + to.name.length, to});
  }
  return found;
}

/** What is asked, without the name it starts with: the thread shows whom it is for. */
export const request = (text:string, {at, end}:{at:number; end:number}) =>
  (text.slice(0, at).trim() ? text : text.slice(end).replace(/^[\s,:]+/, '')).trim();
