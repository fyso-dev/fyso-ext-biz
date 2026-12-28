/** What the gateway serves (`/api/ext/biz/colaboracion`): Biz's threads plus what only this environment has. */
export type Person = { id:string; nombre:string; conectada:boolean; /** Has at least one; which ones only they know. */ bot:boolean };
/** One of this person's own bots. */
export type Bot = { id:string; nombre:string };
export type Event = {
  seq:number; id:string; de:string; tipo:'pregunta'|'mensaje'|'pedido_bot'|'posta'|'sistema'; texto:string; resumen:string|null;
  bot:string|null; para:string|null; estado:string|null; responde_a:string|null; decision:boolean; en:string;
};
export type Thread = { id:string; titulo:string; sala:boolean; responsable:string; cerrado:boolean; personas:string[]; version:number; ultimo:number; actualizado:string; eventos:Event[];
  /** The last message this person read, and whether the thread is muted for them. Missing from an older Biz. */
  leido?:number; silenciado?:boolean;
  /** How many unread events are news for this person. */
  nuevos:number };
export type Draft = { id:string; tipo:Kind; /** As the bot wrote it: a name, or several for a room. */ para:string; titulo:string; texto:string; resumen:string; /** The conversation of this person that prepared it, where that is known. */ conversacion:{bot:string; task:string}|null; en:string };
/** One of this person's conversations with a bot. `activa`: the one that bot shows. */
export type Conversation = { bot:string; task:string; titulo:string; activa:boolean; /** When it began, in milliseconds. */ en:number };
/** The bot the person chose, at work on a request of a thread. `lista`: only they have read `texto`. */
export type Answer = { evento:string; hilo:string; bot:string; estado:'tomando'|'trabajando'|'lista'|'publicando'|'fallida'; texto?:string };
export type Prepared = { hilo:string; estado:'preparando'|'lista'|'fallida'; texto?:string; en:string; /** A bot left it from its conversation. */ borrador?:string };
/** Every thread has what lists it; only `abierto`, the one asked for, has all its events with their text. */
export type Page = { abierto:string|null; yo:{id:string; nombre:string}; /** Whether this person may open the chat with their bots in this panel. */ chats:boolean; personas:Person[]; bots:Bot[]; /** By thread, the bot last used in it. */ usados:Record<string, string>; conversaciones:Conversation[]; /** By thread, the conversation it is followed in. */ unidos:Record<string, {bot:string; task:string}>; /** By request in the open thread, the bot of this person that got it. */ pedidos:Record<string, string>; hilos:Thread[]; aviso?:string; borradores:Draft[]; respuestas:Answer[]; preparadas:Prepared[] };
export type Kind = 'consulta'|'sala'|'posta';

export const waiting = (hilo:Thread) => hilo.cerrado ? [] : hilo.eventos.filter(e => e.estado === 'espera');
/** What this thread waits for from this person: an answer, a decision, or their bot's text to review. */
export const pending = (page:Page, hilo:Thread) => waiting(hilo).filter(e => e.para === page.yo.id).length
  + (hilo.cerrado ? 0 : page.respuestas.filter(a => a.hilo === hilo.id && a.estado === 'lista').length);

export type Status = { key:string; tone:''|'w'|'o'; person?:string };
/** The one line that says where a thread stands for this person. `key` is a message under `colab.status`. */
export function statusOf(page:Page, hilo:Thread):Status {
  if (hilo.cerrado) return {key:'closed', tone:''};
  const open = waiting(hilo), mine = open.find(e => e.para === page.yo.id);
  if (mine) return {key:`mine_${mine.tipo}`, tone:'w'};
  if (page.respuestas.some(a => a.hilo === hilo.id && a.estado === 'lista')) return {key:'review', tone:'w'};
  if (open[0]?.para) return {key:'waiting', tone:'w', person:open[0].para};
  if (hilo.sala) return {key:'room', tone:''};
  const first = hilo.eventos[0];
  if (first?.tipo === 'pregunta') return first.estado === 'no' ? {key:'declined', tone:''} : {key:'answered', tone:'o'};
  return {key:'going', tone:''};
}

/** Drafts are apart; among threads, what waits for this person first and then the newest. */
export const sorted = (page:Page) => [...page.hilos].sort((a, b) =>
  Math.sign(pending(page, b)) - Math.sign(pending(page, a)) || Number(a.cerrado) - Number(b.cerrado) || b.actualizado.localeCompare(a.actualizado));

const plain = (text:string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
/** The one person a bot meant by a name, or none when nobody or several match. */
export function named(page:Page, name:string):string {
  const others = page.personas.filter(p => p.id !== page.yo.id), wanted = plain(name);
  const exact = others.filter(p => plain(p.nombre) === wanted), found = exact.length ? exact : others.filter(p => wanted && plain(p.nombre).includes(wanted));
  return found.length === 1 ? found[0].id : '';
}
/** Whom a draft is for: how many it names, the ones known, and the names that are not one known person. */
export function addressed(page:Page, {tipo, para}:Draft):{count:number; ids:string[]; unknown:string[]} {
  const names = tipo === 'sala' ? para.split(/[,;]|\s(?:y|e|and)\s/).map(name => name.trim()).filter(Boolean) : [para];
  const ids = names.map(name => named(page, name));
  return {count:names.length, ids:[...new Set(ids.filter(Boolean))], unknown:names.filter((_, i) => !ids[i])};
}
