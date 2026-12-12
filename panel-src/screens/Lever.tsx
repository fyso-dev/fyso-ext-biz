import { useTranslation } from "@fyso/panel";
import { External } from "@fyso/panel";
import type { BizDepartmentView, BizSnapshot } from "../api/biz";
import { Notice } from "../components/ui";
import { LEVER_TONE, REQUEST_TONE } from "./tones";

export type LeverRow = BizDepartmentView["levers"][number];
export type LeverAnchor = {department:string; objective:string; lever:string};

/**
 * One lever as the objective plan returns it (`vision_objetivo`): read-only. Approving, reinforcing or cutting is a human
 * decision made in Fyso Business, so the only actions here are the link there and bringing the next round forward in Work.
 */
export function LeverDetail({lever, objective, department, departmentId, readOnly, bizUrl, onBack, onAdvance}:{
  lever:LeverRow; objective?:BizSnapshot["objectives"][number]; department:string; departmentId:string; readOnly:boolean; bizUrl?:string; onBack:()=>void; onAdvance:(anchor:LeverAnchor)=>void}) {
  const {t, i18n} = useTranslation();
  const kr = objective?.keyResults.find(k=>k.id === lever.krId);
  const format = (v:number|null|undefined) => v == null ? "—" : new Intl.NumberFormat(i18n.language).format(v);
  const when = (value:string) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(i18n.language, {dateStyle:"medium"}).format(date); };
  const percent = (fraction:number|undefined) => Math.round(Math.max(0, Math.min(1, fraction ?? 0)) * 100);
  const state = (value:string) => t(`biz.states.${value}`, {defaultValue:value || t("biz.unknown")});
  const assignee = lever.assignment === "otro_agente" && lever.assignee ? lever.assignee : lever.assignment ? t(`biz.assignments.${lever.assignment}`, {defaultValue:lever.assignment}) : "";
  const recurrence = (r:typeof lever.recurrence) => r ? (r.text || (r.kind ? t(`biz.leverTrigger.${r.kind}`) : t("biz.leverTrigger.recurring"))) : "";
  const trigger = lever.trigger === "single" ? t("biz.leverTrigger.single") : lever.trigger === "recurring" ? recurrence(lever.recurrence) : "";
  // Biz brings a round forward only for a recurring lever that is approved or reinforced.
  const canAdvance = !readOnly && lever.trigger === "recurring" && (lever.status === "aprobada" || lever.status === "reforzada");
  const decide = bizUrl ? `${bizUrl.replace(/\/$/, "")}/objetivos/${encodeURIComponent(lever.objectiveId)}?tab=plan#palanca-${encodeURIComponent(lever.id)}` : "";
  const change = lever.pendingChange;
  const proposed = change?.fields ? [
    change.fields.name && t("biz.leverChangeName", {value:change.fields.name}),
    change.fields.description && t("biz.leverChangeDescription", {value:change.fields.description}),
    change.fields.hypothesis && t("biz.leverChangeHypothesis", {value:change.fields.hypothesis}),
    change.fields.trigger && t("biz.leverChangeTrigger", {value:change.fields.trigger === "single" ? t("biz.leverTrigger.single") : recurrence(change.fields.recurrence)}),
  ].filter(Boolean) as string[] : [];

  return <div className="biz-stack">
    <button type="button" className="btn btn-sm btn-ghost biz-back" onClick={onBack}>‹ {department} · {t("biz.levers")}</button>
    <div className="biz-lever-head">
      <div className="biz-stack grow">
        <div className="biz-lever-title"><h2 className="biz-title">{lever.name}</h2><span className={`pill ${LEVER_TONE[lever.status] ?? "pill-unk"}`}>{state(lever.status)}</span></div>
        <p className="hint">{[objective && t("biz.leverObjective", {name:objective.name}), kr && t("biz.leverKr", {name:kr.name}), assignee].filter(Boolean).join(" · ")}</p>
      </div>
      <div className="connector-actions">
        {canAdvance && <button type="button" className="btn btn-soft" onClick={()=>onAdvance({department:departmentId, objective:lever.objectiveId, lever:lever.id})}>{t("biz.leverAdvance")}</button>}
        {decide && <External href={decide}>{t("biz.leverDecide")}</External>}
      </div>
    </div>

    {change && <Notice tone="warn">
      <p>{t(change.type === "cut" ? "biz.leverPendingCut" : "biz.leverPendingReinforce")}{change.reason && ` ${change.reason}`}</p>
      {proposed.map(line=><p key={line} className="hint">{line}</p>)}
      <p className="hint">{t("biz.leverPendingWaiting")}</p>
    </Notice>}

    <div className="biz-cols">
      <div className="biz-main">
        <section className="card biz-section" aria-label={t("biz.leverAbout")}>
          {lever.description && <div className="biz-field"><span className="biz-label">{t("biz.leverDoes")}</span><span>{lever.description}</span></div>}
          {lever.hypothesis && <div className="biz-field"><span className="biz-label">{t("biz.leverHypothesis")}</span><span>{lever.hypothesis}</span></div>}
          {lever.status === "cortada" && lever.cutReason && <div className="biz-field"><span className="biz-label">{t("biz.leverCutReason")}</span><span>{lever.cutReason}</span></div>}
          <div className="biz-facts">
            {trigger && <div className="biz-field"><span className="biz-label">{t("biz.leverTriggerLabel")}</span><span>{trigger}</span></div>}
            {lever.nextRound && <div className="biz-field"><span className="biz-label">{t("biz.leverNextRound")}</span><span>{when(lever.nextRound.at)}</span><span className="hint">{t(lever.nextRound.automatic ? "biz.leverRoundAutomatic" : "biz.leverRoundManual")}</span></div>}
            {kr && <div className="biz-field"><span className="biz-label">{t("biz.leverKrToday")}</span>
              <span>{format(kr.initial)} → {format(kr.target)} · {t("biz.krCurrent", {value:format(kr.value)})} · <b>{percent(kr.progress)}%</b></span></div>}
          </div>
        </section>

        <section className="card biz-section" aria-labelledby="biz-lever-learnings">
          <h2 id="biz-lever-learnings" className="biz-title">{t("biz.leverLearnings")}</h2>
          {!lever.learnings.length ? <p className="mute">{t("biz.leverLearningsEmpty")}</p> : <ul className="biz-flat">{lever.learnings.map(a=><li className="biz-learning" key={a.id}>
            {a.tried && <b>{a.tried}</b>}
            {a.conclusion && <span>{a.conclusion}</span>}
            {(a.expected || a.measured) && <span className="hint">{[a.expected && t("biz.leverExpected", {value:a.expected}), a.measured && t("biz.leverMeasured", {value:a.measured})].filter(Boolean).join(" · ")}</span>}
            <span className="hint">{[a.agent || a.author, a.at && when(a.at)].filter(Boolean).join(" · ")}</span>
          </li>)}</ul>}
        </section>
      </div>

      <div className="biz-side">
        <section className="card biz-section" aria-labelledby="biz-lever-requests">
          <h2 id="biz-lever-requests" className="biz-title">{t("biz.leverRequests")}</h2>
          {!lever.requests.length ? <p className="mute">{t("biz.leverRequestsEmpty")}</p> : <ul className="biz-flat">{lever.requests.map(r=><li className="row" key={r.id}>
            <span className="grow"><b>{r.name || r.id}</b>{(r.round || r.createdAt) && <><br /><span className="hint">{when(r.round || r.createdAt)}</span></>}</span>
            <span className={`pill ${REQUEST_TONE[r.status] ?? "pill-unk"}`}>{state(r.status)}</span>
          </li>)}</ul>}
        </section>
      </div>
    </div>
  </div>;
}
