import { useTranslation } from '@fyso/panel';
import type { Typed } from './fields';
import type { Page, Status, Thread } from './model';

/** A person's name; this person is "you", in lower case inside a sentence. */
export function useNames(page:Page) {
  const {t} = useTranslation();
  const name = (id:string|null) => id === page.yo.id ? t('colab.you') : page.personas.find(p => p.id === id)?.nombre ?? t('colab.someone');
  return {name, inline:(id:string) => id === page.yo.id ? t('colab.youInline') : name(id)};
}

export function Tag({status, page}:Readonly<{status:Status; page:Page}>) {
  const {t} = useTranslation(), {name} = useNames(page);
  return <span className={`co-tag ${status.tone}`}>{t(`colab.status.${status.key}`, {name:status.person ? name(status.person) : ''})}</span>;
}

/** Said in words, in the list and in the thread. */
export function Muted() {
  const {t} = useTranslation();
  return <span className="co-tag">{t('colab.mute.state')}</span>;
}

/** A button that keeps the focus while something runs: it stops acting instead of being disabled. */
export function Button({onClick, busy, tone = 'soft', pressed, children}:Readonly<{onClick:() => void; busy:string; tone?:'soft'|'pri'|'ghost'; pressed?:boolean; children:React.ReactNode}>) {
  return <button type="button" className={`btn btn-sm btn-${tone}`} aria-disabled={busy ? true : undefined} aria-pressed={pressed} onClick={() => { if (!busy) onClick(); }}>{children}</button>;
}

type Choice = Readonly<{page:Page; thread:Thread; fields:Typed['fields']; slot:string}>;
/** The bot chosen for what `slot` names, else the last one used in the thread. Undefined when there is none, or nothing to choose. */
export function chosenBot({page, thread, fields, slot}:Choice) {
  const id = fields[`g:${slot}`] ?? page.usados[thread.id];
  return page.bots.length > 1 && page.bots.some(b => b.id === id) ? id : undefined;
}
/** Which of their bots will do it. A person with only one is not asked. */
export function BotChoice({change, label = 'colab.which', ...choice}:Choice & Readonly<{change:Typed['change']; label?:string}>) {
  const {t} = useTranslation(), {page, slot} = choice;
  if (page.bots.length < 2) return null;
  return <label>{t(label)}<select value={chosenBot(choice) ?? ''} onChange={event => change({[`g:${slot}`]:event.target.value})}>
    <option value="" disabled>{t('colab.chooseBot')}</option>{page.bots.map(b => <option key={b.id} value={b.id}>{b.nombre}</option>)}</select></label>;
}

/** The head of every screen but the list. The title takes the focus when the screen opens. */
export function Back({onClick}:Readonly<{onClick:() => void}>) {
  const {t} = useTranslation();
  return <button type="button" className="co-link" onClick={onClick}>{t('colab.back')}</button>;
}
