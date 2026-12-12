import { useEffect, useState, useTranslation } from "@fyso/panel";
import type { BizAccess } from "../api/biz";
import { Notice, Section } from "../components/ui";

const SETTINGS = ["extensions", "mcp_servers", "bots", "read", "write", "shell", "publish", "ai"] as const;
const ROLES = ["lider", "miembro", "lectura"];

/**
 * What this person may do here, as Fyso Biz decides it (managed access): their departments with
 * the role in each, and their framework freedom. Display only; the gates are in project-policy.cjs.
 * Returns `undefined` while loading and `null` when the project has no managed access (204).
 */
export function useBizAccess():BizAccess|null|undefined {
  const [access, setAccess] = useState<BizAccess|null>();
  useEffect(()=>{
    const controller = new AbortController();
    fetch("/api/panel-access", {cache:"no-store", signal:controller.signal}).then(async response => {
      if (!response.ok || response.status === 204) return setAccess(null);
      const data = await response.json().catch(()=>null);
      setAccess({admin:data?.admin === true, departments:Array.isArray(data?.departments) ? data.departments : [], policy:data?.policy ?? null, reauthorizeRequired:data?.reauthorizeRequired === true});
    }).catch(()=>{ if (!controller.signal.aborted) setAccess(null); });
    return ()=>controller.abort();
  }, []);
  return access;
}

/**
 * Whether Biz-managed access is configured here and whether this person has a profile session.
 * `GET /api/ext/biz/profile/status` answers 404 when `biz_access_organization` is not set, so a 200 is
 * what says "managed"; `connected` is the profile (framework_access) session, and `identity` who it is
 * (name and email when Biz sent them, the Biz subject otherwise). `undefined` while loading.
 */
export function useManagedAccess():{managed:boolean; connected:boolean; identity?:string}|undefined {
  const [state, setState] = useState<{managed:boolean; connected:boolean; identity?:string}>();
  useEffect(()=>{
    const controller = new AbortController();
    fetch("/api/ext/biz/profile/status", {cache:"no-store", signal:controller.signal}).then(async response => {
      if (!response.ok) return setState({managed:false, connected:false});
      const data = await response.json().catch(()=>null);
      const text = (value:unknown) => typeof value === "string" && value ? value : undefined;
      const who = [text(data?.name), text(data?.email)].filter(Boolean).join(" · ") || text(data?.subject);
      setState({managed:true, connected:data?.connected === true, identity:data?.connected === true ? who : undefined});
    }).catch(()=>{ if (!controller.signal.aborted) setState({managed:false, connected:false}); });
    return ()=>controller.abort();
  }, []);
  return state;
}

/** Starts the profile login (the same POST the hidden sign-in page makes): Biz sign-in, consent, back here. */
export function ConnectBiz({reauthorize}:{reauthorize?:boolean}) {
  const {t} = useTranslation();
  return <section className="card biz-hero" aria-labelledby="biz-managed-connect">
    <span className="empty-icon" aria-hidden="true">⇄</span>
    <h2 id="biz-managed-connect" className="empty-title">{t("access.connectTitle")}</h2>
    {reauthorize && <Notice tone="warn" role="alert">{t("access.reauthorize")}</Notice>}
    <p className="mute">{t("access.connectDescription")}</p>
    <ol className="biz-benefits">
      <li>{t("access.connectStepSignIn")}</li>
      <li>{t("access.connectStepConsent")}</li>
      <li>{t("access.connectStepPreview")}</li>
    </ol>
    <form method="post" action="/api/ext/biz/profile/login" target="_top">
      <button type="submit" className="btn btn-lg btn-pri">{t(reauthorize ? "access.reconnect" : "access.connectButton")}</button>
    </form>
  </section>;
}

export function Access({access}:{access:BizAccess}) {
  const {t} = useTranslation();
  const {departments, policy, admin} = access;
  // An old grant: Biz cannot tell who this is. Not "no departments": ask to reconnect.
  if (access.reauthorizeRequired) return <ConnectBiz reauthorize />;
  return <>
    <Section id="biz-access-departments" title={t("access.departmentsTitle")} intro={t("access.departmentsIntro")}>
      {admin && <Notice tone="info">{t("access.admin")}</Notice>}
      {departments.length === 0
        ? <p className="mute">{t(admin ? "access.noneAdmin" : "access.none")}</p>
        : <ul className="biz-access-list">{departments.map(d => {
          const role = d.role?.id && ROLES.includes(d.role.id) ? d.role.id : null;
          return <li key={d.id} className="biz-access-row">
            <span className="avatar" aria-hidden="true">{d.name.slice(0, 2).toUpperCase()}</span>
            <div className="grow">
              <div className="biz-access-head"><strong>{d.name}</strong>
                {d.role && <span className="pill pill-surface">{role ? t(`access.role.${role}`) : (d.role.name ?? t("access.role.custom"))}</span>}</div>
              {role ? <p className="hint">{t(`access.roleHint.${role}`)}</p> : d.role && <p className="hint">{t("access.roleHint.custom")}</p>}
              {d.teams.length > 0 && <div className="biz-chips">{d.teams.map(team => <span key={team.id} className="pill pill-surface">{team.name}</span>)}</div>}
            </div>
          </li>;
        })}</ul>}
    </Section>
    {policy && <Section id="biz-access-policy" title={t("access.policyTitle")} intro={t(`access.presetHint.${policy.preset}`)} actions={<span className="pill pill-ok">{t(`access.preset.${policy.preset}`)}</span>}>
      <ul className="biz-access-policy">{SETTINGS.map(key => <li key={key}>{t(`access.policy.${key}.${Math.min(Math.max(policy[key], 0), 2)}`)}</li>)}</ul>
      <p className="hint">{t("access.policyNote")}</p>
    </Section>}
  </>;
}
