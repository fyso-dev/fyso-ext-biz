import { External, useEffect, useRef, useState, useTranslation } from "@fyso/panel";
import type { BizNote, BizNotes, BizSnapshot, BizWikiProposal } from "../api/biz";
import { usePanelAccess } from "../api/panel-access";
import { read } from "../api/read";
import { Empty, Loading, Notice } from "../components/ui";
import { Proposals, day, proposalsUrl } from "./Proposals";

const TYPES = ["decision", "contexto", "aprendizaje"] as const;
const PILL:Record<string, string> = {decision:"pill-accent", contexto:"pill-surface", aprendizaje:"pill-ok"};
const json = {"Content-Type":"application/json", Accept:"application/json"};

/** What a share ended in: a note its department reads already, or a proposal that waits for a person. */
type Shared = {department:string; pending:boolean; expires:string};

/**
 * "Shared context" tab: what the selected department and the organization know, and sharing from the wiki. `ownProposals`: each
 * person signs in as themselves (Biz-managed access), so their own proposals show too and a share goes in their name.
 */
export function Context({bizUrl, ownProposals = false}:{bizUrl?:string; ownProposals?:boolean}) {
  const {t} = useTranslation();
  const grants = usePanelAccess();
  const [snapshot, setSnapshot] = useState<BizSnapshot>();
  const [department, setDepartment] = useState("");
  const [query, setQuery] = useState(""), [type, setType] = useState("");
  const [data, setData] = useState<BizNotes>();
  const [none, setNone] = useState(false), [failed, setFailed] = useState(false), [sharing, setSharing] = useState(false), [shared, setShared] = useState<Shared>();
  const epoch = useRef(0);

  useEffect(()=>{
    let live = true;
    void read<BizSnapshot>("context?department=", async()=>undefined).then(value=>{
      if (!live) return;
      if (!value || !Array.isArray(value.departments)) { setFailed(true); setNone(value?.error === "department_not_allowed"); } else { setSnapshot(value); setDepartment(value.department || ""); }
    });
    return ()=>{ live = false; };
  }, []);

  const [search, setSearch] = useState("");
  useEffect(()=>{ const id = setTimeout(()=>setSearch(query.trim()), 350); return ()=>clearTimeout(id); }, [query]);
  const load = async () => {
    const current = ++epoch.current;
    setData(undefined); setFailed(false);
    const params = new URLSearchParams({department, ...(search && {q:search}), ...(type && {type})});
    const value = await read<BizNotes>(`notes?${params}`, async()=>undefined);
    if (current !== epoch.current) return;
    if (!value || value.error || !Array.isArray(value.notes)) setFailed(true); else setData(value);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(()=>{ if (snapshot) void load(); return ()=>{ epoch.current++; }; }, [snapshot, department, search, type]);

  if (failed && !snapshot) return <Notice tone="down">{t(none ? "biz.noDepartments" : "biz.context.error")}</Notice>;
  if (!snapshot) return <Loading text={t("biz.loading")} />;
  const name = snapshot.departments.find(d=>d.id === department)?.name;
  // The context lists the person's own departments, each flagged `write: false` for a read-only role (viewer.cjs); the extension checks it again on the server.
  const writable = snapshot.departments.filter(d=>d.write !== false);
  const mayShare = !grants.loading && !grants.failed && grants.can("action:biz:share-context") && writable.length > 0;

  return <div className="biz-context">
    <section className="card biz-section biz-context-main" aria-labelledby="biz-context-title">
      <div className="biz-section-head">
        <div className="biz-section-title">
          <h2 id="biz-context-title" className="biz-title">{name ? t("biz.context.titleDepartment", {department:name}) : t("biz.context.title")}</h2>
          <p className="mute">{t("biz.context.subtitle", {department:name ?? t("biz.context.allDepartments")})}</p>
        </div>
        {mayShare && <div className="biz-section-actions"><button type="button" className="btn btn-pri" onClick={()=>{ setShared(undefined); setSharing(true); }}>{t("biz.context.share")}</button></div>}
      </div>
      <div className="biz-toolbar">
        <select className="input select" aria-label={t("biz.department")} value={department} onChange={e=>setDepartment(e.target.value)}>
          <option value="">{t("biz.context.allDepartments")}</option>
          {snapshot.departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <input className="input biz-context-search" type="search" aria-label={t("biz.context.search")} placeholder={t("biz.context.searchPlaceholder")} value={query} onChange={e=>setQuery(e.target.value)} />
        <select className="input select" aria-label={t("biz.context.type")} value={type} onChange={e=>setType(e.target.value)}>
          <option value="">{t("biz.context.allTypes")}</option>
          {TYPES.map(value=><option key={value} value={value}>{t(`biz.context.types.${value}`)}</option>)}
        </select>
      </div>
      {shared && !shared.pending && <Notice tone="ok">{t("biz.context.shared", {department:shared.department})}</Notice>}
      {shared?.pending && <Notice tone="info">{t("biz.context.waiting", {department:shared.department})}{shared.expires && ` ${t("biz.context.waitingUntil", {date:shared.expires})}`}
        {bizUrl && <> <External href={proposalsUrl(bizUrl)}>{t("biz.proposals.open")}</External></>}</Notice>}
      {failed ? <Notice tone="down">{t("biz.context.error")} <button type="button" className="btn btn-sm btn-soft" onClick={()=>void load()}>{t("common.retry")}</button></Notice>
        : !data ? <Loading text={t("biz.loading")} card={false} />
        : <>
          {data.notes.length === 0 && data.documents.length === 0 && <Empty icon="∅"><p>{t(search || type ? "biz.context.noMatches" : "biz.context.empty")}</p></Empty>}
          {data.notes.length > 0 && <ul className="list biz-context-list">{data.notes.map(note=><NoteRow key={note.id} note={note} />)}</ul>}
          {data.documents.length > 0 && <div className="biz-subsection"><h3>{t("biz.context.documents")}</h3>
            <ul className="list biz-context-list">{data.documents.map((doc, index)=><li key={`${doc.id}-${index}`} className="row biz-context-row">
              <span className="pill pill-surface">{t("biz.context.document")}</span>
              <span className="grow"><strong>{doc.title || doc.file}</strong><br /><span className="hint">{doc.excerpt}</span><br /><span className="hint">{doc.department ?? t("biz.context.organization")}</span></span>
            </li>)}</ul></div>}
          {data.documentsUnavailable && <p className="hint">{t("biz.context.documentsUnavailable")}</p>}
          {data.more && <p className="hint">{t("biz.context.more")}</p>}
        </>}
    </section>

    <aside className="biz-context-side">
      {ownProposals && bizUrl && <Proposals bizUrl={bizUrl} />}
      <section className="card biz-section" aria-labelledby="biz-where-title">
        <h2 id="biz-where-title" className="biz-title">{t("biz.context.whereTitle")}</h2>
        <p><strong>{t("biz.context.whereBiz")}</strong>: {t("biz.context.whereBizText")}</p>
        <p><strong>{t("biz.context.whereWiki")}</strong>: {t("biz.context.whereWikiText")}</p>
        <p className="hint">{t("biz.context.whereAgents")}</p>
      </section>
    </aside>

    {sharing && <ShareDialog departments={writable} initial={department} own={ownProposals} onClose={()=>setSharing(false)} onShared={result=>{ setSharing(false); setShared(result); void load(); }} />}
  </div>;
}

function NoteRow({note}:{note:BizNote}) {
  const {t} = useTranslation();
  const who = note.author ? (note.byAgent ? t("biz.context.byAgent", {person:note.author}) : note.author) : t(note.byAgent ? "biz.context.agent" : "biz.context.unknownAuthor");
  const parts = [note.why && t("biz.context.why", {why:note.why}), who, note.request && t("biz.context.fromRequest", {id:note.request}), note.department ?? t("biz.context.organization"), day(note.createdAt)].filter(Boolean);
  return <li className="row biz-context-row">
    <span className={`pill ${PILL[note.type] ?? "pill-surface"}`}>{TYPES.includes(note.type as typeof TYPES[number]) ? t(`biz.context.types.${note.type}`) : note.type}</span>
    <span className="grow"><strong>{note.title}</strong><br />{note.text}<br /><span className="hint">{parts.join(" · ")}</span></span>
  </li>;
}

type Outcome = {tone:"ok"|"down"|"warn"; text:string};
function ShareDialog({departments, initial, own, onClose, onShared}:{departments:{id:string;name:string}[]; initial:string; own:boolean; onClose:()=>void; onShared:(shared:Shared)=>void}) {
  const {t} = useTranslation();
  const [pages, setPages] = useState<string[]>(), [path, setPath] = useState("");
  const [department, setDepartment] = useState(departments.find(d=>d.id === initial)?.id ?? departments[0]?.id ?? "");
  const [type, setType] = useState<typeof TYPES[number]>("aprendizaje");
  const [title, setTitle] = useState(""), [text, setText] = useState(""), [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false), [outcome, setOutcome] = useState<Outcome>(), [sent, setSent] = useState(false);
  const pick = useRef(0), first = useRef<HTMLSelectElement>(null);

  useEffect(()=>{
    let live = true;
    void read<{pages?:string[]}>("wiki", async()=>undefined).then(value=>{ if (live) setPages(Array.isArray(value?.pages) ? value.pages : []); });
    first.current?.focus();
    const close = (event:KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", close);
    return ()=>{ live = false; document.removeEventListener("keydown", close); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = async (next:string) => {
    setPath(next); setOutcome(undefined); setSent(false);
    const current = ++pick.current;
    if (!next) { setTitle(""); setText(""); return; }
    const value = await read<BizWikiProposal>(`wiki/page?path=${encodeURIComponent(next)}`, async()=>undefined);
    if (current !== pick.current) return;
    if (!value || value.error) { setOutcome({tone:"down", text:t("biz.context.pageError")}); return; }
    setTitle(value.title); setText(value.text);
  };
  const target = departments.find(d=>d.id === department)?.name ?? "";
  const ready = !!path && !!department && title.trim().length > 0 && text.trim().length > 0 && (type !== "decision" || why.trim().length > 0);
  const submit = async (event:React.FormEvent) => {
    event.preventDefault();
    // An uncertain answer is never retried automatically: the person checks the list first.
    if (!ready || busy || sent) return;
    setBusy(true); setOutcome(undefined);
    try {
      const response = await fetch("/api/ext/biz/context/share", {method:"POST", credentials:"same-origin", headers:json, body:JSON.stringify({path, department, type, title, text, why})});
      const result = await response.json().catch(()=>({}));
      if (result.id) { setSent(true); onShared({department:target, pending:result.pending === true, expires:result.pending ? day(result.expiresAt) : ""}); return; }
      if (result.error === "refused" && typeof result.code === "string") { setOutcome({tone:"down", text:t(`biz.context.refusals.${result.code}`, {defaultValue:t("biz.context.refusals.other")})}); return; }
      if (result.error === "uncertain" || !result.error) { setSent(true); setOutcome({tone:"warn", text:t("biz.context.uncertain")}); return; }
      setOutcome({tone:"down", text:t(`biz.context.errors.${result.error}`, {defaultValue:t("biz.context.errors.operation_failed")})});
    } catch {
      setSent(true); setOutcome({tone:"warn", text:t("biz.context.uncertain")});
    } finally { setBusy(false); }
  };

  return <div className="biz-dialog-backdrop">
    <form className="card biz-dialog" role="dialog" aria-modal="true" aria-labelledby="biz-share-title" onSubmit={e=>void submit(e)}>
      <h2 id="biz-share-title" className="biz-title">{t("biz.context.shareTitle")}</h2>
      <p className="mute">{t(own ? "biz.context.shareIntroOwn" : "biz.context.shareIntro")}</p>
      <label className="field">{t("biz.context.page")}
        <select ref={first} required className="input select" value={path} disabled={!pages} onChange={e=>void choose(e.target.value)}>
          <option value="">{pages && pages.length === 0 ? t("biz.context.noPages") : t("biz.context.choosePage")}</option>
          {pages?.map(page=><option key={page} value={page}>{page}</option>)}
        </select>
      </label>
      <div className="biz-dialog-grid">
        <label className="field">{t("biz.department")}
          <select required className="input select" value={department} onChange={e=>setDepartment(e.target.value)}>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select>
          <span className="hint">{t("biz.context.departmentHint")}</span>
        </label>
        <label className="field">{t("biz.context.type")}
          <select className="input select" value={type} onChange={e=>setType(e.target.value as typeof TYPES[number])}>{TYPES.map(value=><option key={value} value={value}>{t(`biz.context.types.${value}`)}</option>)}</select>
        </label>
      </div>
      <label className="field">{t("biz.context.noteTitle")}<input required maxLength={200} className="input" value={title} onChange={e=>setTitle(e.target.value)} /></label>
      <label className="field">{t("biz.context.note")}
        <textarea required maxLength={4000} className="input textarea" rows={4} value={text} onChange={e=>setText(e.target.value)} />
        <span className="hint">{t("biz.context.noteHint")}</span>
      </label>
      {type === "decision" && <label className="field">{t("biz.context.whyLabel")}<textarea required maxLength={4000} className="input textarea" rows={2} value={why} onChange={e=>setWhy(e.target.value)} /></label>}
      {outcome && <Notice tone={outcome.tone}>{outcome.text}</Notice>}
      <div className="biz-dialog-actions">
        <button type="button" className="btn btn-ghost" onClick={onClose}>{sent ? t("common.close") : t("biz.context.cancel")}</button>
        <button type="submit" className="btn btn-pri" aria-busy={busy} disabled={!ready || busy || sent}>{t("biz.context.shareWith", {department:target})}</button>
      </div>
    </form>
  </div>;
}
