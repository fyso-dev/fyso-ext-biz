import { useState, useTranslation } from '@fyso/panel';
import type { Run } from './api';
import { ConversationChoice, placeOf, suggested, valueOf } from './Conversation';
import type { Typed } from './fields';
import type { Kind, Page, Person, Thread } from './model';
import { Back, Button } from './parts';

export type Form = { tipo:Kind; borrador?:string; /** Names in the draft that are nobody known, and how many people it was for. */ unknown?:string; count?:number; hilo?:string; /** Where the bot that prepared it was working. */ conversacion?:{bot:string; task:string}|null };
const MAX_ROOM = 20;

/** Consult someone, open a room or hand work over; the last one also from a thread. */
export function Compose({page, form, thread, typed, busy, run, onBack, onSent, onDone}:Readonly<{page:Page; form:Form; thread?:Thread; typed:Typed; busy:string; run:Run;
  onBack:() => void; onSent:(id:string) => void; onDone:() => void}>) {
  const {t} = useTranslation(), {fields, idFor, sent} = typed;
  // What is being sent stays as it was sent.
  const change:Typed['change'] = (...changes) => { if (!busy) typed.change(...changes); };
  const [missing, setMissing] = useState('');
  const {tipo} = form, value = (key:string) => fields[`f:${key}`] ?? '';
  const others = page.personas.filter(p => p.id !== page.yo.id && (!thread || thread.personas.includes(p.id)));
  const label = (person:Person) => person.conectada ? person.nombre : t('colab.form.notConnected', {name:person.nombre});
  const chosen = value('para').split(' ').filter(id => others.some(p => p.id === id));
  const place = fields['f:conversacion'] ?? (form.conversacion ? valueOf(form.conversacion) : suggested(page));
  const decisions = thread?.eventos.filter(e => e.decision) ?? [];

  async function send() {
    const texto = value('texto').trim(), titulo = value('titulo').trim(), resumen = value('resumen').trim();
    if (!chosen.length) return setMissing('people');
    if (!texto || (!thread && !titulo) || (tipo !== 'sala' && !resumen)) return setMissing('fields');
    setMissing('');
    const content = {texto, ...(tipo !== 'sala' && {resumen})};
    const body = thread ? {accion:'posta', hilo:thread.id, para:chosen[0], ...content} : {accion:'hilo', tipo, para:chosen, titulo, ...content};
    // Where it is followed is not part of the message: changing it on a retry is the same message.
    const id = idFor('form', body);
    if (await run('send', {...body, id, ...(!thread && page.chats && {conversacion:placeOf(place) ?? null}), ...(form.borrador && {borrador:form.borrador})})) { sent('form'); onSent(thread?.id ?? id); }
  }
  async function discard() { if (await run('discard', {accion:'descartar', borrador:form.borrador})) onDone(); }

  const text = (key:string, name:string, rows:number, max = 8000) => <label>{t(name)}
    <textarea rows={rows} maxLength={max} readOnly={Boolean(busy)} value={value(key)} onChange={event => change({[`f:${key}`]:event.target.value})} /></label>;
  const line = (name:string) => <label>{t(name)}<input type="text" maxLength={120} readOnly={Boolean(busy)} value={value('titulo')} onChange={event => change({'f:titulo':event.target.value})} /></label>;
  const person = (name:string) => <label>{t(name)}
    <select value={chosen[0] ?? ''} onChange={event => change({'f:para':event.target.value})}>
      <option value="">{t('colab.form.choose')}</option>
      {others.map(p => <option key={p.id} value={p.id}>{label(p)}</option>)}
    </select></label>;
  const toggle = (id:string) => change({'f:para':(chosen.includes(id) ? chosen.filter(other => other !== id) : [...chosen, id]).slice(0, MAX_ROOM - 1).join(' ')});

  return <>
    <header className="co-head"><Back onClick={onBack} /><h1 tabIndex={-1}>{t(`colab.kind.${tipo}`)}</h1>
      {form.borrador && <p className="co-note">{t('colab.draft.review')}</p>}
      {form.unknown && chosen.length < (form.count ?? 1) && <p className="co-note">{t('colab.draft.unknown', {name:form.unknown})}</p>}</header>
    <form className="co-body" onSubmit={event => { event.preventDefault(); if (!busy) void send(); }}>
      {tipo === 'consulta' && <>
        {person('colab.form.to')}{line('colab.form.title')}{text('texto', 'colab.form.question', 3)}{text('resumen', 'colab.form.summary', 8)}
        <p className="co-note">{t('colab.form.onlyThis')}</p></>}
      {tipo === 'sala' && <>
        {line('colab.form.topic')}
        <fieldset><legend>{t('colab.form.people')}</legend>{others.map(p => <label key={p.id} className="co-check">
          <input type="checkbox" checked={chosen.includes(p.id)} onChange={() => toggle(p.id)} />{label(p)}</label>)}</fieldset>
        {text('texto', 'colab.form.first', 4)}
        <p className="co-note">{t('colab.form.room')}</p></>}
      {tipo === 'posta' && <>
        {person('colab.form.whom')}{!thread && line('colab.form.work')}{text('texto', 'colab.form.done', 4)}{text('resumen', 'colab.form.left', 4)}
        {decisions.length > 0 && <div className="co-decisions"><b>{t('colab.form.decisions')}</b><ul>{decisions.map(e => <li key={e.id}><span>{e.texto}</span></li>)}</ul></div>}
        <p className="co-note">{t('colab.form.until')}</p></>}
      {!thread && page.chats && (page.conversaciones.length > 0 || form.conversacion) && <>
        <ConversationChoice page={page} value={place} onChange={value => change({'f:conversacion':value})} label={t('colab.conversation.answers')} none={t('colab.conversation.none')} extra={form.conversacion} />
        <p className="co-note">{t(tipo === 'sala' ? 'colab.conversation.noteRoom' : 'colab.conversation.note')}</p></>}
      {missing && <p className="co-error" role="alert">{t(missing === 'people' ? 'colab.errors.persona_desconocida' : 'colab.errors.invalid_input')}</p>}
      <div className="co-row">
        <button type="submit" className="btn btn-sm btn-pri" aria-disabled={busy ? true : undefined}>{t(`colab.send.${tipo}`)}</button>
        {form.borrador && <Button busy={busy} onClick={() => void discard()}>{t('colab.draft.discard')}</Button>}
      </div>
    </form>
  </>;
}
