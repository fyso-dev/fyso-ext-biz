import {useEffect, useRef, useState, useTranslation, External, RelTime} from '@fyso/panel';
import {read, refused} from '../../api/read';
import type {BizRequest, BizRequestDetail, BizRequests, DispatchEntry, RequestState} from '../../api/biz';
import {Loading, Notice, Section} from '../../components/ui';

const PILL:Record<RequestState,string> = {pending:'pill-unk', in_progress:'pill-accent', question:'pill-warn', done:'pill-ok', failed:'pill-down'};
const STATE_KEY:Record<RequestState,string> = {pending:'biz.reqState.pending', in_progress:'biz.reqState.in_progress', question:'biz.reqState.question', done:'biz.reqState.done', failed:'biz.reqState.failed'};

/** Requests of a department with their progress; a row opens to its steps, evidence and, when it waits, the page in Biz to answer. */
export function Requests({departments, entries, refresh, onDenied, onLoaded}:{departments:{id:string; name:string}[]; entries:DispatchEntry[]; refresh:number; onDenied:() => void; onLoaded?:() => void}) {
  const {t} = useTranslation();
  const [department, setDepartment] = useState(departments[0]?.id ?? '');
  const [list, setList] = useState<BizRequests>(), [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(''), [details, setDetails] = useState<Record<string, BizRequestDetail|'failed'>>({});
  const epoch = useRef(0);
  const dispatched = new Map(entries.map(entry => [entry.id, entry]));
  useEffect(() => {
    const current = ++epoch.current;
    setList(undefined); setFailed(false);
    void read<BizRequests>(`requests?department=${encodeURIComponent(department)}`, async () => undefined).then(value => {
      if (current !== epoch.current) return;
      if (refused(value)) { onDenied(); return; }
      if (!value || value.error || !Array.isArray(value.requests)) setFailed(true); else { setList(value); onLoaded?.(); }
    });
    return () => { epoch.current++; };
  }, [department, refresh]);
  const toggle = async (id:string) => {
    setOpen(open === id ? '' : id);
    if (open === id || details[id] && details[id] !== 'failed') return;
    const value = await read<BizRequestDetail>(`request?id=${encodeURIComponent(id)}`, async () => undefined);
    if (refused(value)) { onDenied(); return; }
    setDetails(previous => ({...previous, [id]: !value || value.error ? 'failed' : value}));
  };
  const meta = (r:BizRequest) => {
    const sent = dispatched.get(r.id);
    return [
      r.agent || t('biz.reqNoAgent'),
      !r.agent && r.requestedBy ? t('biz.reqCreatedBy', {who: r.requestedBy}) : '',
      r.leverId ? t('biz.reqLever') : r.krId ? t('biz.reqKr') : '',
      r.state === 'question' ? t('biz.reqWaitingYou') : '',
      sent ? t(sent.state === 'sent' ? 'biz.reqSentTo' : 'biz.reqUncertain', {bot: sent.target.target}) : '',
    ].filter(Boolean).join(' · ');
  };
  const tabs = [...departments.map(d => [d.id, d.name] as const), ['', t('biz.reqAll')] as const];
  return <Section id="biz-work-requests" title={t('biz.reqTitle')} actions={
    <div className="seg" role="group" aria-label={t('biz.department')}>
      {tabs.map(([id, name]) => <button type="button" key={id || 'all'} aria-pressed={department === id} onClick={() => { setDepartment(id); setOpen(''); }}>{name}</button>)}
    </div>}>
    {failed && <Notice tone="down">{t('biz.reqError')}</Notice>}
    {!failed && !list && <Loading text={t('biz.loading')} />}
    {list && !list.requests.length && <p className="mute">{t('biz.reqEmpty')}</p>}
    {list && list.requests.length > 0 && <ul className="card list biz-work-list">
      {list.requests.map(r => {
        const detail = details[r.id], expanded = open === r.id;
        return <li key={r.id} className="biz-req">
          <button type="button" className="biz-req-head" aria-expanded={expanded} onClick={() => void toggle(r.id)}>
            <span className="grow"><b>{r.title || r.id}</b><br /><span className="hint">{meta(r)}</span></span>
            <span className={`pill ${PILL[r.state]}`}>{t(STATE_KEY[r.state])}</span>
            <span className="mute" aria-hidden="true">{expanded ? '⌃' : '⌄'}</span>
          </button>
          {expanded && <div className="biz-req-detail">
            {!detail && <Loading text={t('biz.loading')} />}
            {detail === 'failed' && <Notice tone="down">{t('biz.reqDetailError')}</Notice>}
            {detail && detail !== 'failed' && <>
              <div className="biz-req-col">
                <span className="biz-label">{t('biz.reqProgress')}</span>
                {detail.objective && <span className="hint">{t('biz.reqObjective', {name: detail.objective})}</span>}
                {detail.steps.length ? detail.steps.map((s, i) => <div key={i} className="biz-req-step"><span className="mute"><RelTime at={s.at} /></span><span>{s.text}</span></div>)
                  : <span className="mute">{t('biz.reqNoProgress')}</span>}
                {detail.plan.length > 0 && <ul className="biz-req-plan">{detail.plan.map((p, i) => <li key={i}><span aria-hidden="true">{p.status === 'completed' ? '✓' : p.status === 'cancelled' ? '×' : '○'}</span> {p.title}</li>)}</ul>}
              </div>
              <div className="biz-req-col">
                <span className="biz-label">{t('biz.reqEvidence')}</span>
                {detail.evidence.length ? detail.evidence.map((e, i) => <span key={i}>{e.url ? <External href={e.url}>{e.name}</External> : e.name}</span>) : <span className="mute">{t('biz.reqNoEvidence')}</span>}
                {detail.waiting && <External href={detail.link}>{t('biz.reqAnswer')} ↗</External>}
              </div>
            </>}
          </div>}
        </li>;
      })}
    </ul>}
    {list?.truncated && <p className="hint">{t('biz.reqTruncated')}</p>}
  </Section>;
}
