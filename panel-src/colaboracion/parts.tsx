import { useTranslation } from '@fyso/panel';
import type { Page, Status } from './model';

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

/** A button that keeps the focus while something runs: it stops acting instead of being disabled. */
export function Button({onClick, busy, tone = 'soft', pressed, children}:Readonly<{onClick:() => void; busy:string; tone?:'soft'|'pri'|'ghost'; pressed?:boolean; children:React.ReactNode}>) {
  return <button type="button" className={`btn btn-sm btn-${tone}`} aria-disabled={busy ? true : undefined} aria-pressed={pressed} onClick={() => { if (!busy) onClick(); }}>{children}</button>;
}

/** The head of every screen but the list. The title takes the focus when the screen opens. */
export function Back({onClick}:Readonly<{onClick:() => void}>) {
  const {t} = useTranslation();
  return <button type="button" className="co-link" onClick={onClick}>{t('colab.back')}</button>;
}
