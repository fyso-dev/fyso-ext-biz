import {useEffect, useRef, useState, useTranslation} from '@fyso/panel';
import {forget, read, refused} from '../api/read';
import type {BizSnapshot, WorkStatus} from '../api/biz';
import {Loading, Notice} from '../components/ui';
import {NewRequest} from './work/NewRequest';
import {Requests} from './work/Requests';
import {Routing} from './work/Routing';

/**
 * Work: who receives each department's requests, the requests with their progress, and a new request. The departments are the
 * connection's, which the extension API already narrows to the viewer's own (each row says `write: false` for a read-only role).
 * `anchor` preselects a lever (from the lever detail's "bring the next round forward").
 */
export function Work({anchor}:{anchor?:{department:string; objective:string; lever:string}} = {}) {
  const {t} = useTranslation();
  const [preset, setPreset] = useState(anchor);
  const [data, setData] = useState<WorkStatus>(), [context, setContext] = useState<BizSnapshot>();
  const [department, setDepartment] = useState(''), [ready, setReady] = useState(false), [error, setError] = useState(''), [refresh, setRefresh] = useState(0), [scope, setScope] = useState(0);
  const contextEpoch = useRef(0), workEpoch = useRef(0), recovered = useRef(new Set<string>());
  // A refusal means the person's scope is not what the screen shows: drop the context and remount the list, open detail and form and what is remembered.
  // The preselection goes too: it was chosen under the old scope, and reapplying it on the recovered department would be refused again, in a loop.
  const deny = () => { setPreset(undefined); contextEpoch.current++; workEpoch.current++; setScope(n => n + 1); forget('context'); setData(undefined); setContext(undefined); setDepartment(''); setReady(false); };
  // A refused read of a department: forget what is shown and read again the departments the person still has. Each department gets
  // ONE automatic recovery, whether or not its list loads again in between: a second refusal for the same department stops with a
  // stable error and no further query, so a scope that keeps refusing it never loops.
  const denied = (id:string) => {
    const again = recovered.current.has(id);
    recovered.current.add(id);
    deny();
    if (again) { setError('departmentNotAllowed'); return; }
    void load(); void loadContext('');
  };
  const load = async () => {
    const current = workEpoch.current;
    const value = await read<WorkStatus>('work', async () => undefined);
    if (current !== workEpoch.current) return;
    if (refused(value)) { deny(); setError('noDepartments'); return; }
    if (!value || value.error) setError('workError'); else { setError(''); setData(value); }
  };
  const loadContext = async (id:string) => {
    const current = ++contextEpoch.current; setReady(false);
    const value = await read<BizSnapshot>(`context?department=${encodeURIComponent(id)}`, async () => undefined);
    if (current !== contextEpoch.current) return;
    // The selected department may no longer be the person's: start again from their own.
    if (refused(value)) { deny(); if (id) { void load(); void loadContext(''); } else setError('noDepartments'); return; }
    if (!value || !Array.isArray(value.departments)) { setError('workError'); return; }
    setContext(value); setDepartment(value.department || id); setReady(true);
  };
  useEffect(() => { void load(); void loadContext(anchor?.department ?? ''); return () => { contextEpoch.current++; workEpoch.current++; }; }, []);
  if (!data || !context) return error ? <Notice tone="down">{t(`biz.${error}`)}</Notice> : <Loading text={t('biz.loading')} />;
  const readable = [...new Map(context.departments.map(d => [d.id, d])).values()];
  const entries = data.entries ?? [], uncertain = entries.filter(e => e.state === 'uncertain').length, skipped = data.skipped?.length ?? 0;
  return <>
    {error && <Notice tone="down">{t(`biz.${error}`)}</Notice>}
    {skipped > 0 && <Notice tone="warn">{t('biz.workSkipped', {count: skipped})}</Notice>}
    {uncertain > 0 && <Notice tone="warn">{t('biz.workUncertainNotice', {count: uncertain})}</Notice>}
    <Routing status={data} departments={readable} reload={load} />
    <Requests key={`requests-${scope}`} departments={readable} entries={entries} refresh={refresh} onDenied={denied} />
    <NewRequest key={`new-${scope}`} context={context} departments={readable} preset={preset} onDenied={() => denied(department)} identity={data.identity} department={department} ready={ready}
      onDepartment={id => { setDepartment(id); if (id) void loadContext(id); else setReady(false); }}
      onCreated={async () => { setRefresh(n => n + 1); await load(); }} />
  </>;
}
