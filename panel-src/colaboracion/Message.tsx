import { useTranslation } from '@fyso/panel';
import type { Event, Page, Thread } from './model';
import { Button, useNames } from './parts';

const SYSTEM = ['posta_aceptada', 'posta_devuelta', 'pregunta_rechazada', 'pedido_rechazado', 'pedido_fallido', 'sumada', 'cerrado', 'reabierto'];

/** What happened, said by the page: Biz sends a code, who did it and to whom. */
function System({event, page}:Readonly<{event:Event; page:Page}>) {
  const {t} = useTranslation(), {name, inline} = useNames(page);
  const code = SYSTEM.includes(event.texto) ? event.texto : 'otro', who = event.de === page.yo.id ? 'you' : code === 'sumada' && event.para === page.yo.id ? 'me' : 'other';
  return <p className="co-system">{t(`colab.system.${code}.${who}`, {name:name(event.de), other:event.para ? inline(event.para) : ''})}</p>;
}

/** Where a request to a bot stands, for everyone but the owner who has it in the footer. */
function Request({event, page, busy, choice, onRetake, onDrop}:Readonly<{event:Event; page:Page; busy:string; choice:React.ReactNode; onRetake:() => void; onDrop:() => void}>) {
  const {t} = useTranslation(), {name} = useNames(page);
  const mine = event.para === page.yo.id, here = page.respuestas.find(a => a.evento === event.id), bot = here?.bot ?? page.pedidos[event.id] ?? t('colab.theirBot', {name:name(event.para)});
  if (event.estado === 'espera') return mine ? null : <span className="co-note">{t('colab.request.permission', {name:name(event.para)})}</span>;
  if (here) return here.estado === 'lista' ? null : <span className="co-note">{t('colab.request.working', {bot})}</span>;
  if (event.estado !== 'ok' && event.estado !== 'tomado') return null;
  if (!mine) return <span className="co-note">{t(event.de === event.para ? 'colab.request.working' : 'colab.request.reviewing', {bot, name:name(event.para)})}</span>;
  return <><span className="co-note">{t('colab.request.elsewhere')}</span>{choice}
    <div className="co-row"><Button busy={busy} onClick={onRetake}>{t('colab.request.retake')}</Button><Button busy={busy} tone="ghost" onClick={onDrop}>{t('colab.request.drop')}</Button></div></>;
}

export function Message({event, thread, page, busy, choice, onDecision, onRetake, onDrop}:Readonly<{event:Event; thread:Thread; page:Page; busy:string; choice:React.ReactNode; onDecision:(si:boolean) => void; onRetake:() => void; onDrop:() => void}>) {
  const {t} = useTranslation(), {name} = useNames(page);
  if (event.tipo === 'sistema') return <System event={event} page={page} />;
  const mine = event.de === page.yo.id, signed = event.tipo === 'mensaje' && event.bot;
  // «Bot de Ana» already says whose it is.
  const author = signed ? (mine || event.bot!.includes(name(event.de)) ? event.bot! : t('colab.botOf', {bot:event.bot, name:name(event.de)})) : event.tipo === 'posta' ? t('colab.passes', {name:name(event.de)}) : name(event.de);
  return <article className={`co-message ${signed ? 'bot' : mine ? 'me' : ''} ${event.decision ? 'decided' : ''}`} aria-label={author}>
    <span className="co-note">{author}</span>
    <div>{event.tipo === 'pedido_bot' && <b>@{event.para === page.yo.id ? page.pedidos[event.id] ?? t(mine ? 'colab.myBot' : 'colab.yourBot') : t('colab.theirBot', {name:name(event.para)})} </b>}{event.texto}
      {event.resumen && <details><summary>{t(event.tipo === 'posta' ? 'colab.left' : 'colab.summary')}</summary>{event.resumen}</details>}</div>
    {event.tipo === 'pedido_bot' && !thread.cerrado && <Request event={event} page={page} busy={busy} choice={choice} onRetake={onRetake} onDrop={onDrop} />}
    {thread.sala && !thread.cerrado && event.tipo === 'mensaje' && <button type="button" className="co-link" aria-disabled={busy ? true : undefined} onClick={() => { if (!busy) onDecision(!event.decision); }}>
      {t(event.decision ? 'colab.unmark' : 'colab.mark')}</button>}
  </article>;
}
