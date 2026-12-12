// Pure logic of the Fyso Biz Herdr view (no Herdr imports, so it runs under node --test).
// The mod runtime has no Intl and no Array.prototype.at: nothing here uses them.

/** `{{name}}` interpolation, as the panel's i18next strings use it. */
export function format(text, values = {}) {
  return String(text ?? "").replace(/\{\{(\w+)\}\}/g, (_m, key) => (values[key] === undefined ? "" : String(values[key])));
}

/** A string with the `_one` / `_other` plural suffix chosen by `values.count`. */
export function translate(strings, key, values) {
  if (values && typeof values.count === "number") {
    const plural = values.count === 1 ? `${key}_one` : `${key}_other`;
    return format(strings[plural] ?? strings[key] ?? "", values);
  }
  return format(strings[key] ?? "", values);
}

export function language(locale) {
  return /^en(?:\b|[_-])/i.test(String(locale ?? "")) ? "en" : "es";
}

/** Locale number formatting without Intl: es groups with ".", decimals with ","; en the reverse. */
export function formatNumber(value, lang = "es") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const number = Number(value);
  const [group, decimal] = lang === "en" ? [",", "."] : [".", ","];
  const fixed = Math.abs(number) >= 100 ? Math.round(number) : Math.round(number * 10) / 10;
  const [whole, fraction] = String(Math.abs(fixed)).split(".");
  // Spanish does not group four-digit numbers (RAE); en does.
  const grouped = lang !== "en" && whole.length <= 4 ? whole : whole.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return `${fixed < 0 ? "-" : ""}${grouped}${fraction ? decimal + fraction : ""}`;
}

/** Capabilities exactly as the panel reads them: unmanaged allows all, a session needs the name, anything else denies. */
export function allowed(access, capability) {
  if (!access) return false;
  if (access.state === "unmanaged") return true;
  return access.state === "signed-in" && Array.isArray(access.capabilities) && access.capabilities.includes(capability);
}

export const TEAM_RUN = "workflow:ext-biz-team:run";
export const PLAN_RUN = "workflow:fyso-bots-plan:run";
export const APPLY_RUN = "workflow:fyso-bots-apply:run";
export const PAGE = "page:extension:biz";

/** Whether the view may show anything at all: the page capability, or an unmanaged project. */
export function viewAllowed(access) {
  return allowed(access, PAGE);
}

/** State of a Biz team against the project's copy. */
export function teamState(team) {
  if (team.localVersion === null || team.localVersion === undefined) return "new";
  return (team.version ?? 0) > team.localVersion ? "update" : "current";
}

/** Which of the five tabs exist (the web page's rules: Setup whenever managed, Access needs a profile session). */
export function tabs({ connected, managed, profileConnected, access }) {
  const list = [];
  if (connected) list.push("teams", "business", "work");
  if (managed && profileConnected && access && access.state === "signed-in") list.push("access");
  if (managed) list.push("setup");
  return list;
}

export function activeTab(wanted, list, connected) {
  if (!connected && list.includes("setup")) return "setup";
  return list.includes(wanted) ? wanted : list[0] ?? null;
}

const KPI_TONE = { saludable: "success", en_rango: "success", cumplido: "success", activo: "violet", en_riesgo: "warning",
  fuera_de_rango: "danger", dato_vencido: "warning", sin_datos: "neutral", archivado: "neutral" };
export function stateTone(status) {
  return KPI_TONE[status] ?? "neutral";
}

const SYNC_TONE = { synced: "success", pull: "warning", propose: "warning", proposed: "neutral", rejected: "danger", renamed: "warning",
  conflict: "danger", pending_apply: "warning", unpublished: "neutral", absent: "neutral" };
export function syncTone(state) {
  return SYNC_TONE[state] ?? "neutral";
}

/** The buttons a department row offers, from Departments.tsx; ids only, the view draws them. */
export function syncActions(d, { canPropose = true, publishSupported = true, mayCheck = false, mayPrepare = false }) {
  const out = [];
  const canPublish = publishSupported && !d.managed;
  if (d.state === "unpublished" && canPublish) out.push({ id: "publish", enabled: mayCheck });
  if (d.state === "propose" && canPropose) out.push({ id: "propose", enabled: mayCheck });
  if (d.state === "pull" && d.equipoId) out.push({ id: "pull", enabled: mayPrepare });
  if (d.state === "pending_apply" && d.equipoId) out.push({ id: "apply", enabled: mayPrepare });
  if (d.state === "rejected" && d.equipoId) out.push({ id: "keepBiz", enabled: mayPrepare });
  if (d.localName && d.equipoId) out.push({ id: "restoreName", enabled: mayPrepare });
  if (d.state === "renamed" && canPropose) out.push({ id: "proposeName", enabled: mayCheck });
  if (d.state === "conflict" && d.equipoId) {
    out.push({ id: "keepBiz", enabled: mayPrepare });
    if (canPropose) out.push({ id: "keepMine", enabled: mayCheck });
  }
  return out;
}

/** 0..100 progress of a key result, or null with no data. */
export function progress(value, target) {
  if (value === null || value === undefined || !target) return null;
  return Math.max(0, Math.min(100, Math.round((value / target) * 100)));
}

/** "≥ 50.000", "entre 40 y 60": a KPI's target line without the label. */
export function targetLine(kpi, lang, between) {
  const n = (v) => formatNumber(v, lang);
  if (kpi.operator === "entre" && kpi.targetMax !== null && kpi.targetMax !== undefined) return `${between} ${n(kpi.target)} – ${n(kpi.targetMax)}`;
  const sign = { gte: "≥", lte: "≤" }[kpi.operator] ?? kpi.operator;
  return `${sign} ${n(kpi.target)}`;
}

/** Relative time without Intl: [unit, count] for "ago" strings. */
export function ago(iso, now = Date.now()) {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return null;
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return ["now", 0];
  if (seconds < 3600) return ["minutes", Math.round(seconds / 60)];
  if (seconds < 86400) return ["hours", Math.round(seconds / 3600)];
  return ["days", Math.round(seconds / 86400)];
}

const POLICY_KEYS = ["extensions", "mcp_servers", "bots", "read", "write", "shell", "publish", "ai"];
const POLICY_MAX = { extensions: 2, mcp_servers: 2, bots: 1, read: 1, write: 2, shell: 2, publish: 1, ai: 2 };
/** The eight policy lines as `[key, level]`, levels clamped to what each setting defines. */
export function policyLines(policy) {
  return POLICY_KEYS.map((key) => [key, Math.max(0, Math.min(POLICY_MAX[key], Number(policy?.[key]) || 0))]);
}

const ROLES = ["lider", "miembro", "lectura"];
export function roleKey(department) {
  return department?.role?.id && ROLES.includes(department.role.id) ? department.role.id : department?.role ? "custom" : null;
}

/** What a plan preview summarises. */
export function planTotal(plan) {
  return (plan?.created ?? 0) + (plan?.changed ?? 0) + (plan?.deleted ?? 0);
}

/** Parameters of a Dagu run; every value a string, as the panel's `enqueue` sends them. */
export function workflowParams(values) {
  return JSON.stringify(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value ?? "")])));
}

/** `{status, json, text}` of the host's `api` op, reduced to what a screen needs. */
export function apiResult(answer) {
  if (!answer || typeof answer.status !== "number") return { ok: false, status: 0 };
  return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, data: answer.json, json: answer.json !== undefined };
}

/** Map a workflow's `run` answer to its output, or an error code the strings know. */
export function runResult(answer) {
  if (!answer) return { error: "workflow_not_started" };
  if (answer.status === "denied") return { error: "denied" };
  if (answer.status !== "succeeded") return { error: "workflow_not_started" };
  return { output: answer.output };
}

/** The error code of an extension answer (`{error}`) or "" when it succeeded. */
export function bizError(value) {
  return value && typeof value === "object" && typeof value.error === "string" ? value.error : "";
}

/** Which kind of problem a connection answer is, to choose the view: connect, revoked or an outage. */
export function connectionKind(overview) {
  const connection = overview?.connection;
  if (connection?.connected === false) return "connect";
  if (connection?.connected && ["access_denied", "not_connected", "missing_token"].includes(overview?.error)) return "revoked";
  if (overview?.error && !connection) return "error";
  if (connection?.connected) return "connected";
  return "loading";
}

export function initials(name) {
  return Array.from(String(name ?? "?").trim())[0]?.toUpperCase() ?? "?";
}
