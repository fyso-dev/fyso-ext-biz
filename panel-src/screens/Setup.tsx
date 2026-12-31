import { refreshBadges } from "@fyso/panel";
import { RelTime, useEffect, useState, useTranslation } from "@fyso/panel";
import type { BizAccess } from "../api/biz";
import { ConnectBiz } from "./Access";
import { ChangeBadge, ChangeList, Loading, Notice, Section, StatRow, type ChangeKind } from "../components/ui";

type Removals = {extensions:{id:string}[]; mcp_servers:{id:string}[]; bots:{name:string}[]; teams:{department:string}[]};
type Preview = {setup:{version:string}|null; upToDate:boolean; removals:Removals; replaced:{path:string}[]; removalCount:number; digest:string; error?:string};
type Added = {added:string[]; removed:string[]};
type Changes = Added & {modified:string[]};
type PublishPreview = {version:string|null; base?:string|null; changed:boolean; uncommitted_changes?:boolean; blocked?:boolean; error?:string; files?:Changes; files_count?:number; bots?:Changes & {moved?:{name:string; team:string}[]}; extensions?:Added;
  mcp_servers?:Added; secrets?:string[]; recipients?:{count:number; changed:boolean}; framework?:string|null; checks:Record<string,string>; digest:string};
type SetupStatus = {connected:boolean; account?:{name?:string; organization?:string}; selfPublished?:string|null; frozen:boolean; unfreezePending?:boolean; secretsPending?:string[]; noAccess?:boolean; remoteFrozen?:boolean; paused:{reason:string; repo?:string}|null; connection?:{subject:string; email:string|null; name:string|null; at:string|null}|null; publishPaused?:{files?:string[]}|null; version:string|null; appliedAt:string|null; notices:{at:string; kind:string; text:string; count?:number}[]; bizVersion?:string|null; shownVersion?:string|null; admin:boolean; offered:{version:string}|null; teamSyncPending?:TeamSyncPending|null};

/** The team sync an extension update left waiting for a grant's reauthorization (managed-teams-pending.cjs). `login` is the agent connection's address. */
type TeamSyncPending = {reason:string; grant:"agent"|"profile"; since:string; action:string; login?:string};

const KINDS:ChangeKind[] = ["added", "modified", "removed"];
const NOTICE_TONE:Record<string, string> = {connected:"ok", reconnected:"ok", applied:"ok", published:"ok", unfrozen:"ok", publish_failed:"down", failed:"down", frozen:"down",
  paused:"warn", unfreeze_pending:"warn", merge_conflict:"warn", setup_not_installed:"warn"};
const CHECK_TONE = (value:string) => /^(ok|passed|pass|success)$/i.test(value) ? "pill-ok" : /^(failed|error)$/i.test(value) ? "pill-down" : "pill-unk";
const CHECK_GLYPH = (value:string) => /^(ok|passed|pass|success)$/i.test(value) ? "✓" : /^(failed|error)$/i.test(value) ? "×" : "·";

const NOTICES_SHOWN = 5;
const SETUP_STATUS = "/api/ext/biz/profile/setup/status";
const TEAM_SYNC_POLL_MS = 2_000;
// Pause reasons currently written by managed-setup.cjs. Sign-in clears these five for a connected, unfrozen project
// when the person who signs in may connect the agent. `setup_not_in_biz` is not one: it is fixed in the project's
// distribution.yaml, not by signing in.
const SIGN_IN_PAUSES = new Set(["reauthorize_required", "not_connected", "biz_unreachable", "unexpected_empty_response", "frozen_unconfirmed"]);

const post = async (op:string, body?:object) => {
  const response = await fetch(`/api/ext/biz/profile/setup/${op}`, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body ?? {})});
  return response.json().catch(()=>({error:"setup_failed"}));
};

/** Restart the Biz sign-in and consent flow used by the Connect screen. */
function Reauthorize({expired}:{expired:boolean}) {
  const {t} = useTranslation();
  return <Notice tone="warn" role="alert">
    <span>{t(expired ? "setup.reauthorize" : "setup.reauthorizePaused")}</span>
    <form method="post" action="/api/ext/biz/profile/login" target="_top" className="connector-actions">
      <button type="submit" className="btn btn-sm btn-pri">{t("setup.reauthorizeButton")}</button>
    </form>
  </Notice>;
}

/**
 * The extension is installed but its team sync waits for the person to authorize again: the profile grant goes
 * through the same form as the other reauthorizations, the agent grant through its connection address. The sync
 * resumes by itself when the consent completes.
 */
function TeamSyncPendingNotice({pending}:{pending:TeamSyncPending}) {
  const {t} = useTranslation();
  const agent = pending.grant === "agent";
  return <Notice tone="warn" role="alert">
    <span>{t("setup.teamSyncPending", {grant:t(agent ? "setup.teamSyncGrant.agent" : "setup.teamSyncGrant.profile")})}</span>
    <span className="connector-actions">
      {agent
        ? (pending.login ? <a className="btn btn-sm btn-pri" href={pending.login} target="_top">{t("setup.teamSyncReauthorizeAgent")}</a> : <span>{t("biz.restart")}</span>)
        : <form method="post" action="/api/ext/biz/profile/login" target="_top">
          <button type="submit" className="btn btn-sm btn-pri">{t("setup.reauthorizeButton")}</button>
        </form>}
    </span>
    {agent && <span className="hint">{t("setup.teamSyncAdminOnly")}</span>}
  </Notice>;
}

/** One recent notice: a count when it repeated, and long text clamped to two lines until expanded. */
function NoticeRow({n, text}:{n:SetupStatus["notices"][number]; text:string}) {
  const {t} = useTranslation();
  const [open, setOpen] = useState(false);
  const long = text.length > 140 || text.includes("\n");
  return <li className={`row biz-event-${NOTICE_TONE[n.kind] ?? "unk"}`}>
    <span className="biz-event-dot" aria-hidden="true" />
    <span className="biz-event-text">
      <span className={long && !open ? "biz-event-clamp" : undefined} style={{whiteSpace:"pre-line"}}>{text}</span>
      {long && <button type="button" className="btn btn-sm btn-ghost biz-event-more" aria-expanded={open} onClick={()=>setOpen(!open)}>{t(open ? "setup.showLess" : "setup.showMore")}</button>}
    </span>
    {(n.count ?? 1) > 1 && <span className="pill pill-surface biz-event-count" title={t("setup.repeated", {count:n.count})}>×{n.count}</span>}
    <span className="biz-event-time"><RelTime at={n.at} /></span>
  </li>;
}

/**
 * The organization's setup published in Biz: connect (with a warning that lists everything that will
 * be replaced or removed), the current state, and publishing for administrators. Display and requests
 * only; Biz and the framework decide.
 */
export function Setup({access}:{access:BizAccess|null|undefined}) {
  const {t} = useTranslation();
  const [status, setStatus] = useState<SetupStatus>();
  const [preview, setPreview] = useState<Preview>();
  const [pub, setPub] = useState<PublishPreview>();
  const [operation, setOperation] = useState<string>();
  const busy = operation !== undefined;
  const actionLabel = (op:string, label:string) => t(operation === op ? `setup.progress.${op}` : label);
  const [message, setMessage] = useState<{ok:boolean; text:string}>();
  const [stale, setStale] = useState(false);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [choice, setChoice] = useState<Record<string, "ours"|"theirs">>({});
  const [notInstalled, setNotInstalled] = useState(false);
  const [noSession, setNoSession] = useState(false);
  const [reauth, setReauth] = useState(false);
  const [allNotices, setAllNotices] = useState(false);
  const load = async () => {
    const response = await fetch(SETUP_STATUS, {cache:"no-store"}).catch(()=>null);
    // 403: no profile session (never connected, or it expired): offer the Connect action.
    setNoSession(response?.status === 403);
    setStatus(response?.ok ? await response.json().catch(()=>undefined) : undefined);
  };
  useEffect(()=>{ void load(); }, []);
  const needsConnect = noSession || access === null;
  const needsProfileReauthorization = Boolean(status && !status.frozen && access?.reauthorizeRequired);
  const canPollTeamSync = Boolean(access) && !needsConnect && !needsProfileReauthorization && !busy;
  const pendingTeamSync = status?.teamSyncPending;
  useEffect(() => {
    if (!pendingTeamSync || !canPollTeamSync) return;
    const request = new AbortController();
    let timer: number;
    // Consent returns before the separate delivery process clears the marker.
    const poll = async () => {
      const response = await fetch(SETUP_STATUS, {cache:"no-store", signal:request.signal}).catch(()=>null);
      const latest: SetupStatus | null = response?.ok ? await response.json().catch(()=>null) : null;
      if (request.signal.aborted) return;
      if (response?.status === 403) {
        setNoSession(true);
        setStatus(undefined);
        return;
      }
      if (latest && Object.hasOwn(latest, "teamSyncPending")) {
        setStatus(current => current?.teamSyncPending === pendingTeamSync ? {...current, teamSyncPending:latest.teamSyncPending} : current);
        if (!latest.teamSyncPending) return;
      }
      timer = window.setTimeout(poll, TEAM_SYNC_POLL_MS);
    };
    timer = window.setTimeout(poll, TEAM_SYNC_POLL_MS);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [pendingTeamSync, canPollTeamSync]);
  const errorText = (code:string, fallback:string) => t(`setup.errors.${code}`, {defaultValue:fallback});
  const diagnostic = (text:string) => errorText(text, "") || text.replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, code=>errorText(code, code));
  const withDetail = (headline:string, detail?:string) => detail ? `${headline} (${diagnostic(detail)})` : headline;
  const fail = (code:string, detail?:string) => {
    if (code === "reauthorize_required") setReauth(true);
    setMessage({ok:false, text:withDetail(errorText(code, t("setup.errors.setup_failed")), detail)});
  };
  const run = async (op:string, body?:object, done?:(r:any)=>void) => {
    if (busy) return;
    const genericError = ["publish-preview", "publish", "merge"].includes(op) ? "publish_failed" : "setup_failed";
    const report = (code:string, detail?:string) => fail(code === "setup_failed" ? genericError : code, detail);
    setOperation(op); setMessage(undefined); setReauth(false);
    try {
      const result = await post(op, body);
      setStale(false); setConflicts([]); setNotInstalled(false);
      if (result.error) { report(result.error, result.detail); setStale(result.error === "stale_base"); setNotInstalled(result.error === "setup_not_installed"); setConflicts(Array.isArray(result.files) ? result.files : []);
        if (result.error === "stale_base" || result.error === "setup_not_installed") setPub(undefined);
        // The project moved after the preview: show the new one, never publish what was not shown.
        if (result.error === "preview_stale") { const again = await post("publish-preview"); if (again.error) { setPub(undefined); report(again.error, again.detail); } else { setPub(again); fail("preview_stale"); } }
      } else done?.(result);
      await load();
    } catch {
      fail(genericError);
    } finally {
      setOperation(undefined);
    }
  };
  const list = (r:Removals) => [...r.extensions.map(e=>t("setup.removeExtension", {name:e.id})), ...r.mcp_servers.map(e=>t("setup.removeMcp", {name:e.id})),
    ...r.bots.map(e=>t("setup.removeBot", {name:e.name})), ...r.teams.map(e=>t("setup.removeTeam", {name:e.department}))];

  const count = (c:Partial<Changes>|undefined, kind:ChangeKind) => c?.[kind]?.length ?? 0;
  const total = (c:Partial<Changes>|undefined) => KINDS.reduce((sum, kind)=>sum + count(c, kind), 0);
  const badges = (c:Partial<Changes>) => KINDS.map(kind=>count(c, kind) > 0 ? <ChangeBadge key={kind} kind={kind} count={count(c, kind)} /> : null);
  const changeRow = (key:string, label:string, c:Partial<Changes>|undefined, always = false) => c && (always || total(c) > 0)
    ? <StatRow key={key} label={label} badges={badges(c)}>{total(c) > 0 ? KINDS.map(kind=><ChangeList key={kind} kind={kind} items={c[kind] ?? []} />) : undefined}</StatRow> : null;
  const pathList = (items:string[]) => <ul className="biz-files">{items.map(x=><li key={x}><code>{x}</code></li>)}</ul>;

  if (needsConnect) return <ConnectBiz />;
  if (access === undefined) return <Loading text={t("setup.loading")} />;
  if (!status) return <Loading text={t("setup.loading")} />;
  if (needsProfileReauthorization) return <ConnectBiz reauthorize />;
  // What a notice says: the server writes English with codes; the person reads a sentence in their language.
  const reason = (code:string) => t(`setup.codes.${code}`, {defaultValue:t("setup.codes.other")});
  const humanize = (n:SetupStatus["notices"][number]) => {
    const paused = n.kind === "paused" ? /^Sync paused: (\w+)\./.exec(n.text) : null;
    if (paused) return t("setup.noticePaused", {reason:reason(paused[1]!)});
    if (n.kind === "failed") {
      const detail = (/^Sync failed \(([\s\S]*)\); the next run tries again$/.exec(n.text)?.[1] ?? n.text).trim();
      const conflict = /^name_taken: (.+)$/.exec(detail);
      if (conflict) return t("setup.noticeFailed", {reason:`${errorText("name_taken", "")} (${conflict[1]})`});
      const headline = errorText(detail, "");
      return t("setup.noticeFailed", {reason:headline || withDetail(t("setup.syncFailed"), detail)});
    }
    if (n.kind === "publish_failed") {
      return withDetail(t("setup.errors.publish_failed"), n.text.replace(/^Could not publish:\s*/, ""));
    }
    if (n.kind === "reconnected") return t("setup.noticeReconnected");
    if (n.kind === "unfreeze_pending") return t("setup.unfreezePending");
    return diagnostic(n.text);
  };
  const version = status.shownVersion ?? status.version;
  const available = status.offered?.version ?? status.bizVersion;
  const canReceive = status.connected && !status.frozen && !status.noAccess && !status.remoteFrozen;
  const needsReauth = reauth || status.paused?.reason === "reauthorize_required";
  const canReauthorize = !status.frozen && (reauth || (status.paused && SIGN_IN_PAUSES.has(status.paused.reason)));
  const {error: checkError, ...checks} = pub?.checks ?? {};
  const checkLabel = (name:string) => t(`setup.pub.checkNames.${name}`, {defaultValue:t("setup.pub.otherCheck")});
  const notices = [...status.notices].reverse();

  const actions = status.connected && !status.frozen && !pub && !preview ? <>
    {canReceive && status.admin && <button type="button" className="btn btn-sm btn-pri" aria-busy={operation === "publish-preview"} disabled={busy}
      onClick={()=>void run("publish-preview", {saveSnapshot:true}, setPub)}>{actionLabel("publish-preview", "setup.publish")}</button>}
    {canReceive && <button type="button" className="btn btn-sm btn-pri" aria-busy={operation === "preview"} disabled={busy}
      onClick={()=>void run("preview", undefined, setPreview)}>{actionLabel("preview", "setup.receive")}</button>}
    {!canReauthorize && <form method="post" action="/api/ext/biz/profile/login?consent=1" target="_top">
      <button type="submit" className="btn btn-sm btn-soft" disabled={busy}>{t("setup.reconnect")}</button>
    </form>}
  </> : undefined;
  const movedBots = pub?.bots?.moved ?? [];
  const movedNames = new Set(movedBots.map(bot=>bot.name));
  const botChanges = pub?.bots && {...pub.bots, removed:pub.bots.removed.filter(name=>!movedNames.has(name))};
  const sums = KINDS.map(kind=>pub ? [pub.files, botChanges, pub.extensions, pub.mcp_servers].reduce((sum, c)=>sum + count(c, kind), 0) : 0);

  return <Section id="biz-setup" title={t("setup.title")} intro={t("setup.intro")} actions={actions}>
    <div>
      <p className="hint">{t("setup.bizAccount")}</p>
      <p><strong>{status.account?.name || t("setup.accountNameUnavailable")}</strong>
        {status.account?.organization && <> · {status.account.organization}</>}
      </p>
      {status.admin && <p className="hint">{t("setup.accountAdmin")}</p>}
      {status.connection && <p className="hint">{t("setup.connectionOwner", {who:[status.connection.name, status.connection.email].filter(Boolean).join(" · ") || status.connection.subject})}
        {status.connection.at && <> · {t("setup.connectionSince")} <RelTime at={status.connection.at} /></>}</p>}
      {!status.admin && access.departments.length > 0 && <p className="hint">
        {access.departments.map(department => department.role?.name
          ? `${department.name} (${department.role.name})` : department.name).join(", ")}
      </p>}
    </div>
    {status.noAccess && <Notice tone="warn">{t("setup.noAccess")}</Notice>}
    {/* While Biz's answer that access is back is being confirmed, the recovery steps would contradict the hint below. */}
    {status.frozen && <Notice tone="down">
      <span>{t("setup.frozen")} {!status.unfreezePending && t("setup.frozenRecover")}</span>
      {!status.unfreezePending && <form method="post" action="/api/ext/biz/profile/login?consent=1" target="_top" className="connector-actions">
        <button type="submit" className="btn btn-sm btn-pri">{t("setup.reconnect")}</button>
      </form>}
    </Notice>}
    {status.frozen && status.unfreezePending && <Notice tone="info">{t("setup.unfreezePending")}</Notice>}
    {(status.secretsPending?.length ?? 0) > 0 && <Notice tone="warn">{t("setup.secretsPending", {names:status.secretsPending!.join(", ")})}</Notice>}
    {status.teamSyncPending && <TeamSyncPendingNotice pending={status.teamSyncPending} />}
    {canReauthorize && <Reauthorize expired={needsReauth} />}
    {status.paused && !(canReauthorize && needsReauth) && <Notice tone="warn">{status.paused.reason === "setup_not_in_biz"
      ? t("setup.notInBiz", {repo:status.paused.repo || t("setup.notInBizRepo")})
      : t("setup.paused", {reason:reason(status.paused.reason)})}</Notice>}
    {status.publishPaused && <Notice tone="warn">{t("setup.publishPaused", {files:(status.publishPaused.files ?? []).join(", ")})}</Notice>}
    {message && (!reauth || status.frozen) && <Notice tone={message.ok ? "ok" : "down"}>{message.text}</Notice>}
    {status.connected
      ? <Notice tone="ok">{status.selfPublished && status.selfPublished === version ? t("setup.connectedPublisher", {version}) : t("setup.connected", {version:version ?? "-"})}</Notice>
      : !status.noAccess && !preview && <>
        <Notice tone="info">{status.offered ? t("setup.offered", {version:status.offered.version}) : t("setup.noneOffered")}</Notice>
        <div className="connector-actions"><button type="button" className="btn btn-pri" aria-busy={operation === "preview"} disabled={busy} onClick={()=>void run("preview", undefined, setPreview)}>{actionLabel("preview", "setup.connect")}</button></div>
      </>}
    {canReceive && available && available !== version &&
      <Notice tone="info">{t("setup.receiveAvailable", {version:available})}</Notice>}
    {preview && <div className="biz-preview-panel" role="group" aria-labelledby="biz-setup-preview">
      <h3 id="biz-setup-preview">{t(status.connected ? "setup.receivePreview" : "setup.previewTitle")}</h3>
      {preview.removalCount === 0 && preview.replaced.length === 0 ? <Notice tone="ok">{t("setup.nothingLost")}</Notice> : <Notice tone="warn" role="alert">{t("setup.warning")}</Notice>}
      {(preview.replaced.length > 0 || preview.removalCount > 0) && <ul className="biz-stats">
        {preview.replaced.length > 0 && <StatRow label={t("setup.replaced", {count:preview.replaced.length})}>{pathList(preview.replaced.map(f=>f.path))}</StatRow>}
        {preview.removalCount > 0 && <StatRow label={t("setup.removed", {count:preview.removalCount})}>{pathList(list(preview.removals))}</StatRow>}
      </ul>}
      {!status.connected && <p className="hint">{t("setup.snapshotNote")}</p>}
      <div className="connector-actions">
        <button type="button" className="btn btn-pri" aria-busy={operation === "confirm"} disabled={busy} onClick={()=>void run("confirm", {digest:preview.digest}, ()=>{ setPreview(undefined); setMessage({ok:true, text:t("setup.applied")}); })}>{actionLabel("confirm", status.connected ? "setup.receiveConfirm" : "setup.confirm")}</button>
        <button type="button" className="btn btn-soft" disabled={busy} onClick={()=>status.connected ? setPreview(undefined) : void run("cancel", undefined, ()=>setPreview(undefined))}>{t("setup.cancel")}</button>
      </div>
    </div>}
    {pub && <div className="biz-preview-panel" role="group" aria-labelledby="biz-setup-publish">
      <h3 id="biz-setup-publish">{t("setup.pub.title")}</h3>
      {pub.uncommitted_changes && <Notice tone="warn">{t("setup.pub.uncommittedChanges")}</Notice>}
      {pub.blocked
        ? <Notice tone="warn" role="alert">{t("setup.pub.blocked", {error:diagnostic(pub.error || checkError || "") || Object.entries(checks).filter(([, v])=>v === "failed").map(([k])=>checkLabel(k)).join(", ")})}</Notice>
        : !pub.changed
          ? (!pub.uncommitted_changes && <Notice tone="info">{t("setup.pub.noChanges")}</Notice>)
          : <>
            <p className="biz-versions">{pub.base ? t("setup.pub.versions", {base:pub.base, version:pub.version}) : t("setup.pub.versionsFirst", {version:pub.version})}</p>
            <div className="plan-sum">{KINDS.map((kind, i)=>sums[i]! > 0 ? <ChangeBadge key={kind} kind={kind} count={sums[i]!} /> : null)}</div>
            <ul className="biz-stats">
              {changeRow("files", t("setup.pub.files", {count:pub.files_count ?? 0}), pub.files, true)}
              {changeRow("bots", t("setup.pub.bots"), botChanges)}
              {movedBots.length > 0 && <StatRow label={t("setup.pub.movedBots", {count:movedBots.length})}>
                {pathList(movedBots.map(bot=>t("setup.pub.movedBot", bot)))}
              </StatRow>}
              {changeRow("extensions", t("setup.pub.extensions"), pub.extensions)}
              {changeRow("mcp", t("setup.pub.mcp"), pub.mcp_servers)}
              {pub.secrets && pub.secrets.length > 0 && <StatRow label={t("setup.pub.secrets")} badges={<span className="biz-stat-value">{pub.secrets.length}</span>}>{pathList(pub.secrets)}</StatRow>}
              {pub.recipients && <StatRow label={t(pub.recipients.changed ? "setup.pub.recipientsChanged" : "setup.pub.recipients", {count:pub.recipients.count})} badges={pub.recipients.changed ? <span className="pill pill-warn">{pub.recipients.count}</span> : undefined} />}
            </ul>
          </>}
      {(Object.keys(checks).length > 0 || pub.framework) && <div className="biz-checks" role="group" aria-label={t("setup.pub.checks")}>
        <span className="label">{t("setup.pub.checks")}</span>
        {Object.entries(checks).map(([k, v])=><span key={k} className={`pill ${CHECK_TONE(v)}`}><span className="glyph" aria-hidden="true">{CHECK_GLYPH(v)}</span>{checkLabel(k)}: {t(`setup.pub.checkStatus.${CHECK_TONE(v)}`)}</span>)}
        {pub.framework && <span className="pill pill-outline">{t("setup.pub.framework", {version:pub.framework})}</span>}
      </div>}
      <div className="connector-actions">
        {pub.changed && !pub.blocked && <button type="button" className="btn btn-pri" aria-busy={operation === "publish"} disabled={busy} onClick={()=>void run("publish", {version:pub.version, digest:pub.digest}, r=>{ setPub(undefined); refreshBadges(); setMessage({ok:true, text:r.version ? t("setup.publishedVersion", {version:r.version}) : t("setup.published")}); })}>{actionLabel("publish", "setup.pub.confirm")}</button>}
        <button type="button" className="btn btn-soft" disabled={busy} onClick={()=>setPub(undefined)}>{pub.changed && !pub.blocked ? t("setup.pub.cancel") : t("setup.pub.close")}</button>
      </div>
    </div>}
    {stale && <div className="connector-actions"><button type="button" className="btn btn-sm btn-pri" aria-busy={operation === "merge"} disabled={busy} onClick={()=>void run("merge", {}, ()=>setMessage({ok:true, text:t("setup.published")}))}>{actionLabel("merge", "setup.mergeAndPublish")}</button></div>}
    {notInstalled && <div className="connector-actions"><button type="button" className="btn btn-sm btn-pri" aria-busy={operation === "preview"} disabled={busy} onClick={()=>void run("preview", undefined, setPreview)}>{actionLabel("preview", "setup.installFirst")}</button></div>}
    {conflicts.length > 0 && <fieldset className="biz-conflicts"><legend>{t("setup.conflicts")}</legend>
      {conflicts.map(f=><div className="biz-conflict" key={f}><code>{f}</code>
        <label><input type="radio" name={f} checked={choice[f] === "ours"} onChange={()=>setChoice({...choice, [f]:"ours"})} /> {t("setup.keepMine")}</label>
        <label><input type="radio" name={f} checked={choice[f] === "theirs"} onChange={()=>setChoice({...choice, [f]:"theirs"})} /> {t("setup.takePublished")}</label></div>)}
      <div className="connector-actions"><button type="button" className="btn btn-sm btn-pri" aria-busy={operation === "merge"} disabled={busy || conflicts.some(f=>!choice[f])}
        onClick={()=>void run("merge", {ours:conflicts.filter(f=>choice[f] === "ours"), theirs:conflicts.filter(f=>choice[f] === "theirs")}, ()=>setMessage({ok:true, text:t("setup.published")}))}>{actionLabel("merge", "setup.resolveMerge")}</button></div></fieldset>}
    {notices.length > 0 && <div className="biz-subsection">
      <h3>{t("setup.notices")}</h3>
      <ul className="card list biz-events">{(allNotices ? notices : notices.slice(0, NOTICES_SHOWN)).map(n=><NoticeRow key={n.at+n.kind} n={n} text={humanize(n)} />)}</ul>
      {notices.length > NOTICES_SHOWN && <div className="connector-actions"><button type="button" className="btn btn-sm btn-ghost" aria-expanded={allNotices} onClick={()=>setAllNotices(!allNotices)}>{allNotices ? t("setup.showFewer") : t("setup.showAll", {count:notices.length})}</button></div>}
    </div>}
  </Section>;
}
