import {useEffect, useRef, useState, useTranslation} from '@fyso/panel';
import {read} from '../api/read';
import {viewerScope} from '../api/panel-access';
import type {BizAccess, BizSnapshot, WorkStatus} from '../api/biz';
import {Loading, Notice} from '../components/ui';
import {NewRequest} from './work/NewRequest';
import {Requests} from './work/Requests';
import {Routing} from './work/Routing';

/**
 * Work: who receives each department's requests, the requests with their progress, and a new request. The departments are the
 * connection's, narrowed to what the viewer's roles read (routing, list) and write (new request); the extension API checks the same.
 */
export function Work({access}:{access:BizAccess|null|undefined}) {
  const {t} = useTranslation();
  const [data, setData] = useState<WorkStatus>(), [context, setContext] = useState<BizSnapshot>();
  const [department, setDepartment] = useState(''), [ready, setReady] = useState(false), [error, setError] = useState(''), [refresh, setRefresh] = useState(0);
  const contextEpoch = useRef(0);
  const load = async () => { const value = await read<WorkStatus>('work', async () => undefined); if (!value || value.error) setError('workError'); else { setError(''); setData(value); } };
  const loadContext = async (id:string) => {
    const current = ++contextEpoch.current; setReady(false);
    const value = await read<BizSnapshot>(`context?department=${encodeURIComponent(id)}`, async () => undefined);
    if (current !== contextEpoch.current) return;
    if (!value || !Array.isArray(value.departments)) { setError('workError'); return; }
    setContext(value); setDepartment(value.department || id); setReady(true);
  };
  useEffect(() => { void load(); void loadContext(''); return () => { contextEpoch.current++; }; }, []);
  if (access === undefined || !data || !context) return error ? <Notice tone="down">{t(`biz.${error}`)}</Notice> : <Loading text={t('biz.loading')} />;
  const scope = viewerScope(access);
  const all = [...new Map(context.departments.map(d => [d.id, d])).values()];
  const readable = all.filter(d => !scope.read || scope.read.has(d.id));
  const writable = all.filter(d => !scope.write || scope.write.has(d.id));
  const entries = data.entries ?? [], uncertain = entries.filter(e => e.state === 'uncertain').length, skipped = data.skipped?.length ?? 0;
  return <>
    {error && <Notice tone="down">{t(`biz.${error}`)}</Notice>}
    {skipped > 0 && <Notice tone="warn">{t('biz.workSkipped', {count: skipped})}</Notice>}
    {uncertain > 0 && <Notice tone="warn">{t('biz.workUncertainNotice', {count: uncertain})}</Notice>}
    <Routing status={data} departments={readable} reload={load} />
    <Requests departments={readable} entries={entries} refresh={refresh} />
    <NewRequest context={context} departments={writable} identity={data.identity} department={department} ready={ready}
      onDepartment={id => { setDepartment(id); if (id) void loadContext(id); else setReady(false); }}
      onCreated={async () => { setRefresh(n => n + 1); await load(); }} />
  </>;
}
