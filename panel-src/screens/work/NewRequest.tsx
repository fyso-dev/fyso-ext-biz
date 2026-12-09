import {useEffect, useRef, useState, useTranslation} from '@fyso/panel';
import {read, refused} from '../../api/read';
import type {BizSnapshot, BizPlan} from '../../api/biz';
import {Notice, Section} from '../../components/ui';

// Biz anchors a request only on an approved (or reinforced) lever with a recurring trigger; an unknown trigger (older Biz) is still offered.
const canAnchor = (l:BizPlan['levers'][number]) => (l.status === 'aprobada' || l.status === 'reforzada') && l.trigger !== 'single';
const STATUS_KEY:Record<string,string> = {aprobada:'biz.leverApproved', reforzada:'biz.leverReinforced'};

/**
 * Create a request: for this environment's own agent (as before) or without a destination, for an agent of a person who is
 * Member or Leader of the department. Biz decides who may take it and refuses what it does not allow; a failed creation is
 * never retried because the answer may have been lost.
 */
export function NewRequest({context, departments, preset, identity, department, ready, onDepartment, onCreated, onDenied}:{
  context:BizSnapshot; departments:{id:string; name:string; write?:boolean}[]; preset?:{department:string; objective:string; lever:string}; identity?:string; department:string; ready:boolean;
  onDepartment:(id:string)=>void; onCreated:()=>void|Promise<void>; onDenied?:()=>void;
}) {
  const {t} = useTranslation();
  const [objective, setObjective] = useState(''), [anchor, setAnchor] = useState(''), [title, setTitle] = useState(''), [instructions, setInstructions] = useState('');
  const [destination, setDestination] = useState<'mine'|'department'>('mine'), [plan, setPlan] = useState<BizPlan>();
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [created, setCreated] = useState('');
  const epoch = useRef(0), applied = useRef(false);
  const chooseDepartment = (id:string) => { epoch.current++; setObjective(''); setPlan(undefined); setAnchor(''); onDepartment(id); };
  const chooseObjective = async (id:string) => {
    const current = ++epoch.current; setObjective(id); setAnchor(''); setPlan(undefined);
    if (!id) return;
    const value = await read<BizPlan>(`objective?id=${encodeURIComponent(id)}&department=${encodeURIComponent(department)}`, async () => undefined);
    if (current !== epoch.current) return;
    if (refused(value)) { onDenied?.(); return; }
    if (value?.objectiveId === id) setPlan(value);
  };
  // From a lever's detail: its objective and the lever itself come preselected once the department is loaded.
  // Only if that department is the one loaded and the objective is still among the person's own: otherwise the read would be refused.
  useEffect(() => { if (!preset || !ready || applied.current) return; applied.current = true; if (department !== preset.department || !context.objectives.some(o => o.id === preset.objective)) return; void chooseObjective(preset.objective).then(() => setAnchor(`lever:${preset.lever}`)); }, [ready]);
  const submit = async (event:React.FormEvent) => {
    event.preventDefault(); if (!ready || !department || readOnly) return;
    setBusy(true); setError(''); setCreated('');
    const payload = {department, destination, title, instructions, ...(anchor && objective ? {objective} : {}), ...(anchor.startsWith('kr:') ? {kr: anchor.slice(3)} : anchor.startsWith('lever:') ? {lever: anchor.slice(6)} : {})};
    try {
      const response = await fetch('/api/ext/biz/work', {method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json', Accept:'application/json'}, body:JSON.stringify(payload)});
      const result = await response.json();
      if (!response.ok || result.error) setError(result.error === 'refused' && typeof result.code === 'string' ? `workRefusals.${result.code}`
        : result.error === 'department_not_allowed' ? 'departmentNotAllowed' : result.error === 'tool_denied' || result.error === 'invalid_input' ? 'workCreateDenied' : 'workCreateUncertain');
      else { setCreated(result.id); setTitle(''); setInstructions(''); await onCreated(); }
    } catch { setError('workCreateUncertain'); } finally { setBusy(false); }
  };
  // The person's role in this department is read-only: they see its work but create none.
  const current = departments.find(d => d.id === department), readOnly = current?.write === false;
  const selected = context.objectives.find(o => o.id === objective);
  const levers = plan?.levers.filter(canAnchor) ?? [];
  return <Section id="biz-work-new" title={t('biz.workNew')}>
    <form className="biz-stack" onSubmit={e => void submit(e)}>
      <div className="biz-form-grid">
        <label className="field">{t('biz.department')}<select required className="input select" value={department} onChange={e => chooseDepartment(e.target.value)}>
          <option value="">{t('biz.selectDepartment')}</option>{departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label className="field">{t('biz.workObjective')}<select disabled={!ready} className="input select" value={objective} onChange={e => void chooseObjective(e.target.value)}>
          <option value="">{t('biz.workOptional')}</option>{context.objectives.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>
      </div>
      <fieldset className="biz-fieldset"><legend className="biz-label">{t('biz.workWho')}</legend>
        <label className="biz-inline"><input type="radio" name="biz-destination" checked={destination === 'mine'} onChange={() => setDestination('mine')} />{t('biz.workWhoMine')}</label>
        <label className="biz-inline"><input type="radio" name="biz-destination" checked={destination === 'department'} onChange={() => setDestination('department')} />{t('biz.workWhoDepartment')}</label>
        <p className="hint">{destination === 'mine' ? t('biz.workDestination', {identity}) : t('biz.workDestinationDepartment')}</p>
      </fieldset>
      <div className="field"><label htmlFor="biz-anchor">{t('biz.workAnchor')}</label><select id="biz-anchor" required={!!objective} disabled={!objective || !ready} className="input select" value={anchor} onChange={e => setAnchor(e.target.value)}>
        <option value="">{t('biz.workOptional')}</option>
        {selected && selected.keyResults.length > 0 && <optgroup label={t('biz.workKeyResults')}>{selected.keyResults.map(k => <option key={k.id} value={`kr:${k.id}`}>{k.name}</option>)}</optgroup>}
        {levers.length > 0 && <optgroup label={t('biz.workLevers')}>{levers.map(l => <option key={l.id} value={`lever:${l.id}`}>{l.name}{STATUS_KEY[l.status] ? ` · ${t(STATUS_KEY[l.status])}` : ''}</option>)}</optgroup>}
        </select><span className="hint">{t('biz.workAnchorHint')}</span></div>
      <label className="field">{t('biz.workTitle')}<input required className="input" value={title} onChange={e => setTitle(e.target.value)} /></label>
      <label className="field">{t('biz.workInstructions')}<textarea required className="input textarea" rows={4} value={instructions} onChange={e => setInstructions(e.target.value)} /></label>
      {readOnly && <Notice tone="warn">{t('biz.readOnlyNotice', {department: current?.name})}</Notice>}
      {error && <Notice tone="down">{t(`biz.${error}`)}</Notice>}
      {created && <Notice tone="ok">{t('biz.workCreated', {id: created})}</Notice>}
      <div className="connector-actions"><button type="submit" className="btn btn-pri" disabled={busy || !ready || !department || readOnly || (destination === 'mine' && !identity)}>{t('biz.workCreate')}</button></div>
    </form>
  </Section>;
}
