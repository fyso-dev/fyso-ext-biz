import { useTranslation } from '@fyso/panel';
import type { Event, Page, Thread } from './model';
import { Button, useNames } from './parts';

const SYSTEM = ['posta_aceptada', 'posta_devuelta', 'pregunta_rechazada', 'pedido_fallido', 'sumada', 'cerrado', 'reabierto'];

/** What happened, said by the page: Biz sends a code, who did it and to whom. */
function System({event, page}:Readonly<{event:Event; page:Page}>) {
  const {t} = useTranslation(), {name, inline} = useNames(page);
  const code = SYSTEM.includes(event.texto) ? event.texto : 'otro', who = event.de === page.yo.id ? 'you' : code === 'sumada' && event.para === page.yo.id ? 'me' : 'other';
  return <p className="co-system">{t(`colab.system.${code}.${who}`, {name:name(event.de), other:event.para ? inline(event.para) : ''})}</p>;
}

/** Where what a person asked their own bot stands. */
function Request({event, page, busy, choice, onRetake, onDrop}:Readonly<{event:Event; page:Page; busy:string; choice:React.ReactNode; onRetake:() => void; onDrop:() => void}>) {
  const {t} = useTranslation(), {name} = useNames(page);
  const mine = event.de === page.yo.id, here = page.respuestas.find(a => a.evento === event.id), bot = here?.bot ?? page.pedidos[event.id] ?? t('colab.theirBot', {name:name(event.de)});
  if (event.estado !== 'ok' && event.estado !== 'tomado') return null;
  if (here || !mine) return <span className="co-note">{t('colab.request.working', {bot})}</span>;
  return <><span className="co-note">{t('colab.request.elsewhere')}</span>{choice}
    <div className="co-row"><Button busy={busy} onClick={onRetake}>{t('colab.request.retake')}</Button><Button busy={busy} tone="ghost" onClick={onDrop}>{t('colab.request.drop')}</Button></div></>;
}

/** The colors for the other people of a thread, in style.css. The names still tell them apart when they repeat. */
const TONES = 5;
/** Each person keeps one color in a thread, and their bots share it. */
function toneOf(thread:Thread, me:string, id:string) {
  const at = thread.personas.filter(person => person !== me).indexOf(id);
  return at < 0 ? '' : `tone-${at % TONES}`;
}
const initials = (name:string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => [...word][0]).join('').toUpperCase();
const BotMark = () => <svg className="co-face" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5V3M7 8h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM9.5 12.5v1M14.5 12.5v1" /></svg>;

export function Message({event, thread, page, busy, choice, onDecision, onRetake, onDrop}:Readonly<{event:Event; thread:Thread; page:Page; busy:string; choice:React.ReactNode; onDecision:(si:boolean) => void; onRetake:() => void; onDrop:() => void}>) {
  const {t} = useTranslation(), {name} = useNames(page);
  if (event.tipo === 'sistema') return <System event={event} page={page} />;
  const mine = event.de === page.yo.id, signed = event.tipo === 'mensaje' && event.bot;
  // «Bot de Ana» already says whose it is.
  const author = signed ? (mine ? t('colab.botMine', {bot:event.bot}) : event.bot!.includes(name(event.de)) ? event.bot! : t('colab.botOf', {bot:event.bot, name:name(event.de)})) : event.tipo === 'posta' ? t('colab.passes', {name:name(event.de)}) : name(event.de);
  return <article className={`co-message ${signed ? 'bot' : mine ? 'me' : ''} ${mine ? '' : toneOf(thread, page.yo.id, event.de)} ${event.decision ? 'decided' : ''}`} aria-label={author}>
    <span className="co-author">{signed ? <BotMark /> : !mine && <span className="co-face" data-initials={initials(name(event.de))} />}{author}</span>
    <div>{event.tipo === 'pedido_bot' && <b>@{mine ? page.pedidos[event.id] ?? t('colab.myBot') : t('colab.theirBot', {name:name(event.de)})} </b>}{event.texto}
      {event.resumen && <details><summary>{t(event.tipo === 'posta' ? 'colab.left' : 'colab.summary')}</summary>{event.resumen}</details>}</div>
    {event.tipo === 'pedido_bot' && !thread.cerrado && <Request event={event} page={page} busy={busy} choice={choice} onRetake={onRetake} onDrop={onDrop} />}
    {thread.sala && !thread.cerrado && event.tipo === 'mensaje' && <button type="button" className="co-link" aria-disabled={busy ? true : undefined} onClick={() => { if (!busy) onDecision(!event.decision); }}>
      {t(event.decision ? 'colab.unmark' : 'colab.mark')}</button>}
  </article>;
}
