import { useTranslation } from '@fyso/panel';
import { pending, sorted, statusOf, type Draft, type Kind, type Page, type Thread } from './model';
import { Button, Tag, useNames } from './parts';

export function List({page, read, onThread, onDraft, onNew}:Readonly<{page:Page; read:Record<string, number>; onThread:(id:string) => void; onDraft:(draft:Draft) => void; onNew:(kind:Kind) => void}>) {
  const {t} = useTranslation(), {name} = useNames(page);
  const fresh = (hilo:Thread) => hilo.eventos.some(e => e.de !== page.yo.id && e.seq > (read[hilo.id] ?? 0));
  const other = page.personas.find(p => p.id !== page.yo.id)?.nombre ?? t('colab.someone');
  return <>
    <header className="co-head"><h1 tabIndex={-1}>{t('colab.title')}</h1></header>
    <div className="co-body">
      {page.borradores.map(draft => <button key={draft.id} type="button" className="co-item" onClick={() => onDraft(draft)}>
        <span className="co-row"><b className="co-grow">{draft.titulo}</b><span className="co-tag w">{t('colab.draft.ready')}</span></span>
        <span className="co-note">{t(draft.tipo === 'posta' ? 'colab.draft.handover' : 'colab.draft.question', {name:draft.para})}</span>
      </button>)}
      {sorted(page).map(hilo => <button key={hilo.id} type="button" className="co-item" data-pending={pending(page, hilo) ? '' : undefined} onClick={() => onThread(hilo.id)}>
        <span className="co-row"><b className="co-grow">{hilo.titulo}{fresh(hilo) && <> <span className="co-tag w">{t('colab.new')}</span></>}</b><Tag status={statusOf(page, hilo)} page={page} /></span>
        <span className="co-note">{hilo.personas.map(name).join(', ')}</span>
      </button>)}
      {!page.hilos.length && !page.borradores.length && <p className="co-note">{t('colab.empty', {name:other})}</p>}
      <div className="co-row">
        <Button busy="" onClick={() => onNew('consulta')}>{t('colab.kind.consulta')}</Button>
        <Button busy="" onClick={() => onNew('sala')}>{t('colab.kind.sala')}</Button>
        <Button busy="" onClick={() => onNew('posta')}>{t('colab.kind.posta')}</Button>
      </div>
    </div>
  </>;
}
