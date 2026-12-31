import {Mail} from './Mail';
import { useEffect, useRef, useState } from "@fyso/panel";
import { useTranslation } from "@fyso/panel";
import { External, useDaguAction, useStore } from "@fyso/panel";
import type { BizOverview, BizSnapshot, BizStatus } from "../api/biz";
import { usePanelAccess } from "../api/panel-access";
import { forget, read, remember, remembered } from "../api/read";
import { Teams } from "./Teams";
import { Business } from "./Business";
import type { LeverAnchor } from "./Lever";
import { Work } from "./Work";
import { Context } from "./Context";
import { Access, useBizAccess, useManagedAccess } from "./Access";
import { Setup } from "./Setup";
import { Empty, Loading, Notice } from "../components/ui";

type Tab = "teams" | "department" | "work" | "context" | "access" | "setup";

export function Biz() {
  const {t} = useTranslation();
  const s = useStore();
  const extension = s.extensions.data?.find(e=>e.id === "biz");
  const installed = !!extension;
  const tokenSet = extension?.secrets.find(secret=>secret.name === "BOT_FYSO_BIZ_TOKEN")?.set;
  const teamsAction = useDaguAction<BizOverview>(s.backend, "ext-biz-team", "result");
  const logoutAction = useDaguAction<BizStatus>(s.backend, "ext-biz-team", "result");
  // The last answer shows at once; the page refreshes it in the background.
  const [overview, setOverview] = useState<BizOverview|undefined>(()=>{
    const cached = remembered<BizOverview>("overview");
    return cached?.connection?.connected ? cached : undefined;
  });
  const [loading, setLoading] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [disconnectError, setDisconnectError] = useState<"disconnectDenied"|"disconnectFailed">();
  const [context, setContext] = useState<BizSnapshot>();
  const [tab, setTab] = useState<Tab>(()=>{ if (new URLSearchParams(location.search).get("page") === "publication") return "setup"; try { const saved = sessionStorage.getItem("biz.tab"); return saved === "department" || saved === "business" ? "department" : "teams"; } catch { return "teams"; } });
  // The lever a person brought the next round forward for: Work opens with it preselected.
  const [anchor, setAnchor] = useState<LeverAnchor&{nonce:number}>();
  // Biz-managed access only: the person's departments and framework freedom (null otherwise).
  const access = useBizAccess();
  // Managed access configured at all (profile/status answers 200) and whether a profile session exists.
  const managed = useManagedAccess();
  // Setup is the entry to Connect, so it shows whenever managed access is configured; Access needs the session.
  const showSetup = managed?.managed === true;
  const showAccess = showSetup && managed?.connected === true && !!access;
  // The agent's connection is the project's single grant: only a Biz administrator connects or disconnects it
  // (everyone else signs in with their own account and sees the page by their levels).
  const grants = usePanelAccess();
  const canConnect = grants.can("action:biz:connect-agent");
  const canDisconnect = grants.can("action:biz:disconnect-agent");
  const bizBot = s.runtimeBots.data?.find(b=>b.name === "Biz Partner");
  const epoch = useRef(0);

  const load = async () => {
    const current = ++epoch.current;
    setLoading(true);
    const result = await read<BizOverview>("teams", ()=>teamsAction.start({FYSO_BIZ_OP:"teams"}));
    if (current !== epoch.current) return;
    setLoading(false);
    const next:BizOverview = result?.connection ? result : {connection:overview?.connection, error:result ? result.error ?? "connection_failed" : "workflow_not_started"};
    setOverview(next);
    if (!next.error) remember("overview", next);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(()=>{ if (installed) void load(); return ()=>{ epoch.current++; }; }, [installed, tokenSet]);
  const choose = (next:Tab) => { setTab(next); try { sessionStorage.setItem("biz.tab", next); } catch { /* optional */ } };
  const advance = (next:LeverAnchor) => { setAnchor({...next, nonce:Date.now()}); choose("work"); };
  const disconnect = async () => {
    if (leaving || !canDisconnect) return;
    setLeaving(true); setDisconnectError(undefined);
    try {
      const response = await fetch("/api/ext/biz/logout", {method:"POST", credentials:"same-origin", headers:{Accept:"application/json"}});
      if (response.status === 401 || response.status === 403) {
        setDisconnectError("disconnectDenied");
        return;
      }
      const json = (response.headers.get("content-type") ?? "").includes("application/json");
      // Older gateways have no agent logout endpoint. Never retry an ambiguous mutation or a denial.
      const unavailable = response.status === 404 || response.status === 405 || (response.ok && !json);
      const result:BizStatus|undefined = unavailable
        ? await logoutAction.start({FYSO_BIZ_OP:"logout"})
        : response.ok ? await response.json() : undefined;
      if (result?.connected !== false || result.error) { setDisconnectError("disconnectFailed"); return; }
      forget(); setOverview(undefined); setContext(undefined);
      await load();
    } catch {
      setDisconnectError("disconnectFailed");
    } finally {
      setLeaving(false);
    }
  };
  const connection = overview?.connection;
  const verifyingConnection = loading || managed === undefined || (managed.connected && access === undefined);
  const activeTab = connection?.connected === false ? "setup" : tab;
  const host = connection?.url ? new URL(connection.url).host : "fyso.biz";

  return <main className="page page-wide biz-page">
    <div className="page-head">
      <div className="grow"><h1>{t("biz.title")}</h1><p>{t("biz.subtitle")}</p>{managed?.identity && <p className="mute">{t("biz.signedInAs", {who:managed.identity})}</p>}</div>
      {connection?.connected && <div className="biz-account">
        <span className="pill pill-ok" role="status"><span className="dot" aria-hidden="true" />{context?.organization ? t("biz.connectedTo", {org:context.organization}) : t("biz.connected")}</span>
        {connection.url && <External href={connection.url}>{t("biz.open")}</External>}
        {connection.method === "oauth" && canDisconnect && <button type="button" className="btn btn-sm btn-ghost" aria-busy={leaving} disabled={leaving} onClick={()=>void disconnect()}>{t(leaving ? "biz.disconnecting" : "biz.disconnect")}</button>}
      </div>}
    </div>

    {disconnectError && <Notice tone="down">{t(`biz.${disconnectError}`)}</Notice>}
    {s.extensions.status === "error" && <Notice tone="down">{t("biz.configError")} <button type="button" className="btn btn-sm btn-soft" onClick={s.reload}>{t("common.retry")}</button></Notice>}
    {installed && !connection && (overview?.error && !loading
      ? <Empty icon="!"><p role="alert">{t(overview.error === "workflow_not_started" ? "biz.teamErrors.workflow_not_started" : "biz.connectionError")}</p><button type="button" className="btn btn-soft" onClick={()=>void load()}>{t("common.retry")}</button></Empty>
      : <Loading text={t("biz.connecting")} />)}

    {installed && connection?.connected === false && verifyingConnection && !showSetup && <Loading text={t("biz.connecting")} />}
    {installed && connection && !connection.connected && !verifyingConnection && <section className="card biz-hero" aria-labelledby="biz-connect">
      <span className="empty-icon" aria-hidden="true">⇄</span>
      <h2 id="biz-connect" className="empty-title">{t("biz.connectTitle")}</h2>
      <p className="mute">{t("biz.connectDescription")}</p>
      <ul className="biz-benefits">
        <li>{t("biz.benefitTeams")}</li>
        <li>{t("biz.benefitContext")}</li>
        <li>{t("biz.benefitSafe")}</li>
      </ul>
      {connection.error && <Notice tone="down">{t("biz.connectionError")}</Notice>}
      {grants.loading ? null : grants.failed ? <Notice tone="down" role="alert">{t("biz.connectionError")}</Notice>
        : !canConnect ? <Notice tone="warn" role="status">{t("biz.connectAdminOnly")}</Notice>
        : connection.login ? <a className="btn btn-lg btn-pri" href={connection.login} target="_top">{t("biz.connect")}</a> : <Notice tone="warn" role="alert">{t("biz.restart")}</Notice>}
      <p className="hint">{t("biz.connectScope", {host})}</p>
      <details className="biz-details"><summary>{t("biz.credentialsTitle")}</summary><p className="hint">{t("biz.credentialsDescription")}</p></details>
    </section>}

    {installed && (connection?.connected || showSetup) && <>
      <div className="seg biz-tabs" role="tablist" aria-label={t("biz.title")}>
        {connection?.connected && <>
          <button type="button" role="tab" aria-selected={activeTab === "teams"} onClick={()=>choose("teams")}>{t("biz.tabTeams")}</button>
          <button type="button" role="tab" aria-selected={activeTab === "department"} onClick={()=>choose("department")}>{t("biz.tabDepartment")}</button>
          <button type="button" role="tab" aria-selected={activeTab === "work"} onClick={()=>choose("work")}>{t("biz.tabWork")}</button>
          <button type="button" role="tab" aria-selected={activeTab === "context"} onClick={()=>choose("context")}>{t("biz.tabContext")}</button>
          {showAccess && <button type="button" role="tab" aria-selected={activeTab === "access"} onClick={()=>choose("access")}>{t("biz.tabAccess")}</button>}
        </>}
        {showSetup && <button type="button" role="tab" aria-selected={activeTab === "setup"} onClick={()=>choose("setup")}>{t("biz.tabSetup")}</button>}
      </div>
      <div className="biz-panel" role="tabpanel">
        {activeTab === "setup" && showSetup ? <Setup access={managed?.connected ? access : null} /> : connection?.connected && <>
          {activeTab === "access" && showAccess && access ? <Access access={access} /> : activeTab === "teams"
            ? <Teams admin={access?.admin} bizUrl={connection.url} teams={overview?.teams} error={overview?.error} loading={loading} reload={load} />
            : activeTab === "department" ? <Business onContext={setContext} bizUrl={connection.url} onOpenWork={()=>choose("work")} onAdvance={advance} /> : activeTab === "context" ? <Context bizUrl={connection.url} ownProposals={showSetup && managed?.connected === true} /> : <Work key={anchor?.nonce ?? 0} anchor={anchor} />}
          {activeTab === "teams" && connection.method === "oauth" && <Mail />}
        </>}
      </div>
      {connection?.method === "token" && <aside className="card biz-partner" aria-label={t("biz.partnerTitle")}>
        <span className="avatar" aria-hidden="true">B</span>
        <div className="grow"><strong>{t("biz.partnerTitle")}</strong><p className="hint">{t(bizBot ? "biz.partnerReady" : "biz.partnerPending")}</p></div>
        {bizBot && <External href={s.project.data?.urls.omb ?? "#/bots"}>{t("biz.partnerOpen")}</External>}
      </aside>}
      {connection?.connected && <p className="note">{t("biz.scope")}</p>}
    </>}
  </main>;
}
