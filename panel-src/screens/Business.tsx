import { useEffect, useRef, useState } from "@fyso/panel";
import { useTranslation } from "@fyso/panel";
import { External, RelTime, useDaguAction, useStore } from "@fyso/panel";
import type { BizDepartmentView, BizSnapshot } from "../api/biz";
import { Empty, Loading, Notice } from "../components/ui";
import { forget, read, refused, remember, remembered } from "../api/read";
import { LeverDetail, type LeverAnchor } from "./Lever";
import { CLOSED_REQUEST, LEVER_TONE, REQUEST_TONE, TONE } from "./tones";

// The department the person last looked at, or "" for Biz's own choice.
const LAST = "context.department";
const initials = (name:string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word=>word[0]?.toUpperCase()).join("") || "?";

/**
 * A department's dashboard, read-only: KPIs, objectives with progress, levers (each opens its detail), open requests, the
 * department's local bots and, when Biz offers them, its people. The extension serves only the departments the signed-in
 * person has (`department_not_allowed` otherwise, or `tool_denied` on a read the person's scope no longer covers: both are a refusal); a read-only role sees everything and no write action.
 * A refused department read recovers automatically once per department (forget everything, start again from the person's own
 * departments); a second refusal for the same department stops with a stable notice and no further query, so a scope that keeps
 * refusing never loops through context and department reads.
 */
export function Business({onContext, bizUrl, onOpenWork, onAdvance}:{onContext:(data:BizSnapshot|undefined)=>void; bizUrl?:string; onOpenWork?:()=>void; onAdvance?:(anchor:LeverAnchor)=>void}) {
  const {t, i18n} = useTranslation();
  const s = useStore();
  // Older frameworks have no direct route: the context then comes from the extension's workflow.
  const action = useDaguAction<BizSnapshot>(s.backend, "ext-biz-context", "result");
  // Nothing remembered shows before the first fresh read of this mount: the scope may have changed since it was stored.
  const [data, setData] = useState<BizSnapshot|undefined>();
  const [departments, setDepartments] = useState<BizSnapshot["departments"]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [extra, setExtra] = useState<BizDepartmentView>();
  const [extraFailed, setExtraFailed] = useState(false);
  const [lever, setLever] = useState<string>();
  const epoch = useRef(0), extraEpoch = useRef(0);
  // The departments the latest fresh read confirmed for the person: only those may show a remembered snapshot.
  const confirmed = useRef(new Set<string>());
  // The departments whose refused detail read already had its one automatic recovery: a second refusal stops, it does not reload.
  const recovered = useRef(new Set<string>());

  // A refusal means the person's scope is not what the screen shows: forget everything visible and remembered.
  const deny = () => {
    epoch.current++; extraEpoch.current++; confirmed.current = new Set();
    forget("context");
    setData(undefined); setDepartments([]); setExtra(undefined); setExtraFailed(false); setLever(undefined); setFailed(undefined); setLoading(false);
    onContext(undefined);
  };
  const loadExtra = async (id:string) => {
    const current = ++extraEpoch.current;
    setExtra(undefined); setExtraFailed(false);
    const result = await read<BizDepartmentView>(`department?department=${encodeURIComponent(id)}`, async()=>undefined);
    if (current !== extraEpoch.current) return;
    if (refused(result)) {
      const again = recovered.current.has(id);
      recovered.current.add(id);
      deny();
      if (again) setFailed("biz.departmentNotAllowed"); else void refresh("");
      return;
    }
    if (!result || result.error || !Array.isArray(result.levers)) { setExtraFailed(true); return; }
    setExtra(result);
  };
  const refresh = async (id:string) => {
    const current = ++epoch.current;
    setFailed(undefined); setLever(undefined); extraEpoch.current++;
    // Show what this department looked like last time while the fresh read runs, only if it is still the person's.
    const cached = confirmed.current.has(id) ? remembered<BizSnapshot>(`context:${id}`) : undefined;
    if (cached) { setData(cached); onContext(cached); }
    setLoading(true);
    // Biz opens the only department itself, in the same read.
    const result = await read<BizSnapshot>(`context?department=${encodeURIComponent(id)}`, ()=>action.start({FYSO_BIZ_DEPARTMENT:id}));
    if (current !== epoch.current) return;
    setLoading(false);
    // A department remembered from an earlier visit may no longer be the person's: show nothing of it and start again from their own.
    if (refused(result)) {
      deny();
      if (id) void refresh(""); else setFailed("biz.noDepartments");
      return;
    }
    if (!result || !Array.isArray(result.departments)) { setFailed(result ? "biz.connectionError" : "biz.teamErrors.workflow_not_started"); return; }
    confirmed.current = new Set(result.departments.map(d=>d.id));
    setDepartments(result.departments);
    setData(result); onContext(result);
    remember(`context:${id}`, result); remember(LAST, id);
    if (result.department && result.department !== id) remember(`context:${result.department}`, result);
    if (result.department) void loadExtra(result.department);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(()=>{ void refresh(remembered<string>(LAST) ?? ""); return ()=>{epoch.current++;extraEpoch.current++;}; }, []);

  const format = (v:number|null) => v === null ? "—" : new Intl.NumberFormat(i18n.language).format(v);
  const status = (value:string) => t(`biz.states.${value}`, {defaultValue:value || t("biz.unknown")});
  // Progress is computed by the extension with Biz's own formula; the panel only renders it.
  const percent = (fraction:number|undefined) => Math.round(Math.max(0, Math.min(1, fraction ?? 0)) * 100);
  const department = data?.department ?? "";
  const current = departments.find(d=>d.id === department);
  const departmentName = current?.name ?? "";
  const roleLabel = (role:string) => t(`access.role.${role}`, {defaultValue:role});
  const readOnly = current?.write === false;
  const levers = extra?.levers ?? [];
  const open = lever ? levers.find(l=>l.id === lever) : undefined;
  const openRequests = (data?.requests ?? []).filter(r=>!CLOSED_REQUEST.has(r.status));
  const triggerLine = (l:BizDepartmentView["levers"][number]) => l.trigger === "single" ? t("biz.leverTrigger.single") : l.trigger === "recurring" ? (l.recurrence?.text || t(`biz.leverTrigger.${l.recurrence?.kind || "recurring"}`)) : "";

  if (open) return <LeverDetail lever={open} objective={data?.objectives.find(o=>o.id === open.objectiveId)} department={departmentName} departmentId={department}
    readOnly={readOnly} bizUrl={bizUrl} onBack={()=>setLever(undefined)} onAdvance={anchor=>onAdvance?.(anchor)} />;

  return <div className="biz-stack">
    <div className="card biz-toolbar biz-picker">
      {departments.length > 1 ? <label className="field biz-inline">{t("biz.department")}<select className="input select" value={department} onChange={e=>void refresh(e.target.value)}><option value="">{t("biz.selectDepartment")}</option>{departments.map(d=><option value={d.id} key={d.id}>{d.name}</option>)}</select></label>
        : departments.length === 1 && <span className="pill pill-surface">{departments[0].name}</span>}
      {current?.role && <span className="pill pill-accent">{roleLabel(current.role)}</span>}
      <span className="mute grow">{t("biz.departmentScope")}</span>
      {data && <span className="hint">{loading ? t("biz.refreshing") : <>{t("biz.updated")} <RelTime at={data.collectedAt}/></>}</span>}
      <button type="button" className="btn btn-sm btn-soft" disabled={loading} onClick={()=>void refresh(department)}>{t(loading ? "biz.loading" : "biz.refresh")}</button>
      {bizUrl && <External href={bizUrl}>{t("biz.open")}</External>}
    </div>

    {failed && <Notice tone="down">{t(failed)}</Notice>}
    {!data && !failed && <Loading text={t("biz.loading")} />}
    {data && !data.department && <Empty icon="◎"><p>{t(departments.length ? "biz.chooseDepartment" : "biz.noDepartments")}</p></Empty>}
    {data?.department && <>
      {readOnly && <Notice tone="warn">{t("biz.readOnlyNotice", {department:departmentName})}</Notice>}
      {data.warnings.length > 0 && <Notice tone="warn">{t("biz.partial")}</Notice>}

      <section className="biz-stack" aria-labelledby="biz-kpis">
        <h2 id="biz-kpis" className="biz-h2">{t("biz.kpis")}</h2>
        {!data.kpis.length ? <p className="mute">{t("biz.kpisEmpty")}</p> :
          <div className="biz-kpi-grid">{data.kpis.map(k=><article className="card biz-kpi" key={k.id}>
            <div className="connector-heading"><span className="biz-kpi-name">{k.name}</span>{k.status && <span className={`pill ${TONE[k.status] ?? "pill-unk"}`}>{status(k.status)}</span>}</div>
            <span className="stat">{format(k.value)}{k.value !== null && k.unit && <small className="biz-unit"> {k.unit}</small>}</span>
            <span className="hint">{t("biz.target")} {t(`biz.operators.${k.operator}`, {defaultValue:k.operator})} {format(k.target)}{k.operator === "entre" && k.targetMax != null && ` – ${format(k.targetMax)}`}{k.window !== null && ` · ${t("biz.window", {count:k.window})}`}</span>
          </article>)}</div>}
      </section>

      <div className="biz-cols">
        <div className="biz-main">
          <section className="card biz-section" aria-labelledby="biz-objectives">
            <div className="biz-section-head"><h2 id="biz-objectives" className="biz-title">{t("biz.objectives")}</h2><span className="hint">{t("biz.progressFormula")}</span></div>
            {!data.objectives.length && <p className="mute">{t("biz.objectivesEmpty")}</p>}
            {data.objectives.map(o=>{ const total = percent(o.progress); return <article className="biz-objective" key={o.id}>
              <div className="connector-heading"><h3>{o.name}</h3><span className="biz-pct">{total}%</span></div>
              <div className="biz-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={total} aria-label={o.name}><span style={{width:`${total}%`}} /></div>
              {o.keyResults.map(kr=>{ const pct = percent(kr.progress); return <div className="biz-kr" key={kr.id}>
                <div className="biz-kr-line"><span className="grow">{t("biz.krLabel", {name:kr.name})}</span>
                  <span className="hint">{format(kr.initial)} → {format(kr.target)} · {t("biz.krCurrent", {value:format(kr.value)})}</span><b>{pct}%</b></div>
                <div className="biz-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={kr.name}><span style={{width:`${pct}%`}} /></div>
              </div>; })}
            </article>; })}
          </section>

          <section className="card biz-section" aria-labelledby="biz-levers">
            <div className="biz-section-head"><h2 id="biz-levers" className="biz-title">{t("biz.levers")}</h2><span className="hint">{t("biz.leversDecideInBiz")}</span></div>
            {!extra && !extraFailed && <Loading card={false} text={t("biz.loadingPlan")} />}
            {extraFailed && <Notice tone="warn">{t("biz.departmentExtraFailed")}</Notice>}
            {extra && !extra.leversSupported && <p className="mute">{t("biz.leversUnsupported")}</p>}
            {extra?.leversSupported && !levers.length && <p className="mute">{t("biz.leversEmpty")}</p>}
            {levers.length > 0 && <ul className="biz-flat">{levers.map(l=><li key={l.id}><button type="button" className="row biz-row-btn" onClick={()=>setLever(l.id)}>
              <span className="grow"><b>{l.name}</b><br /><span className="hint">{[data.objectives.find(o=>o.id === l.objectiveId)?.keyResults.find(k=>k.id === l.krId)?.name, triggerLine(l)].filter(Boolean).join(" · ")}</span></span>
              <span className={`pill ${LEVER_TONE[l.status] ?? "pill-unk"}`}>{status(l.status)}</span>
              {l.pendingChange && <span className="pill pill-warn">{t(l.pendingChange.type === "cut" ? "biz.leverPendingCutPill" : "biz.leverPendingReinforcePill")}</span>}
              <span className="mute" aria-hidden="true">›</span>
            </button></li>)}</ul>}
          </section>
        </div>

        <div className="biz-side">
          <section className="card biz-section" aria-labelledby="biz-open-requests">
            <div className="biz-section-head"><h2 id="biz-open-requests" className="biz-title">{t("biz.openRequests")}</h2>{onOpenWork && <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenWork}>{t("biz.seeInWork")}</button>}</div>
            {!openRequests.length ? <p className="mute">{t("biz.openRequestsEmpty")}</p> : <ul className="biz-flat">{openRequests.map(r=><li className="row" key={r.id}>
              <span className="grow"><b>{r.name || r.id}</b>{r.executor && <><br /><span className="hint">{t(`biz.executors.${r.executor}`, {defaultValue:r.executor})}</span></>}</span>
              <span className={`pill ${REQUEST_TONE[r.status] ?? "pill-unk"}`}>{status(r.status)}</span>
            </li>)}</ul>}
          </section>

          <section className="card biz-section" aria-labelledby="biz-dept-bots">
            <h2 id="biz-dept-bots" className="biz-title">{t("biz.departmentBots")}</h2>
            {!extra ? (extraFailed ? <p className="mute">{t("biz.departmentBotsEmpty")}</p> : <Loading card={false} text={t("biz.loading")} />)
              : !extra.bots.length ? <p className="mute">{t("biz.departmentBotsEmpty")}</p>
              : <ul className="biz-flat">{extra.bots.map(b=><li className="row" key={`${b.team}/${b.name}`}><span className="avatar" aria-hidden="true">{initials(b.name)}</span><span className="grow"><b>{b.name}</b><br /><span className="hint">{b.team}</span></span></li>)}</ul>}
          </section>

          {extra?.people.supported && <section className="card biz-section" aria-labelledby="biz-dept-people">
            <h2 id="biz-dept-people" className="biz-title">{t("biz.departmentPeople")}</h2>
            {!extra.people.list.length ? <p className="mute">{t("biz.departmentPeopleEmpty")}</p>
              : <ul className="biz-flat">{extra.people.list.map(p=><li className="row" key={p.id || p.name}><span className="grow">{p.name}</span>{p.role && <span className="pill pill-surface">{roleLabel(p.role)}</span>}</li>)}</ul>}
          </section>}
        </div>
      </div>
      {(data.truncated || extra?.truncated) && <p className="note">{t("biz.truncated")}</p>}
    </>}
  </div>;
}
