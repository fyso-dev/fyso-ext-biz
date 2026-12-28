import { useEffect, useRef, useState, useTranslation } from '@fyso/panel';
import type { Read, Run } from './api';
import { useRead } from './attention';
import { Followed } from './Conversation';
import { Field } from './Field';
import type { Typed } from './fields';
import { mentioned, mentions, request } from './mention';
import { Message } from './Message';
import { statusOf, waiting, type Answer, type Page, type Thread } from './model';
import { Back, BotChoice, Button, chosenBot, Muted, Tag, useNames } from './parts';

type Props = Readonly<{page:Page; thread:Thread; typed:Typed; busy:string; run:Run; say:(key:string) => void; onHandOver:() => void; onBack:() => void}>;

/** The bot's answer to somebody else's request, before anybody else reads it. */
function Review({answer, page, thread, typed:{fields, change}, busy, run}:Props & {answer:Answer}) {
  const {t} = useTranslation(), {name} = useNames(page);
  const key = `r:${answer.evento}`, asked = thread.eventos.find(e => e.id === answer.evento), text = fields[key] ?? answer.texto ?? '';
  const decide = async (body:Record<string, unknown>) => { if (await run('review', {evento:answer.evento, ...body})) change({[key]:undefined}); };
  return <section className="co-box" aria-label={t('colab.review.title', {bot:answer.bot})}>
    <p><b>{t('colab.review.title', {bot:answer.bot})}</b></p>
    {asked && <p className="co-note">{t('colab.review.asked', {name:name(asked.de), text:asked.texto})}</p>}
    <textarea rows={5} maxLength={8000} aria-label={t('colab.review.text')} value={text} onChange={event => change({[key]:event.target.value})} />
    <p className="co-note">{t('colab.review.note')}</p>
    <div className="co-row"><Button busy={busy} tone="pri" onClick={() => { if (text.trim()) void decide({accion:'publicar', texto:text}); }}>{t('colab.review.publish')}</Button>
      <Button busy={busy} onClick={() => void decide({accion:'no-publicar'})}>{t('colab.review.discard')}</Button></div>
  </section>;
}

/** What waits for this person, then the field to write, then what may be done with the thread. */
function Footer(props:Props) {
  const {page, thread, typed:{fields, change, idFor, sent, now}, busy, run, say, onHandOver, onBack} = props;
  const {t} = useTranslation(), {name} = useNames(page);
  const [adding, setAdding] = useState(false), [deleting, setDeleting] = useState(false);
  const key = `m:${thread.id}`, botKey = `g:${thread.id}`, usedKey = `p:${thread.id}`;
  const mine = waiting(thread).filter(e => e.para === page.yo.id), owner = thread.responsable === page.yo.id;
  const handover = mine.find(e => e.tipo === 'posta'), question = mine.find(e => e.tipo === 'pregunta');
  const prepared = page.preparadas.find(p => p.hilo === thread.id), text = fields[key] ?? '';
  const all = mentions(page, thread, person => t('colab.theirBot', {name:person})), called = mentioned(text, all, fields[botKey]), to = called[0]?.to;

  // The bot's draft goes into the field by itself only when that overwrites nothing.
  const left = prepared?.borrador !== undefined, offered = (question || left) && prepared?.estado === 'lista' && fields[usedKey] !== prepared.en ? prepared : undefined;
  const use = () => { if (offered) change({[key]:offered.texto, [usedKey]:offered.en}); };
  useEffect(() => { if (offered && !text.trim()) use(); }, [offered?.en]);

  const choice = (slot:string) => ({page, thread, fields, slot});
  const resolve = async (evento:string, ok:boolean) => {
    const result = await run<{conversacion?:string|null}>('resolve', {accion:'resolver', evento, ok, ...(ok && {bot:chosenBot(choice(evento))})});
    if (result && 'conversacion' in result) say(result.conversacion ? 'colab.accepted' : 'colab.acceptedNoBot');
  };
  async function write() {
    const typed = text.trim(), texto = to ? request(text, called[0]) : typed;
    if (!texto) { if (to) say('colab.mention.empty'); return; }
    const body = to ? {accion:'pedido-bot', hilo:thread.id, para:to.para, texto, ...(to.bot ? {bot:to.bot} : {})} : {accion:'mensaje', hilo:thread.id, texto};
    const borrador = !to && fields[usedKey] === prepared?.en ? prepared?.borrador : undefined;
    if (!await run('write', {...body, id:idFor(key, body), borrador})) return;
    sent(key);
    // What was typed meanwhile is the next message.
    change({[botKey]:undefined, ...(now(key).trim() === typed && {[key]:undefined, [usedKey]:undefined})});
  }
  const field = (label:string, rows:number) => <>
    {left && prepared?.estado === 'lista' && <div className="co-row"><span className="co-note co-grow" role="status">{t('colab.reply.ready')}</span>
      {offered && <Button busy={busy} onClick={use}>{t('colab.reply.use')}</Button>}<Button busy={busy} tone="ghost" onClick={() => void discard()}>{t('colab.reply.discard')}</Button></div>}
    <Field label={t(label)} rows={rows} value={text} all={all} onChange={value => change({[key]:value})} onPick={mention => change({[botKey]:mention.bot})} onSend={() => { if (!busy) void write(); }} />
    {to && <p className="co-note" role="status">{t(to.bot ? 'colab.mention.willMine' : 'colab.mention.willTheirs', {bot:to.name, name:name(to.para)})}{called.some(c => c.to.key !== to.key) && ` ${t('colab.mention.one')}`}</p>}
  </>;
  async function discard() {
    if (!prepared || !await run('discard', {accion:'descartar', borrador:prepared.borrador})) return;
    if (fields[usedKey] === prepared.en && now(key) === prepared.texto) change({[key]:undefined, [usedKey]:undefined});
  }

  if (thread.cerrado) return <footer className="co-foot">
    <p className="co-note">{t('colab.closed.note')}</p>
    {owner && !deleting && <div className="co-row"><Button busy={busy} onClick={() => void run('open', {accion:'reabrir', hilo:thread.id})}>{t('colab.closed.reopen')}</Button>
      <Button busy={busy} tone="ghost" onClick={() => setDeleting(true)}>{t('colab.closed.delete')}</Button></div>}
    {deleting && <section className="co-box" role="alertdialog" aria-label={t('colab.closed.sure')}><p><b>{t('colab.closed.sure')}</b></p><p className="co-note">{t('colab.closed.forever')}</p>
      <div className="co-row"><Button busy={busy} tone="pri" onClick={() => { void run('delete', {accion:'borrar', hilo:thread.id}).then(done => { if (done) onBack(); }); }}>{t('colab.closed.confirm')}</Button>
        <Button busy={busy} onClick={() => setDeleting(false)}>{t('colab.cancel')}</Button></div></section>}
  </footer>;

  const missing = page.personas.filter(p => !thread.personas.includes(p.id));
  const passing = waiting(thread).some(e => e.tipo === 'posta');
  return <footer className="co-foot">
    {mine.filter(e => e.tipo === 'pedido_bot').map(e => <section key={e.id} className="co-box" aria-label={t('colab.permission.title', {name:name(e.de)})}>
      <p><b>{t('colab.permission.title', {name:name(e.de)})}</b></p><p>{e.texto}</p><p className="co-note">{t('colab.permission.note')}</p>
      <BotChoice {...choice(e.id)} change={change} />
      <div className="co-row"><Button busy={busy} tone="pri" onClick={() => void resolve(e.id, true)}>{t('colab.permission.allow')}</Button><Button busy={busy} onClick={() => void resolve(e.id, false)}>{t('colab.permission.refuse')}</Button></div>
    </section>)}
    {page.respuestas.filter(a => a.hilo === thread.id && a.estado === 'lista').map(a => <Review key={a.evento} {...props} answer={a} />)}
    {handover && <section className="co-box" aria-label={t('colab.handover.title', {name:name(handover.de)})}>
      <p><b>{t('colab.handover.title', {name:name(handover.de)})}</b></p><p className="co-note">{t('colab.handover.note')}</p>
      <BotChoice {...choice(handover.id)} change={change} />
      <div className="co-row"><Button busy={busy} tone="pri" onClick={() => void resolve(handover.id, true)}>{t('colab.handover.accept')}</Button><Button busy={busy} onClick={() => void resolve(handover.id, false)}>{t('colab.handover.refuse')}</Button></div>
    </section>}
    {question && <>
      {field('colab.answer.field', 4)}
      {!left && <BotChoice {...choice(question.id)} change={change} label="colab.answer.which" />}
      {prepared?.estado === 'fallida' && <p className="co-note" role="status">{t('colab.errors.bot_unavailable')}</p>}
      <div className="co-row"><Button busy={busy} tone="pri" onClick={() => void write()}>{t(to ? 'colab.mention.ask' : 'colab.answer.send')}</Button>
        {left ? null : offered && text.trim() ? <Button busy={busy} onClick={use}>{t('colab.answer.use')}</Button>
          : <Button busy={busy || (prepared?.estado === 'preparando' ? 'prepare' : '')} onClick={() => void run('prepare', {accion:'preparar', hilo:thread.id, bot:chosenBot(choice(question.id))})}>
            {t(prepared?.estado === 'preparando' ? 'colab.answer.preparing' : 'colab.answer.prepare')}</Button>}
        <Button busy={busy} onClick={() => void resolve(question.id, false)}>{t('colab.answer.decline')}</Button></div></>}
    {!question && <>
      {field('colab.message', 2)}
      <div className="co-row"><Button busy={busy} tone="pri" onClick={() => void write()}>{t(to ? 'colab.mention.ask' : 'colab.write')}</Button></div>
    </>}
    {!question && !handover && <>
      {adding ? <><div className="co-row" role="group" aria-label={t('colab.add')}>{missing.map(p => <Button key={p.id} busy={busy} onClick={() => { void run('add', {accion:'sumar', hilo:thread.id, persona:p.id}).then(done => { if (done) setAdding(false); }); }}>
          <span className="co-cut">{p.conectada ? p.nombre : t('colab.form.notConnected', {name:p.nombre})}</span></Button>)}
        <Button busy={busy} tone="ghost" onClick={() => setAdding(false)}>{t('colab.cancel')}</Button></div><p className="co-note">{t('colab.addNote')}</p></>
        : <div className="co-row">
          {missing.length > 0 && <Button busy={busy} onClick={() => setAdding(true)}>{t(thread.sala ? 'colab.add' : 'colab.makeRoom')}</Button>}
          {owner && !passing && <Button busy={busy} onClick={onHandOver}>{t('colab.kind.posta')}</Button>}
          {owner && <Button busy={busy} tone="ghost" onClick={() => void run('close', {accion:'cerrar', hilo:thread.id})}>{t('colab.close')}</Button>}
        </div>}
    </>}
  </footer>;
}

export function ThreadView({read, ...props}:Props & Readonly<{read:Read}>) {
  const {page, thread, typed:{fields, change}, busy, run, onBack} = props;
  const {t} = useTranslation(), {inline} = useNames(page);
  useRead(thread, read);
  const list = useRef<HTMLDivElement>(null), atEnd = useRef(true);
  const decisions = thread.eventos.filter(e => e.decision);
  // New messages, and a footer that grows, are followed only by who was reading the last one.
  useEffect(() => { if (list.current && atEnd.current) list.current.scrollTop = list.current.scrollHeight; });
  return <>
    <header className="co-head"><Back onClick={onBack} />
      <div className="co-row"><h1 className="co-grow" tabIndex={-1}>{thread.titulo}</h1>{thread.silenciado && <Muted />}<Tag status={statusOf(page, thread)} page={page} /></div>
      <p className="co-note">{t('colab.people', {owner:inline(thread.responsable), people:thread.personas.map(inline).join(', ')})}</p>
      <Followed page={page} thread={thread} busy={busy} run={run} say={props.say} />
      {thread.sala && thread.silenciado !== undefined && <div className="co-row"><Button busy={busy} tone="ghost" onClick={() => void run('mute', {accion:'silenciar', hilo:thread.id, si:!thread.silenciado})}>
        {t(thread.silenciado ? 'colab.mute.off' : 'colab.mute.on')}</Button>{thread.silenciado && <span className="co-note co-grow">{t('colab.mute.note')}</span>}</div>}
      {decisions.length > 0 && <div className="co-decisions"><b>{t('colab.decisions')}</b><ul>{decisions.map(e => <li key={e.id}><span>{e.texto}</span></li>)}</ul></div>}
    </header>
    <div className="co-body" role="log" aria-label={t('colab.messages')} tabIndex={0} ref={list}
      onScroll={event => { const box = event.currentTarget; atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 60; }}>
      {thread.eventos.map(event => <Message key={event.id} event={event} thread={thread} page={page} busy={busy} choice={<BotChoice page={page} thread={thread} fields={fields} slot={event.id} change={change} />}
        onDecision={si => void run('decide', {accion:'decision', evento:event.id, si})}
        onRetake={() => void run('retake', {accion:'retomar', evento:event.id, bot:chosenBot({page, thread, fields, slot:event.id})})}
        onDrop={() => void run('drop', {accion:'soltar', evento:event.id})} />)}
    </div>
    <Footer {...props} />
  </>;
}
