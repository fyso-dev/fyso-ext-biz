import { useEffect, useRef, useState, useTranslation } from '@fyso/panel';
import { useCollaboration } from './api';
import { Compose, type Form } from './Compose';
import { useFields } from './fields';
import { List } from './List';
import { named, type Draft, type Kind } from './model';
import { ThreadView } from './ThreadView';

const ERRORS = ['invalid_input', 'not_found', 'sin_bot', 'no_sos_responsable', 'posta_pendiente', 'hilo_cerrado', 'hilo_lleno', 'persona_desconocida', 'pedido_no_disponible',
  'demasiado_rapido', 'environment_of_another', 'not_connected', 'unsupported', 'unavailable', 'reauthorize_required', 'forbidden', 'bot_unavailable', 'project_frozen'];
const message = (code:string) => `colab.errors.${ERRORS.includes(code) ? code : 'operation_failed'}`;
const SEEN = 'fyso-biz-colaboracion-seen', NOTICE = 8000;

/** The last message this person saw of each thread, for the "New" mark only. */
function seen():Record<string, number> {
  try { return JSON.parse(localStorage.getItem(SEEN) ?? '{}') ?? {}; } catch { return {}; }
}

export function Collaboration() {
  const {t} = useTranslation();
  const [notice, setNotice] = useState<{key:string; bad:boolean}>();
  const {page, error, busy, run} = useCollaboration(code => setNotice({key:message(code), bad:true}));
  const {fields, change} = useFields();
  const [read, setRead] = useState(seen);
  const root = useRef<HTMLElement>(null), opened = useRef(false);

  // Where the person is, kept with what they typed: `view:form` is a form and `view:thread` a thread under it.
  const written = fields['view:form'] ? JSON.parse(fields['view:form']) as Form : undefined;
  const thread = page?.hilos.find(h => h.id === (written ? written.hilo : fields['view:thread']));
  // A hand-over of a thread that is gone has nothing to pass.
  const form = written?.hilo && !thread ? undefined : written;
  const screen = form ? `form:${form.tipo}` : thread?.id ?? 'list';
  const last = thread?.eventos.at(-1)?.seq ?? 0;

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), NOTICE);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!thread || form || (read[thread.id] ?? 0) >= last) return;
    const next = {...read, [thread.id]:last};
    setRead(next);
    try { localStorage.setItem(SEEN, JSON.stringify(next)); } catch { /* the mark comes back */ }
  }, [thread?.id, last, !form]);
  // A new screen is announced by its title; a new read of the same one never moves the focus.
  useEffect(() => {
    if (!page) return;
    if (opened.current) root.current?.querySelector('h1')?.focus();
    opened.current = true;
  }, [screen, !page]);

  const compose = (next:Form, values:Record<string, string> = {}) => change({'view:form':JSON.stringify(next), ...values}, 'f:');
  const start = (tipo:Kind) => compose({tipo});
  const review = (draft:Draft) => compose({tipo:draft.tipo, borrador:draft.id, pedido:draft.para},
    {'f:titulo':draft.titulo, 'f:texto':draft.texto, 'f:resumen':draft.resumen, 'f:para':page ? named(page, draft.para) : ''});
  const show = (id?:string) => change({'view:form':undefined, 'view:thread':id}, 'f:');

  if (!page) return <main className="co" ref={root}><div className="co-body">
    {error ? <p role="alert">{t(message(error))}</p> : <p className="co-note" role="status">{t('colab.loading')}</p>}</div></main>;
  const stale = error || page.aviso;
  return <main className="co" ref={root}>
    {stale && <p className="co-stale" role="status">{t(stale === 'reauthorize_required' ? 'colab.errors.reauthorize_required' : 'colab.stale')}</p>}
    {form ? <Compose page={page} form={form} thread={thread} fields={fields} change={change} busy={busy} run={run} onBack={() => show(form.hilo)} onSent={show} onDone={() => show()} />
      : thread ? <ThreadView key={thread.id} page={page} thread={thread} fields={fields} change={change} busy={busy} run={run} say={key => setNotice({key, bad:false})}
        onBack={() => show()} onHandOver={() => compose({tipo:'posta', hilo:thread.id})} />
        : <List page={page} read={read} onThread={show} onDraft={review} onNew={start} />}
    <div className="co-notice" role={notice?.bad ? 'alert' : 'status'} hidden={!notice}>{notice && t(notice.key)}</div>
  </main>;
}
