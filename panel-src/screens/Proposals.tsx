import { External, useEffect, useRef, useState, useTranslation } from "@fyso/panel";
import type { BizNoteProposal, BizNoteProposals } from "../api/biz";
import { Loading, Notice, Section } from "../components/ui";

const PILL:Record<string, string> = {pendiente:"pill-warn", aprobada:"pill-ok", rechazada:"pill-down", vencida:"pill-unk"};
// What the person can act on, in words of its own; anything else is the general error.
const EXPLAINED = ["environment_of_another", "reauthorize_required", "proposals_not_supported"];

export const day = (iso:string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, {day:"numeric", month:"short"}); };
/** The tab of Fyso Business where the people who approve decide. */
export const proposalsUrl = (bizUrl:string) => `${bizUrl.replace(/\/$/, "")}/contexto?pestana=propuestas`;

/** The signed-in person's own proposals for the shared context (theirs and their bots'). It only reads: deciding happens in Fyso Business. */
export function Proposals({bizUrl}:{bizUrl:string}) {
  const {t} = useTranslation();
  const [items, setItems] = useState<BizNoteProposal[]>(), [next, setNext] = useState(0);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const load = async (page:number) => {
    const current = ++epoch.current;
    setBusy(true); setError("");
    let value:BizNoteProposals|undefined;
    try {
      const response = await fetch(`/api/ext/biz/context/proposals?page=${page}`, {credentials:"same-origin", cache:"no-store", headers:{Accept:"application/json"}});
      if (response.ok) value = await response.json() as BizNoteProposals;
    } catch { /* the general error below */ }
    if (current !== epoch.current) return;
    setBusy(false);
    if (!value || !Array.isArray(value.proposals)) { setError(value?.error && EXPLAINED.includes(value.error) ? value.error : "failed"); return; }
    const fresh = value.proposals;
    // A proposal made meanwhile moves the pages: one already listed is not listed twice.
    setItems(before => page === 1 || !before ? fresh : [...before, ...fresh.filter(item => !before.some(old => old.id === item.id))]);
    setNext(value.more ? page + 1 : 0);
  };
  useEffect(()=>{ void load(1); return ()=>{ epoch.current++; }; }, []);

  return <Section id="biz-proposals-title" title={t("biz.proposals.title")} intro={t("biz.proposals.intro")}>
    {!items && !error && <Loading text={t("biz.loading")} card={false} />}
    {items?.length === 0 && <p className="mute">{t("biz.proposals.empty")}</p>}
    {!!items?.length && <ul className="list biz-context-list">{items.map(item=><ProposalRow key={item.id} item={item} />)}</ul>}
    {error && <Notice tone={error === "failed" ? "down" : "info"}>{t(`biz.proposals.errors.${error}`)}
      {error === "failed" && <> <button type="button" className="btn btn-sm btn-soft" onClick={()=>void load(items ? next || 1 : 1)}>{t("common.retry")}</button></>}</Notice>}
    {next > 0 && !error && <button type="button" className="btn btn-sm btn-soft" aria-busy={busy} disabled={busy} onClick={()=>void load(next)}>{t("biz.proposals.more")}</button>}
    {error !== "proposals_not_supported" && <>
      <p className="hint">{t("biz.proposals.footnote")}</p>
      <p><External href={proposalsUrl(bizUrl)}>{t("biz.proposals.open")}</External></p>
    </>}
  </Section>;
}

function ProposalRow({item}:{item:BizNoteProposal}) {
  const {t} = useTranslation();
  const expiry = day(item.expiresAt);
  const parts = [
    (item.action === "reemplazar" || item.action === "archivar") && t(`biz.proposals.actions.${item.action}`),
    item.department ?? t("biz.context.organization"),
    item.bot && t("biz.proposals.bot", {bot:item.bot}),
    expiry && item.state === "pendiente" && t("biz.proposals.expires", {date:expiry}),
    expiry && item.state === "vencida" && t("biz.proposals.expired", {date:expiry}),
  ].filter(Boolean);
  return <li className="row biz-context-row">
    <span className="grow"><span className={`pill ${PILL[item.state] ?? "pill-surface"}`}>{item.state in PILL ? t(`biz.proposals.states.${item.state}`) : item.state}</span><br />
      <strong>{item.title || t("biz.proposals.untitled")}</strong><br />
      {item.reason && <>{t("biz.proposals.reason", {reason:item.reason})}<br /></>}
      <span className="hint">{parts.join(" · ")}</span></span>
  </li>;
}
