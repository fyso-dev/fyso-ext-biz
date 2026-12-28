import { useEffect, useRef, useState, useTranslation } from '@fyso/panel';
import { useCollaboration, type Run } from './api';
import { Compose, type Form } from './Compose';
import { useFields } from './fields';
import { List } from './List';
import { addressed, type Draft, type Kind, type Page } from './model';
import { ThreadView } from './ThreadView';

const ERRORS = ['invalid_input', 'not_found', 'sin_bot', 'no_sos_responsable', 'posta_pendiente', 'hilo_cerrado', 'hilo_lleno', 'persona_desconocida', 'pedido_no_disponible',
  'demasiado_rapido', 'environment_of_another', 'not_connected', 'unsupported', 'unavailable', 'reauthorize_required', 'forbidden', 'bot_unavailable', 'elegir_bot', 'project_frozen'];
const message = (code:string) => `colab.errors.${ERRORS.includes(code) ? code : 'operation_failed'}`;
const SEEN = 'fyso-biz-colaboracion-seen', NOTICE = 8000;

/** The last message this person saw of each thread, for the "New" mark only. */
function seen():Record<string, number> {
  try { return JSON.parse(localStorage.getItem(SEEN) ?? '{}') ?? {}; } catch { return {}; }
}

type Notice = {key:string; bad:boolean};

export function Collaboration() {
  const {t} = useTranslation();
  const [notice, setNotice] = useState<Notice>(), [open, setOpen] = useState<string>();
  const {page, error, busy, run} = useCollaboration(code => setNotice({key:message(code), bad:true}), open);
  if (!page) return <main className="co"><div className="co-body">
    {error ? <p role="alert">{t(message(error))}</p> : <p className="co-note" role="status">{t('colab.loading')}</p>}</div></main>;
  // Another person starts over: nothing of the previous one stays in a field.
  return <Workspace key={page.yo.id} page={page} error={error} busy={busy} run={run} notice={notice} setNotice={setNotice} onOpen={setOpen} />;
}

function Workspace({page, error, busy, run, notice, setNotice, onOpen}:Readonly<{page:Page; error:string; busy:string; run:Run; notice?:Notice; setNotice:(notice?:Notice) => void; onOpen:(id?:string) => void}>) {
  const {t} = useTranslation();
  const typed = useFields(page.yo.id), {fields, change} = typed;
  const [read, setRead] = useState(seen);
  const root = useRef<HTMLElement>(null), opened = useRef(false);

  // Where the person is, kept with what they typed: `view:form` is a form and `view:thread` a thread under it.
  const written = fields['view:form'] ? JSON.parse(fields['view:form']) as Form : undefined;
  const wanted = written ? written.hilo : fields['view:thread'];
  const thread = page.hilos.find(h => h.id === wanted), ready = !thread || page.abierto === thread.id;
  // A hand-over of a thread that is gone has nothing to pass.
  const form = written?.hilo && !thread ? undefined : written;
  const screen = form ? `form:${form.tipo}` : thread?.id ?? 'list';
  const last = thread?.eventos.at(-1)?.seq ?? 0;

  useEffect(() => { onOpen(wanted); }, [wanted]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), NOTICE);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!thread || !ready || form || (read[thread.id] ?? 0) >= last) return;
    const next = {...read, [thread.id]:last};
    setRead(next);
    try { localStorage.setItem(SEEN, JSON.stringify(next)); } catch { /* the mark comes back */ }
  }, [thread?.id, last, !form, ready]);
  // A new screen is announced by its title; a new read of the same one never moves the focus.
  useEffect(() => {
    if (!ready) return;
    if (opened.current) root.current?.querySelector('h1')?.focus();
    opened.current = true;
  }, [screen, ready]);

  const compose = (next:Form, values:Record<string, string> = {}) => change({'view:form':JSON.stringify(next), ...values}, 'f:');
  const start = (tipo:Kind) => compose({tipo});
  const review = (draft:Draft) => { const {count, ids, unknown} = addressed(page, draft); compose({tipo:draft.tipo, borrador:draft.id, unknown:unknown.join(', '), count},
    {'f:titulo':draft.titulo, 'f:texto':draft.texto, 'f:resumen':draft.resumen, 'f:para':ids.join(' ')}); };
  const show = (id?:string) => change({'view:form':undefined, 'view:thread':id}, 'f:');

  const stale = error || page.aviso;
  return <main className="co" ref={root}>
    {stale && <p className="co-stale" role="status">{t(stale === 'reauthorize_required' ? 'colab.errors.reauthorize_required' : 'colab.stale')}</p>}
    <div className="co-notice" role={notice?.bad ? 'alert' : 'status'} hidden={!notice}>{notice && t(notice.key)}</div>
    {!ready ? <div className="co-body"><p className="co-note" role="status">{t('colab.loading')}</p></div>
      : form ? <Compose page={page} form={form} thread={thread} typed={typed} busy={busy} run={run} onBack={() => show(form.hilo)} onSent={show} onDone={() => show()} />
      : thread ? <ThreadView key={thread.id} page={page} thread={thread} typed={typed} busy={busy} run={run} say={key => setNotice({key, bad:false})}
        onBack={() => show()} onHandOver={() => compose({tipo:'posta', hilo:thread.id})} />
        : <List page={page} read={read} onThread={show} onDraft={review} onNew={start} />}
  </main>;
}
