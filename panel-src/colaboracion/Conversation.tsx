import { useState, useTranslation } from '@fyso/panel';
import type { Run } from './api';
import type { Conversation, Page, Thread } from './model';
import { Button } from './parts';

/** A place to follow a thread in: a conversation there is, or a new one with a bot. As the value of a list. */
export const valueOf = ({bot, task}:{bot:string; task?:string}) => `${bot} ${task ?? ''}`;
export function placeOf(value:string):{bot:string; task?:string}|undefined {
  const [bot, task] = value.split(' ');
  return bot ? {bot, ...(task && {task})} : undefined;
}

/** The bot whose conversation this page is beside of, from the panel's address. */
function besideBot():string|undefined {
  try { return /^#\/agents\/([^/?]+)/.exec((window.top ?? window).location.hash)?.[1]; } catch { return undefined; }
}
/** Where the person is most likely working: the open conversation of the bot beside this page, or else their newest one. */
export const suggested = ({conversaciones}:Page) => {
  const bot = besideBot(), found = conversaciones.find(c => c.bot === bot && c.activa) ?? conversaciones.find(c => c.bot === bot) ?? conversaciones[0];
  return found ? valueOf(found) : '';
};

export const nameOf = (page:Page, {bot, task}:{bot:string; task:string}, untitled:string) => {
  const title = page.conversaciones.find(c => c.bot === bot && c.task === task)?.titulo;
  return `${page.bots.find(b => b.id === bot)?.nombre ?? untitled}${title ? ` · ${title}` : ''}`;
};

/** The person's conversations, by bot. `fresh`: also a new one with each. `none`: how staying out of all of them is called. */
export function ConversationChoice({page, value, onChange, label, none, fresh, extra}:Readonly<{page:Page; value:string; onChange:(value:string) => void; label:string; none:string; fresh?:boolean; /** The one a draft came from, even when it is not listed. */ extra?:Pick<Conversation, 'bot'|'task'>|null}>) {
  const {t, i18n} = useTranslation(), hidden = extra && !page.conversaciones.some(c => c.bot === extra.bot && c.task === extra.task);
  return <label>{label}<select value={value} onChange={event => onChange(event.target.value)}>
    <option value="">{none}</option>
    {hidden && <option value={valueOf(extra)}>{t('colab.conversation.from', {name:nameOf(page, extra, t('colab.conversation.untitled'))})}</option>}
    {page.bots.map(bot => {
      const all = page.conversaciones.filter(c => c.bot === bot.id);
      return (all.length > 0 || fresh) && <optgroup key={bot.id} label={bot.nombre}>
        {all.map(c => <option key={c.task} value={valueOf(c)}>{c.titulo || `${t('colab.conversation.untitled')} (${new Date(c.en).toLocaleDateString(i18n.language)})`}</option>)}
        {fresh && <option value={valueOf({bot:bot.id})}>{t('colab.conversation.new', {name:bot.nombre})}</option>}
      </optgroup>;
    })}
  </select></label>;
}

/** Where this thread is followed, and how to change it. */
export function Followed({page, thread, busy, run, say}:Readonly<{page:Page; thread:Thread; busy:string; run:Run; say:(key:string) => void}>) {
  const {t} = useTranslation(), [choosing, setChoosing] = useState<string>();
  const at = page.unidos[thread.id];
  if (!page.chats || !page.bots.length || (thread.cerrado && !at)) return null;
  async function join() {
    if (at && choosing === valueOf(at)) return setChoosing(undefined);
    const place = placeOf(choosing ?? '');
    const done = place ? await run('join', {accion:'unir', hilo:thread.id, ...place}) : at && await run('join', {accion:'separar', hilo:thread.id});
    if (done && place) say('colab.conversation.joined');
    if (done || !(place || at)) setChoosing(undefined);
  }
  if (choosing !== undefined) return <div className="co-join">
    <ConversationChoice page={page} value={choosing} onChange={setChoosing} label={t('colab.conversation.which')} none={t('colab.conversation.none')} fresh extra={at} />
    <p className="co-note">{t(thread.sala ? 'colab.conversation.noteRoom' : 'colab.conversation.note')}</p>
    <div className="co-row"><Button busy={busy} tone="pri" onClick={() => void join()}>{t('colab.conversation.save')}</Button><Button busy={busy} tone="ghost" onClick={() => setChoosing(undefined)}>{t('colab.cancel')}</Button></div>
  </div>;
  return <div className="co-row">{at && <span className="co-note">{t('colab.conversation.at', {name:nameOf(page, at, t('colab.conversation.untitled'))})}</span>}
    {!thread.cerrado && <button type="button" className="co-link" aria-disabled={busy ? true : undefined} onClick={() => { if (!busy) setChoosing(at ? valueOf(at) : suggested(page)); }}>{t(at ? 'colab.conversation.change' : 'colab.conversation.follow')}</button>}</div>;
}
