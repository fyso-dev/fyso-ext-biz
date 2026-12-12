import {useEffect, useState, useTranslation, useStore, useDaguAction} from '@fyso/panel';
import type {WorkStatus} from '../../api/biz';
import {Notice, Section} from '../../components/ui';

/**
 * Who receives the work: one bot per department and a default for every other one, saved to project/biz-dispatch.json
 * through the dispatch config workflow (the file stays in git). Departments this person does not see keep their bot.
 */
export function Routing({status, departments, reload}:{status:WorkStatus; departments:{id:string; name:string}[]; reload:()=>Promise<void>}) {
  const {t} = useTranslation(), store = useStore();
  const config = useDaguAction<{ok:boolean}>(store.backend, 'ext-biz-dispatch-config', 'result');
  const botOf = (target?:{kind:string; target:string}|null) => target?.target ?? '';
  const [fallback, setFallback] = useState(botOf(status.default));
  const [bots, setBots] = useState<Record<string,string>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(false);
  useEffect(() => {
    setFallback(botOf(status.default));
    setBots(Object.fromEntries(Object.entries(status.departments ?? {}).map(([id, target]) => [id, botOf(target)])));
  }, [status]);
  const available = store.runtimeBots.data ?? [];
  const options = (current:string) => <>
    {current && !available.some(b => b.id === current) && <option value={current}>{current}</option>}
    {available.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
  </>;
  const save = async () => {
    setBusy(true); setError(''); setSaved(false);
    const pairs = Object.entries(bots).filter(([, bot]) => bot).map(([id, bot]) => `${id}:${bot}`).join(',');
    const result = await config.start({FYSO_BIZ_TARGET: fallback, FYSO_BIZ_DEPARTMENTS: pairs});
    setBusy(false);
    if (!result?.ok) { setError(result ? 'workConfigError' : 'teamErrors.workflow_not_started'); return; }
    setSaved(true); await reload();
  };
  return <Section id="biz-work-routing" title={t('biz.workRoutingTitle')} intro={t('biz.workRoutingIntro', {identity: status.identity ?? ''})}>
    <ul className="card list biz-work-list">
      {departments.map(d => <li key={d.id} className="row">
        <span className="grow ellipsis"><b>{d.name}</b></span>
        <select aria-label={d.name} className="input select biz-route-select" value={bots[d.id] ?? ''} onChange={e => setBots({...bots, [d.id]: e.target.value})}>
          <option value="">{t('biz.workRouteDefault')}</option>{options(bots[d.id] ?? '')}
        </select>
      </li>)}
      <li className="row">
        <span className="grow"><b>{t('biz.workOtherDepartments')}</b><br /><span className="hint">{t('biz.workByDefault')}</span></span>
        <select aria-label={t('biz.workOtherDepartments')} className="input select biz-route-select" value={fallback} onChange={e => setFallback(e.target.value)}>
          <option value="">{t('biz.workNoBot')}</option>{options(fallback)}
        </select>
      </li>
    </ul>
    {!status.enabled && <Notice tone="info">{t('biz.workDisabled')}</Notice>}
    {error && <Notice tone="down">{t(`biz.${error}`)}</Notice>}
    {saved && !error && <Notice tone="ok">{t('biz.workRoutingSaved')}</Notice>}
    <p className="hint">{t('biz.workScope')}</p>
    <div className="connector-actions"><button type="button" className="btn btn-soft" disabled={busy || store.runtimeBots.status !== 'ok'} onClick={() => void save()}>{t('biz.workSaveRouting')}</button></div>
  </Section>;
}
