// Fyso Biz in Herdr: the native view of the extension's `overview` page (slot C, docs/extensions-contract.md §9).
// Everything reaches the project through the host CLI the shell hands over in `props().host`
// (access / api / run); this file never sees a cookie, a token or the extension's socket.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { appHome, exec, readTextFile, run, notify, props, settings, theme, window, writeTextFile, checking } from "herdr";
import os from "os";
import { randomUUID } from "crypto";
import {
  ago, allowed, apiResult, APPLY_RUN, activeTab, bizError, connectionKind, format, formatNumber, initials, language, PAGE,
  PLAN_RUN, planTotal, policyLines, progress, roleKey, runResult, stateTone, syncActions, syncTone, tabs, targetLine,
  teamState, TEAM_RUN, translate, viewAllowed, workflowParams,
} from "./model.js";

const ACCESS_MS = 30000;
const MONO = "Geist Mono";
let MOD = "fyso-x-biz-overview";
const BIZ = "/api/ext/biz";
const SETUP_OPS = "/api/ext/biz/profile/setup";

// ---- small design kit (the shell's ui.js idioms, copied: a mod cannot import another mod) -------------

const icon = (name, size, color) => svg(`mods/${MOD}/icons/${name}.svg`).size(size).flex_none().text_color(color);
const mono = (el) => el.font_family(MONO);
const TONES = (t) => ({ success: [t.ansi2, t.done], warning: [t.ansi3, t.working], danger: [t.ansi1, t.blocked],
  info: [t.ansi4, t.ansi4], violet: [t.ansi5, t.accent], neutral: [t.muted, t.muted] });

function badge(t, label, tone = "neutral", live = false) {
  const [fg, base] = TONES(t)[tone] ?? TONES(t).neutral;
  const dot = div().size(6).flex_none().rounded_full().bg(base);
  return h_flex().h(20).px(10).gap(6).flex_none().items_center().rounded_full().bg(`${base}1F`)
    .text_size(11).font_medium().text_color(fg)
    .child(live ? dot.loop("opacity", { from: 0.35, to: 1, period: 1200 }) : dot).child(label);
}

function button(t, id, { label, glyph, variant = "secondary", onClick, disabled = false, tooltip, size = "sm" }) {
  const h = size === "xs" ? 22 : 28;
  const skin = {
    violet: { bg: t.accent, fg: t.accent_foreground, bd: t.accent },
    secondary: { bg: t.raised, fg: t.foreground, bd: t.input },
    ghost: { bg: "#00000000", fg: t.foreground, bd: "#00000000" },
    outline: { bg: "#00000000", fg: t.foreground, bd: t.input },
    destructive: { bg: t.blocked, fg: "#FFFFFF", bd: t.blocked },
  }[variant];
  const el = h_flex().id(id).h(h).px(size === "xs" ? 8 : 10).gap(6).flex_none().items_center().justify_center().rounded(8)
    .border_1().border_color(skin.bd).bg(skin.bg).text_size(size === "xs" ? 11 : 12).font_medium().text_color(skin.fg);
  if (disabled) el.opacity(0.45);
  else {
    el.cursor_pointer().hover((s) => (variant === "violet" || variant === "destructive" ? s.opacity(0.9) : s.bg(t.hover)));
    if (onClick) el.on_click(onClick);
  }
  if (tooltip) el.tooltip(tooltip);
  if (glyph) el.child(icon(glyph, 14, skin.fg));
  if (label !== undefined) el.child(label);
  return el;
}

const card = (t, id) => v_flex().id(id).min_w(0).rounded(10).border_1().border_color(t.border).bg(t.surface);
const eyebrow = (t, label) => div().text_size(11).font_semibold().text_color(t.muted).child(String(label).toUpperCase());
const mark = (t, label, size = 28) => mono(div()).size(size).flex_none().flex().items_center().justify_center().rounded(7)
  .bg(t.accent).text_size(Math.round(size * 0.46)).font_semibold().text_color(t.accent_foreground).child(label);
const rule = (t) => div().h(1).w_full().flex_none().bg(t.border);

function notice(t, tone, text, extra) {
  const [, base] = TONES(t)[tone] ?? TONES(t).neutral;
  const glyph = { success: "circle-check", danger: "circle-x", warning: "triangle-alert", info: "info" }[tone] ?? "info";
  const el = h_flex().w_full().px(14).py(10).gap(10).items_center().rounded(10).border_1().border_color(`${base}55`).bg(`${base}14`)
    .child(icon(glyph, 16, base))
    .child(div().flex_1().min_w(0).text_size(12).text_color(t.foreground).child(text));
  if (extra) el.child(extra);
  return el;
}

const last = (text) => String(text ?? "").trim().split("\n").filter(Boolean).pop();
function parse(text) {
  try { return JSON.parse(last(text)); } catch { return null; }
}

export default class BizView extends View {
  init(_props, cx) {
    const options = props() ?? {};
    this.ext = options.ext ?? "biz";
    this.page = options.page ?? "overview";
    MOD = `fyso-x-${this.ext}-${this.page}`;
    this.project = options.project ?? {};
    this.panelUrl = options.panelUrl ?? "";
    this.host = Array.isArray(options.host) ? options.host : [];
    this.lang = language(options.lang);
    this.strings = {};
    this.platform = os.platform();
    this.scroll = ScrollHandle.new();
    this.width = 1000;
    this.tabId = ["teams", "business", "work", "access", "setup"].includes(options.tab) ? options.tab : "teams";
    this.busy = new Set();
    this.msgs = {};
    this.plans = new Map();
    this.workForm = { dept: "", objective: "", anchor: "" };
    this.ctxDept = "";
    this.setupState = { status: null, preview: null, pub: null, message: null, allNotices: false };
    this.root = cx;
    if (checking()) return;
    this.titleInput = InputState.new({ placeholder: "" });
    this.instrInput = InputState.new({ placeholder: "" });
    cx.spawn(async (cx) => {
      await this.loadStrings();
      cx.notify();
      for (;;) {
        // The same cadence as the panel: access every 30 s and whenever the window comes back.
        await this.refreshAccess(cx);
        if (viewAllowed(this.access) && !this.overviewLoaded) await this.loadOverview(cx);
        cx.notify();
        const until = Date.now() + ACCESS_MS;
        while (Date.now() < until) {
          await cx.sleep(1000);
          if (this.pendingNotify) { this.pendingNotify = false; cx.notify(); }
          if (window()?.active === true && this.wasInactive) { this.wasInactive = false; break; }
          if (window()?.active === false) this.wasInactive = true;
        }
      }
    });
  }

  // ---- strings ---------------------------------------------------------------------------------

  async loadStrings() {
    const dir = `${appHome()}/mods/${MOD}/locales`;
    const [fallback, chosen] = await Promise.all(["es", this.lang].map((lang) => readTextFile(`${dir}/${lang}.json`).catch(() => null)));
    const read = (text) => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };
    this.strings = { ...read(fallback), ...read(chosen) };
  }

  t(key, values) {
    return translate(this.strings, key, values);
  }

  n(value) {
    return formatNumber(value, this.lang);
  }

  // ---- the host CLI ----------------------------------------------------------------------------

  async hostCall(args, timeout = 30000) {
    if (!this.host.length) return null;
    const [command, ...rest] = this.host;
    const result = await exec(command, [...rest, ...args], { cwd: this.project.folder, timeout }).catch(() => null);
    return result?.code === 0 ? parse(result.stdout) : null;
  }

  /** A private file for a request body or workflow parameters; the host reads and deletes it. */
  async scratch(text) {
    const dir = `${appHome()}/data/fyso/tmp`;
    await exec("mkdir", ["-p", "-m", "700", dir]).catch(() => null);
    const file = `${dir}/${randomUUID()}`;
    await writeTextFile(file, text, null);
    return file;
  }

  async api(method, path, body) {
    const file = body === undefined ? null : await this.scratch(JSON.stringify(body));
    const answer = await this.hostCall(["api", method, path, ...(file ? [file] : [])], 40000);
    if (file) await exec("rm", ["-f", file]).catch(() => null);
    return apiResult(answer);
  }

  async runDag(dag, key, values, seconds = 120) {
    const file = await this.scratch(workflowParams(values ?? {}));
    const answer = await this.hostCall(["run", dag, key, file, String(seconds)], seconds * 1000 + 20000);
    await exec("rm", ["-f", file]).catch(() => null);
    return runResult(answer);
  }

  /** The route straight to the extension, else its Dagu workflow (as the web page does). */
  async read(path, fallback) {
    const answer = await this.api("GET", `${BIZ}/${path}`);
    if (answer.ok && answer.json) return answer.data;
    if (answer.status === 403) return { error: "tool_denied" };
    const fallbackAnswer = fallback ? await fallback() : null;
    return fallbackAnswer?.output ?? (fallbackAnswer ? { error: fallbackAnswer.error } : null);
  }

  openUrl(url) {
    if (!url) return;
    exec(this.platform === "darwin" || this.platform === "macos" ? "open" : "xdg-open", [url]).catch(() => null).then((result) => {
      if (result?.code !== 0) notify({ title: this.t("v.openFailed"), level: "error" });
    });
  }

  copy(text) {
    exec("sh", ["-c", 'if command -v pbcopy >/dev/null; then printf %s "$0" | pbcopy; elif command -v wl-copy >/dev/null; then printf %s "$0" | wl-copy; else printf %s "$0" | xclip -selection clipboard; fi', text])
      .catch(() => null);
  }

  // ---- access ----------------------------------------------------------------------------------

  async refreshAccess(cx) {
    const answer = await this.hostCall(["access"], 20000);
    // Fail closed: nothing readable means nothing allowed.
    this.access = answer && typeof answer.state === "string" ? answer : { state: "unreachable" };
    cx?.notify();
  }

  can(capability) {
    return allowed(this.access, capability);
  }

  locked(capability) {
    notify({ title: this.t("v.locked", { capability }), level: "info" });
  }

  /** A control that, without its capability, shows locked with the reason instead of acting. */
  gated(t, id, options, capability) {
    if (this.can(capability)) return button(t, id, options);
    return button(t, id, { ...options, onClick: undefined, disabled: true, glyph: "lock", tooltip: this.t("v.locked", { capability }) });
  }

  // ---- loads -----------------------------------------------------------------------------------

  async loadOverview(cx) {
    if (this.busy.has("overview")) return;
    this.busy.add("overview");
    cx?.notify();
    const [overview, profile, roster] = await Promise.all([
      this.read("teams", () => this.runDag("ext-biz-team", "result", { FYSO_BIZ_OP: "teams" })),
      this.api("GET", `${BIZ}/profile/status`),
      this.api("GET", "/api/omb/bots"),
    ]);
    this.overview = overview ?? { error: "workflow_not_started" };
    this.managed = { managed: profile.ok && profile.json, connected: profile.data?.connected === true };
    this.roster = roster.ok ? (roster.data?.bots ?? []) : [];
    this.overviewAt = Date.now();
    this.overviewLoaded = true;
    this.busy.delete("overview");
    cx?.notify();
    const kind = connectionKind(this.overview);
    if (kind === "connected") this.loadTab(cx, this.tabId, false);
    // Managed projects keep Setup reachable while disconnected or revoked.
    if ((kind === "connect" || kind === "revoked") && this.managed?.managed) this.loadSetup(cx);
  }

  loadTab(cx, id, force) {
    if (id === "teams") { this.loadSync(cx); this.loadMail(cx); }
    if (id === "business" && (force || !this.ctx)) this.loadContext(cx, this.ctxDept);
    if (id === "work" && (force || !this.work)) this.loadWork(cx);
    if (id === "setup" && (force || !this.setupState.status)) this.loadSetup(cx);
  }

  chooseTab(cx, id) {
    this.tabId = id;
    this.loadTab(cx, id, false);
    cx.notify();
  }

  async loadSync(cx) {
    if (!this.can(TEAM_RUN) || this.busy.has("sync")) return;
    this.busy.add("sync");
    cx.notify();
    const result = await this.runDag("ext-biz-team", "result", { FYSO_BIZ_OP: "team-sync" });
    this.sync = result.output ?? { error: result.error };
    this.busy.delete("sync");
    cx.notify();
  }

  async loadMail(cx) {
    const answer = await this.api("GET", `${BIZ}/mail/addresses`);
    this.mail = answer.ok && Array.isArray(answer.data) ? { list: answer.data } : { list: [], error: true };
    cx.notify();
  }

  async loadContext(cx, dept) {
    if (this.busy.has("context")) return;
    this.busy.add("context");
    this.ctxFailed = null;
    cx.notify();
    const data = await this.read(`context?department=${encodeURIComponent(dept)}`,
      () => this.runDag("ext-biz-context", "result", { FYSO_BIZ_DEPARTMENT: dept }));
    this.busy.delete("context");
    if (!data || bizError(data) || !Array.isArray(data.departments)) this.ctxFailed = bizError(data) || "connection_failed";
    else { this.ctx = data; this.ctxDept = dept; this.ctxAt = Date.now(); this.plans = new Map(); this.openPlan = null; }
    cx.notify();
  }

  async togglePlan(cx, id) {
    if (this.openPlan === id) { this.openPlan = null; cx.notify(); return; }
    this.openPlan = id;
    if (!this.plans.has(id)) {
      this.plans.set(id, { loading: true });
      cx.notify();
      const data = await this.read(`objective?id=${encodeURIComponent(id)}`, () => this.runDag("ext-biz-objective", "result", { FYSO_BIZ_OBJECTIVE: id }));
      this.plans.set(id, data && data.objectiveId === id ? { plan: data } : { error: true });
    }
    cx.notify();
  }

  async loadWork(cx) {
    if (this.busy.has("work")) return;
    this.busy.add("work");
    cx.notify();
    const [work, ctx] = await Promise.all([this.read("work"), this.read("context?department=")]);
    this.busy.delete("work");
    this.work = work && !bizError(work) ? work : null;
    this.workError = work && !this.work ? bizError(work) || "workError" : null;
    this.workCtx = ctx && Array.isArray(ctx.departments) ? ctx : null;
    this.workBot = this.work?.target?.kind === "bot" ? this.work.target.target : "";
    cx.notify();
  }

  async loadSetup(cx) {
    const s0 = this.setupState;
    if (s0.loading) return;
    s0.loading = true;
    const answer = await this.api("GET", `${SETUP_OPS}/status`);
    const s = this.setupState;
    s.noSession = answer.status === 403;
    s.status = answer.ok && answer.json ? answer.data : null;
    s.loaded = true;
    s.loading = false;
    // The context given at init may be stale: the spawn loop below repaints on its next second.
    if (cx === this.root) this.pendingNotify = true; else cx.notify();
  }

  // ---- actions ---------------------------------------------------------------------------------

  refresh(cx) {
    this.overviewLoaded = false;
    this.ctx = null; this.work = null; this.setupState.status = null;
    this.loadOverview(cx);
  }

  async disconnect(cx) {
    if (!this.can("action:biz:disconnect-agent")) return this.locked("action:biz:disconnect-agent");
    if (this.busy.has("logout")) return;
    this.busy.add("logout");
    this.msgs.account = null;
    cx.notify();
    const answer = await this.api("POST", `${BIZ}/logout`, {});
    this.busy.delete("logout");
    if (answer.status === 401 || answer.status === 403) this.msgs.account = "biz.disconnectDenied";
    else if (!answer.ok || answer.data?.connected !== false) this.msgs.account = "biz.disconnectFailed";
    else this.refresh(cx);
    cx.notify();
  }

  /** Download a team and preview it: ext-biz-team (prepare) then fyso-bots-plan, as Teams.tsx does. */
  async download(cx, teamId, overwrite = false, op = "team-prepare") {
    if (!(this.can(TEAM_RUN) && this.can(PLAN_RUN))) return this.locked(this.can(TEAM_RUN) ? PLAN_RUN : TEAM_RUN);
    if (this.busy.has("pull")) return;
    this.busy.add("pull");
    this.pull = { team: teamId, step: "preparing" };
    this.msgs.team = null;
    cx.notify();
    const fail = (code, bot) => {
      this.pull = null;
      this.msgs.team = { team: teamId, ok: false, text: this.errorText(code, { bot }) };
    };
    const prepared = await this.runDag("ext-biz-team", "result", { FYSO_BIZ_OP: op, FYSO_BIZ_TEAM: teamId, FYSO_BIZ_OVERWRITE: overwrite ? "1" : "" });
    const result = prepared.output;
    if (!result || result.error || !result.teamB64) fail(result?.error ?? prepared.error, result?.bot);
    else {
      const reviewed = await this.runDag("fyso-bots-plan", "plan", { TEAM_B64: result.teamB64, TEAM_BASE_B64: result.teamBaseB64 });
      if (!Array.isArray(reviewed.output?.plan)) fail("preview");
      else this.pull = { team: teamId, step: "preview", prepared: result, plan: reviewed.output };
    }
    this.busy.delete("pull");
    this.loadSync(cx);
    cx.notify();
  }

  async confirmPull(cx) {
    const { prepared, plan, team } = this.pull ?? {};
    if (!prepared || !plan) return;
    if (!this.can(APPLY_RUN)) return this.locked(APPLY_RUN);
    if (this.busy.has("apply")) return;
    this.busy.add("apply");
    cx.notify();
    const applied = await this.runDag("fyso-bots-apply", "apply", { TEAM_B64: prepared.teamB64, TEAM_BASE_B64: prepared.teamBaseB64, REMOVAL_REVISION: plan.removalRevision ?? "" });
    this.busy.delete("apply");
    if (typeof applied.output?.commit !== "string") this.msgs.team = { team, ok: false, text: this.errorText("apply") };
    else {
      this.msgs.team = { team, ok: true, text: this.t("biz.teamApplied", { count: applied.output.created + applied.output.changed }) };
      this.pull = null;
      this.refresh(cx);
    }
    cx.notify();
  }

  async syncAction(cx, d, action) {
    if (action === "pull" || action === "apply" || action === "keepBiz") return this.download(cx, d.equipoId, action !== "pull");
    if (action === "restoreName") return this.download(cx, d.equipoId, false, "team-rename");
    if (this.busy.has("sync-action")) return;
    this.busy.add("sync-action");
    this.syncBusy = d.department;
    this.msgs.sync = null;
    cx.notify();
    let result;
    if (action === "publish") result = await this.runDag("ext-biz-team", "result", { FYSO_BIZ_OP: "team-publish", FYSO_BIZ_LOCAL_DEPARTMENT: d.department });
    else result = await this.runDag("ext-biz-team", "result", { FYSO_BIZ_OP: "team-propose", FYSO_BIZ_LOCAL_DEPARTMENT: d.localName ?? d.department,
      FYSO_BIZ_TEAM: d.equipoId ?? "", FYSO_BIZ_OVERWRITE: action === "keepMine" ? "1" : "" });
    const out = result.output;
    const ok = out && !out.error;
    this.msgs.sync = { department: d.department, ok, text: ok
      ? (action === "publish" ? this.t("biz.syncPublished", { version: out.version }) : this.t("biz.syncProposed", { version: out.proposal?.base }))
      : this.errorText(out?.error ?? result.error) };
    this.busy.delete("sync-action");
    this.syncBusy = null;
    if (ok && action === "publish") this.refresh(cx);
    else this.loadSync(cx);
    cx.notify();
  }

  async mailAction(cx, bot, action) {
    if (!this.can("action:biz:manage-mailboxes")) return this.locked("action:biz:manage-mailboxes");
    if (this.mailBusy) return;
    this.mailBusy = bot;
    this.mailConfirm = null;
    cx.notify();
    const answer = await this.api("POST", `${BIZ}/mail/${action}`, { bot });
    this.mailBusy = null;
    if (!answer.ok) this.mail = { ...this.mail, error: true };
    else await this.loadMail(cx);
    cx.notify();
  }

  async saveTarget(cx) {
    if (!this.can("workflow:ext-biz-dispatch-config:run")) return this.locked("workflow:ext-biz-dispatch-config:run");
    this.busy.add("target");
    this.workError = null;
    cx.notify();
    const result = await this.runDag("ext-biz-dispatch-config", "result", { FYSO_BIZ_TARGET: this.workBot ?? "" });
    this.busy.delete("target");
    if (!result.output?.ok) this.workError = result.output ? "workConfigError" : "workError";
    else await this.loadWork(cx);
    cx.notify();
  }

  async createWork(cx) {
    if (!this.can("action:biz:create-work")) return this.locked("action:biz:create-work");
    const form = this.workForm;
    const title = this.titleInput.value().trim(), instructions = this.instrInput.value().trim();
    if (!form.dept || !title || !instructions || this.busy.has("create")) return;
    this.busy.add("create");
    this.msgs.work = null;
    cx.notify();
    const payload = { department: form.dept, title, instructions,
      ...(form.anchor.startsWith("kr:") ? { kr: form.anchor.slice(3) } : form.anchor.startsWith("lever:") ? { lever: form.anchor.slice(6) } : {}) };
    const answer = await this.api("POST", `${BIZ}/work`, payload);
    this.busy.delete("create");
    if (!answer.ok || answer.data?.error) {
      const code = answer.data?.error;
      this.msgs.work = { ok: false, text: this.t(code === "tool_denied" || code === "invalid_input" ? "biz.workCreateDenied" : "biz.workCreateUncertain") };
    } else {
      this.msgs.work = { ok: true, text: this.t("biz.workCreated", { id: answer.data.id }) };
      this.titleInput.set_value(""); this.instrInput.set_value("");
      await this.loadWork(cx);
    }
    cx.notify();
  }

  async setupPost(cx, op, body, done) {
    const s = this.setupState;
    if (s.op) return;
    s.op = op; s.message = null; s.reauth = false;
    cx.notify();
    const answer = await this.api("POST", `${SETUP_OPS}/${op}`, body ?? {});
    const result = answer.json ? answer.data : { error: "setup_failed" };
    if (result.error) {
      s.message = { ok: false, text: this.setupError(result.error, result.detail) };
      if (result.error === "reauthorize_required") s.reauth = true;
    } else done?.(result);
    s.op = null;
    await this.loadSetup(cx);
    cx.notify();
  }

  setupError(code, detail) {
    const key = `setup.errors.${code}`;
    const head = this.strings[key] ?? this.t("setup.errors.setup_failed");
    return detail ? `${head} (${String(detail).slice(0, 120)})` : head;
  }

  errorText(code, values) {
    const key = `biz.teamErrors.${code}`;
    return format(this.strings[key] ?? this.strings["biz.teamErrors.connection_failed"] ?? "", values);
  }

  /** Sign-in and consent are web pages: the browser opens them. */
  signIn(connection) {
    if (connection?.login) this.openUrl(connection.login);
  }

  chatPartner() {
    run("fyso.chat");
  }

  // ---- render ----------------------------------------------------------------------------------

  render() {
    const t = theme();
    const root = v_flex().id("biz-view").size_full().min_h(0).bg(t.canvas);
    if (!this.strings.title && !this.strings["biz.title"]) return root;
    const viewport = v_flex().id("biz-scroll").size_full().min_h(0).bg(t.canvas).overflow_y_scrollbar().track_scroll(this.scroll)
      .px(28).py(20).gap(14)
      .on_size_change((size, cx) => {
        const width = size.width / (Number(settings()?.zoom) || 1);
        if (Math.abs(this.width - width) > 1) { this.width = width; cx.notify(); }
      });
    const access = this.access;
    if (!access) return viewport.child(this.loadingRow(t, this.t("biz.connecting")));
    if (!viewAllowed(access)) return viewport.child(this.deniedView(t, access));
    viewport.child(this.header(t));
    const kind = connectionKind(this.overview);
    if (!this.overview || this.busy.has("overview") && !this.overviewLoaded) return viewport.child(this.loadingRow(t, this.t("biz.connecting")));
    if (kind === "error") return viewport.child(this.errorCard(t, this.errorText(this.overview.error === "workflow_not_started" ? "workflow_not_started" : "connection_failed")));
    if (kind === "connect") return viewport.child(this.connectHero(t, this.overview.connection)).child(this.afterConnect(t));
    if (kind === "revoked") viewport.child(this.revokedCard(t, this.overview.connection));
    const list = tabs({ connected: true, managed: this.managed?.managed, profileConnected: this.managed?.connected, access });
    const current = kind === "revoked" ? "setup" : activeTab(this.tabId, list, true);
    viewport.child(this.tabBar(t, list, current));
    if (current === "teams") this.teamsTab(t, viewport);
    else if (current === "business") this.businessTab(t, viewport);
    else if (current === "work") this.workTab(t, viewport);
    else if (current === "access") this.accessTab(t, viewport);
    else if (current === "setup") this.setupTab(t, viewport);
    viewport.child(div().text_size(11).text_color(t.muted).child(this.t("biz.scope")));
    return viewport;
  }

  loadingRow(t, text) {
    return h_flex().gap(10).py(24).items_center().child(div().size(8).rounded_full().bg(t.working).loop("opacity", { from: 0.35, to: 1, period: 1200 }))
      .child(div().text_size(13).text_color(t.muted).child(text));
  }

  errorCard(t, text) {
    return notice(t, "danger", text, button(t, "retry", { label: this.t("v.retry"), onClick: (_e, cx) => this.refresh(cx) }));
  }

  /** Not allowed to see the page, or no session: the shell hides the entry, this is the fail-closed answer. */
  deniedView(t, access) {
    const key = { "signed-out": "v.signedOut", unreachable: "v.accessUnreachable" }[access.state] ?? "v.noPageAccess";
    return v_flex().w_full().max_w(520).p(24).gap(12).rounded(12).border_1().border_color(t.border).bg(t.surface)
      .child(icon("lock", 20, t.ansi5))
      .child(div().text_size(16).font_semibold().text_color(t.foreground).child(this.t(`${key}.title`)))
      .child(div().text_size(13).text_color(t.muted).child(this.t(`${key}.body`)))
      .child(button(t, "recheck", { label: this.t("v.retry"), onClick: (_e, cx) => this.refreshAccess(cx) }));
  }

  header(t) {
    const connection = this.overview?.connection;
    const title = v_flex().w_full().gap(4)
      .child(eyebrow(t, this.t("v.eyebrow")))
      .child(h_flex().gap(10).items_center().child(mark(t, "F", 30))
        .child(div().text_size(22).font_semibold().text_color(t.foreground).child(this.t("biz.title"))))
      .child(div().text_size(13).text_color(t.muted).child(this.t("biz.subtitle")));
    const out = v_flex().w_full().gap(12).child(title);
    if (connection?.connected) {
      const org = this.ctx?.organization ?? this.work?.organization;
      const strip = h_flex().gap(8).items_center().flex_wrap()
        .child(badge(t, org ? this.t("biz.connectedTo", { org }) : this.t("biz.connected"), "success", false))
        .child(button(t, "open-biz", { label: this.t("biz.open"), glyph: "arrow-right", variant: "ghost", onClick: () => this.openUrl(connection.url) }));
      if (connection.method === "oauth") {
        strip.child(this.gated(t, "disconnect", { label: this.busy.has("logout") ? this.t("biz.disconnecting") : this.t("biz.disconnect"), variant: "ghost",
          disabled: this.busy.has("logout"), onClick: (_e, cx) => this.disconnect(cx) }, "action:biz:disconnect-agent"));
      }
      out.child(strip);
    }
    if (this.msgs.account) out.child(notice(t, "danger", this.t(this.msgs.account)));
    return out;
  }

  tabBar(t, list, current) {
    const row = h_flex().gap(4).p(3).rounded(10).bg(t.raised).self_start();
    for (const id of list) {
      const on = id === current;
      row.child(h_flex().id(`tab-${id}`).h(28).px(10).items_center().rounded(8).cursor_pointer().text_size(12).font_medium()
        .bg(on ? t.surface : "#00000000").text_color(on ? t.foreground : t.muted).hover((s) => s.bg(on ? t.surface : t.hover))
        .on_click((_e, cx) => this.chooseTab(cx, id)).child(this.t({ teams: "biz.tabTeams", business: "biz.tabBusiness", work: "biz.tabWork", access: "biz.tabAccess", setup: "biz.tabSetup" }[id])));
    }
    const when = this.overviewAt && ago(new Date(this.overviewAt).toISOString());
    const stamp = when ? (when[0] === "now" ? this.t("v.updatedNow") : this.t(`v.updated.${when[0]}`, { count: when[1] })) : "";
    return h_flex().w_full().gap(12).items_center().justify_between().child(row)
      .child(h_flex().gap(10).items_center().child(div().text_size(11).text_color(t.muted).child(stamp))
        .child(button(t, "refresh", { label: this.busy.has("overview") ? this.t("biz.refreshing") : this.t("biz.refresh"), glyph: "rotate-ccw",
          disabled: this.busy.has("overview"), onClick: (_e, cx) => this.refresh(cx) })));
  }

  /** N cards per row from the window width. */
  grid(t, cards, min = 300) {
    const per = Math.max(1, Math.min(3, Math.floor((this.width - 56 + 12) / (min + 12))));
    const rows = [];
    for (let i = 0; i < cards.length; i += per) {
      const slice = cards.slice(i, i + per);
      const row = h_flex().w_full().gap(12).items_start();
      for (const c of slice) row.child(c.flex_1().min_w(0));
      for (let k = slice.length; k < per; k += 1) row.child(div().flex_1());
      rows.push(row);
    }
    return v_flex().w_full().gap(12).children(rows);
  }

  section(t, title, sub, trailing) {
    return h_flex().w_full().gap(12).items_end().justify_between()
      .child(v_flex().flex_1().gap(2).min_w(0)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
        .when(Boolean(sub), (el) => el.child(div().text_size(12).text_color(t.muted).child(sub))))
      .when(Boolean(trailing), (el) => el.child(trailing));
  }

  // ---- not connected / revoked -----------------------------------------------------------------

  connectHero(t, connection) {
    const benefit = (key) => h_flex().gap(8).items_center().child(icon("check", 14, t.ansi2)).child(div().text_size(13).text_color(t.foreground).child(this.t(key)));
    const host = (() => { try { return new URL(connection?.url ?? "https://fyso.biz").host; } catch { return "fyso.biz"; } })();
    return v_flex().w_full().max_w(560).p(24).gap(14).rounded(12).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().size(40).items_center().justify_center().rounded(10).bg(t.selected).child(icon("arrow-right", 20, t.ansi5)))
      .child(div().text_size(18).font_semibold().text_color(t.foreground).child(this.t("biz.connectTitle")))
      .child(div().text_size(13).text_color(t.muted).child(this.t("biz.connectDescription")))
      .child(v_flex().gap(8).child(benefit("biz.benefitTeams")).child(benefit("biz.benefitContext")).child(benefit("biz.benefitSafe")))
      .child(connection?.login
        ? button(t, "connect", { label: this.t("biz.connect"), variant: "violet", onClick: () => this.signIn(connection) })
        : notice(t, "warning", this.t("biz.restart")))
      .child(div().text_size(11).text_color(t.muted).child(this.t("biz.connectScope", { host })))
      .child(v_flex().gap(4).pt(10).border_t(1).border_color(t.border)
        .child(div().text_size(12).font_medium().text_color(t.foreground).child(this.t("biz.credentialsTitle")))
        .child(div().text_size(12).text_color(t.muted).child(this.t("biz.credentialsDescription"))));
  }

  /** Managed projects keep the Setup entry while disconnected (Biz.tsx `showSetup`). */
  afterConnect(t) {
    if (!this.managed?.managed) return div();
    const body = v_flex().w_full().gap(14);
    this.setupTab(t, body);
    return body;
  }

  /** The agent's grant exists but Biz refuses it: reconnecting is the only way forward. */
  revokedCard(t, connection) {
    const code = this.overview.error;
    return notice(t, "warning", this.errorText(code === "missing_token" ? "not_connected" : code),
      connection?.login ? button(t, "reconnect", { label: this.t("access.reconnect"), variant: "violet", onClick: () => this.signIn(connection) }) : null);
  }

  // ---- Equipos ---------------------------------------------------------------------------------

  teamsTab(t, out) {
    if (!this.can("action:biz:read-teams")) return out.child(notice(t, "info", this.t("v.locked", { capability: "action:biz:read-teams" })));
    out.child(this.departmentsSection(t));
    const teams = this.overview?.teams;
    if (!teams) return out;
    out.child(this.section(t, this.t("v.teamsTitle"), this.t("v.teamsSub"), button(t, "create-team", { label: this.t("biz.teamsCreate"), glyph: "arrow-right",
      variant: "ghost", onClick: () => this.openUrl(this.overview.connection?.url) })));
    if (this.overview.error && !["access_denied", "not_connected"].includes(this.overview.error)) out.child(notice(t, "danger", this.errorText(this.overview.error)));
    if (!teams.length) {
      out.child(card(t, "teams-empty").p(20).gap(6).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.teamsEmptyTitle")))
        .child(div().text_size(12).text_color(t.muted).child(this.t("biz.teamsEmpty"))));
    } else {
      if (!this.can(TEAM_RUN)) out.child(notice(t, "info", this.t("biz.teamActionReadOnly")));
      out.child(this.grid(t, teams.map((team) => this.teamCard(t, team))));
      out.child(div().text_size(11).text_color(t.muted).child(this.t("biz.teamsFootnote")));
    }
    out.child(this.mailSection(t)).child(this.partnerCard(t));
    return out;
  }

  teamCard(t, team) {
    const state = teamState(team);
    const open = this.pull?.team === team.id;
    const msg = this.msgs.team?.team === team.id ? this.msgs.team : null;
    const el = card(t, `team-${team.id}`).p(16).gap(10);
    el.child(h_flex().gap(10).items_center().justify_between()
      .child(h_flex().gap(10).items_center().min_w(0).child(mark(t, initials(team.name), 28))
        .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(team.name)))
      .when(state !== "new", (e) => e.child(badge(t, this.t(state === "update" ? "biz.teamUpdate" : "biz.teamCurrent"), state === "update" ? "warning" : "success"))));
    if (team.department) el.child(div().text_size(12).text_color(t.muted).child(this.t("biz.teamLocalDepartment", { department: team.department })));
    if (team.description) el.child(div().text_size(12).text_color(t.muted).child(team.description));
    el.child(div().text_size(12).text_color(t.muted).child(`${this.t("biz.agentsCount", { count: team.agents ?? 0 })} · ${this.t("biz.skillsCount", { count: team.skills ?? 0 })} · ${this.t("v.version", { version: team.version ?? "—" })}`));
    if (msg) el.child(notice(t, msg.ok ? "success" : "danger", msg.text));
    if (open && this.pull.step === "preparing") el.child(this.loadingRow(t, this.t("biz.teamPreparing")));
    if (open && this.pull.step === "preview") el.child(this.previewBlock(t));
    const mayPrepare = this.can(TEAM_RUN) && this.can(PLAN_RUN);
    if (open && this.pull.step === "preview") {
      const total = planTotal(this.pull.plan);
      const actions = h_flex().gap(8);
      if (total > 0) actions.child(this.gated(t, "apply", { label: this.busy.has("apply") ? this.t("biz.teamApplying") : this.t("biz.teamApply"), variant: "violet",
        disabled: this.busy.has("apply"), onClick: (_e, cx) => this.confirmPull(cx) }, APPLY_RUN));
      actions.child(button(t, "cancel-pull", { label: this.t(total === 0 ? "v.close" : "biz.teamCancel"), disabled: this.busy.has("apply"),
        onClick: (_e, cx) => { this.pull = null; cx.notify(); } }));
      el.child(actions);
    } else if (!(open && this.pull.step === "preparing")) {
      const key = state === "new" ? "biz.teamDownload" : state === "update" ? "biz.teamUpdateAction" : "biz.teamReview";
      el.child(h_flex().child(mayPrepare
        ? button(t, `dl-${team.id}`, { label: this.t(key), variant: state === "current" ? "secondary" : "violet", disabled: this.busy.has("pull"),
          onClick: (_e, cx) => this.download(cx, team.id) })
        : button(t, `dl-${team.id}`, { label: this.t(key), glyph: "lock", disabled: true, tooltip: this.t("v.locked", { capability: this.can(TEAM_RUN) ? PLAN_RUN : TEAM_RUN }) })));
    }
    return el;
  }

  previewBlock(t) {
    const { prepared, plan } = this.pull;
    const total = planTotal(plan);
    const box = v_flex().gap(8).p(12).rounded(8).bg(t.raised);
    box.child(div().text_size(12).font_semibold().text_color(t.foreground).child(this.t(total === 0 ? "biz.previewTeam" : "biz.previewTitle")));
    for (const bot of prepared.bots ?? []) {
      box.child(h_flex().gap(8).items_center().child(mark(t, initials(bot.name), 20))
        .child(v_flex().min_w(0).child(div().text_size(12).text_color(t.foreground).truncate().child(bot.name))
          .when(Boolean(bot.title), (e) => e.child(div().text_size(11).text_color(t.muted).truncate().child(bot.title)))));
    }
    if (prepared.skills?.length) box.child(div().text_size(11).text_color(t.muted).child(this.t("biz.previewSkills", { skills: prepared.skills.join(", ") })));
    box.child(div().text_size(11).text_color(t.muted).child(total === 0 ? this.t("biz.previewNoChanges")
      : this.t("biz.previewSummary", { created: plan.created, changed: plan.changed, deleted: plan.deleted })));
    return box;
  }

  departmentsSection(t) {
    const out = v_flex().w_full().gap(10);
    const mayCheck = this.can(TEAM_RUN), mayPrepare = mayCheck && this.can(PLAN_RUN);
    out.child(this.section(t, this.t("biz.syncTitle"), this.t("v.syncSub"), button(t, "sync-refresh", { label: this.t("biz.syncRefresh"), disabled: this.busy.has("sync") || !mayCheck,
      onClick: (_e, cx) => this.loadSync(cx) })));
    if (!mayCheck) return out.child(notice(t, "info", this.t("biz.syncReadOnly")));
    const sync = this.sync;
    if (!sync) return out.child(this.loadingRow(t, this.t("biz.syncLoading")));
    if (sync.error) return out.child(notice(t, "danger", this.errorText(sync.error)));
    if (sync.publishSupported === false) out.child(notice(t, "warning", this.t("biz.syncNotSupported")));
    if (sync.proposalsSupported === false) out.child(notice(t, "warning", this.t("biz.syncProposalsNotSupported")));
    const rows = (sync.departments ?? []).filter((d) => d.state !== "absent");
    if (!rows.length) return out.child(div().text_size(12).text_color(t.muted).child(this.t("biz.syncEmpty")));
    const list = card(t, "departments");
    rows.forEach((d, index) => {
      const r = v_flex().id(`dept-${index}`).p(14).gap(6);
      if (index > 0) list.child(rule(t));
      r.child(h_flex().gap(10).items_center().justify_between()
        .child(div().text_size(13).font_semibold().text_color(t.foreground).truncate().child(d.department))
        .child(badge(t, this.t(`biz.syncStates.${d.state}`), syncTone(d.state))));
      if (d.remoteVersion !== null && d.remoteVersion !== undefined) r.child(div().text_size(11).text_color(t.muted).child(this.t("biz.syncVersion", { version: d.remoteVersion })));
      if (d.managed) r.child(div().text_size(11).text_color(t.muted).child(this.t("biz.syncManaged")));
      if (d.localName) r.child(div().text_size(11).text_color(t.muted).child(this.t("biz.syncRenamed", { local: d.localName })));
      if (d.state === "conflict") r.child(div().text_size(11).text_color(t.muted).child(this.t("biz.syncConflictHint")));
      if (d.state === "proposed") r.child(div().text_size(11).text_color(t.muted).child(this.t("biz.syncWaiting")));
      if (d.state === "rejected") r.child(notice(t, "danger", d.proposal?.reason ? this.t("biz.syncRejectedReason", { reason: d.proposal.reason }) : this.t("biz.syncRejected")));
      if (d.proposal?.state === "accepted" && d.state === "pull") r.child(notice(t, "success", this.t("biz.syncAccepted", { version: d.proposal.version })));
      const msg = this.msgs.sync?.department === d.department ? this.msgs.sync : null;
      if (msg) r.child(notice(t, msg.ok ? "success" : "danger", msg.text));
      const actions = h_flex().gap(8).flex_wrap();
      const working = this.syncBusy === d.department;
      for (const a of syncActions(d, { canPropose: sync.proposalsSupported !== false, publishSupported: sync.publishSupported !== false, mayCheck, mayPrepare })) {
        const label = { publish: this.t("biz.syncPublish"), propose: this.t("biz.syncPropose"), pull: this.t("biz.syncPull", { version: d.remoteVersion ?? "" }),
          apply: this.t("biz.syncApplyPulled"), keepBiz: this.t("biz.syncKeepBiz"), keepMine: this.t("biz.syncKeepMine"),
          restoreName: this.t("biz.syncRestoreName", { name: d.department }), proposeName: this.t("biz.syncProposeName", { name: d.localName }) }[a.id];
        actions.child(button(t, `sa-${index}-${a.id}`, { label, variant: ["publish", "propose", "pull", "apply", "restoreName"].includes(a.id) ? "violet" : "secondary",
          disabled: !a.enabled || this.busy.has("sync-action") || this.busy.has("pull"), onClick: (_e, cx) => this.syncAction(cx, d, a.id) }));
      }
      if (working) actions.child(div().text_size(11).text_color(t.muted).child(this.t("biz.syncPublishing")));
      r.child(actions);
      list.child(r);
    });
    return out.child(list);
  }

  mailSection(t) {
    const out = v_flex().w_full().gap(10);
    if (this.overview?.connection?.method !== "oauth") return out;
    out.child(this.section(t, this.t("biz.mailTitle"), this.t("v.mailSub")));
    if (this.mail?.error) out.child(notice(t, "danger", this.t("biz.mailError")));
    if (!this.can("action:biz:read-mailboxes")) return out.child(notice(t, "info", this.t("v.locked", { capability: "action:biz:read-mailboxes" })));
    const list = card(t, "mail");
    (this.roster ?? []).forEach((bot, index) => {
      const address = (this.mail?.list ?? []).find((item) => item.bot === bot.id)?.address;
      const working = this.mailBusy === bot.id;
      if (index > 0) list.child(rule(t));
      const row = h_flex().id(`mail-${bot.id}`).p(12).gap(12).items_center().justify_between();
      row.child(h_flex().gap(10).items_center().min_w(0).child(mark(t, initials(bot.name), 24))
        .child(v_flex().min_w(0).gap(2).child(div().text_size(13).font_semibold().text_color(t.foreground).truncate().child(bot.name))
          .child(address ? mono(div()).text_size(11).text_color(t.muted).truncate().child(address) : div().text_size(11).text_color(t.muted).child(this.t("biz.mailNone")))));
      const actions = h_flex().gap(6).flex_none();
      if (this.mailConfirm === bot.id) {
        actions.child(div().text_size(11).text_color(t.muted).max_w(220).child(this.t("biz.mailResetWarn")))
          .child(button(t, `mc-${bot.id}`, { label: this.t("biz.mailResetConfirm"), variant: "violet", onClick: (_e, cx) => this.mailAction(cx, bot.id, "reset") }))
          .child(button(t, `mx-${bot.id}`, { label: this.t("biz.mailCancel"), variant: "ghost", onClick: (_e, cx) => { this.mailConfirm = null; cx.notify(); } }));
      } else if (address) {
        actions.child(button(t, `cp-${bot.id}`, { label: this.copied === bot.id ? this.t("biz.mailCopied") : this.t("biz.mailCopy"),
          onClick: (_e, cx) => { this.copy(address); this.copied = bot.id; cx.notify(); cx.timer.after(1500, () => { this.copied = null; cx.notify(); }); } }))
          .child(this.gated(t, `mr-${bot.id}`, { label: this.t("biz.mailReset"), variant: "ghost", disabled: working,
            onClick: (_e, cx) => { this.mailConfirm = bot.id; cx.notify(); } }, "action:biz:manage-mailboxes"))
          .child(this.gated(t, `md-${bot.id}`, { label: this.t("v.mailOff"), variant: "ghost", disabled: working,
            onClick: (_e, cx) => this.mailAction(cx, bot.id, "deactivate") }, "action:biz:manage-mailboxes"));
      } else {
        actions.child(this.gated(t, `ma-${bot.id}`, { label: this.t("v.mailOn"), disabled: working, onClick: (_e, cx) => this.mailAction(cx, bot.id, "activate") },
          "action:biz:manage-mailboxes"));
      }
      list.child(row.child(actions));
    });
    return out.child(list);
  }

  partnerCard(t) {
    const bot = (this.roster ?? []).find((item) => item.name === "Biz Partner");
    return card(t, "partner").p(16).gap(12).child(h_flex().gap(12).items_center()
      .child(mark(t, "B", 32))
      .child(v_flex().flex_1().min_w(0).gap(2).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.partnerTitle")))
        .child(div().text_size(12).text_color(t.muted).child(this.t(bot ? "biz.partnerReady" : "biz.partnerPending"))))
      .when(Boolean(bot), (el) => el.child(button(t, "partner-chat", { label: this.t("biz.partnerOpen"), glyph: "message", variant: "violet",
        onClick: () => this.chatPartner() }))));
  }

  // ---- Objetivos -------------------------------------------------------------------------------

  businessTab(t, out) {
    if (!this.can("action:biz:read-context")) return out.child(notice(t, "info", this.t("v.locked", { capability: "action:biz:read-context" })));
    const data = this.ctx;
    if (this.ctxFailed) out.child(notice(t, "danger", this.errorText(this.ctxFailed)));
    if (!data) return out.child(this.ctxFailed ? div() : this.loadingRow(t, this.t("biz.loading")));
    const picker = h_flex().gap(8).items_center().flex_wrap().child(eyebrow(t, this.t("biz.department")));
    for (const d of data.departments ?? []) {
      const on = d.id === data.department;
      picker.child(button(t, `bd-${d.id}`, { label: d.name, variant: on ? "violet" : "secondary", disabled: this.busy.has("context"),
        onClick: (_e, cx) => this.loadContext(cx, d.id) }));
    }
    out.child(picker);
    if (!data.department) return out.child(div().text_size(13).text_color(t.muted).child(this.t("biz.chooseDepartment")));
    if (data.warnings?.length) out.child(notice(t, "warning", this.t("biz.partial")));
    out.child(this.section(t, this.t("biz.kpis")));
    if (!data.kpis.length) out.child(div().text_size(12).text_color(t.muted).child(this.t("biz.kpisEmpty")));
    else out.child(this.grid(t, data.kpis.map((k) => card(t, `kpi-${k.id}`).p(14).gap(6)
      .child(h_flex().gap(8).items_center().justify_between().child(div().text_size(12).text_color(t.muted).truncate().child(k.name))
        .when(Boolean(k.status), (e) => e.child(badge(t, this.t(`biz.states.${k.status}`) || k.status, stateTone(k.status)))))
      .child(h_flex().gap(4).items_end().child(mono(div()).text_size(24).font_semibold().text_color(t.foreground).child(this.n(k.value)))
        .when(k.value !== null && Boolean(k.unit), (e) => e.child(div().pb(3).text_size(12).text_color(t.muted).child(k.unit))))
      .child(div().text_size(11).text_color(t.muted).child(`${this.t("biz.target")} ${targetLine(k, this.lang, this.t("biz.operators.entre"))}${k.window !== null && k.window !== undefined ? ` · ${this.t("biz.window", { count: k.window })}` : ""}`))), 220));
    out.child(this.section(t, this.t("biz.objectives"), this.t("v.objectivesCount", { count: data.objectives.length, department: this.departmentName(data) })));
    if (!data.objectives.length) out.child(div().text_size(12).text_color(t.muted).child(this.t("biz.objectivesEmpty")));
    for (const objective of data.objectives) out.child(this.objectiveCard(t, data, objective));
    if (data.truncated) out.child(div().text_size(11).text_color(t.muted).child(this.t("biz.truncated")));
    // Decisions are taken in Fyso Business; the list is the open ones of the objectives read so far.
    const decisions = [...this.plans.values()].flatMap((p) => p.plan?.decisions ?? []);
    if (decisions.length) {
      const box = card(t, "decisions").p(16).gap(8).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.decisions")))
        .child(div().text_size(11).text_color(t.muted).child(this.t("v.decideInBiz")));
      for (const d of decisions) box.child(div().text_size(12).text_color(t.foreground).child(`• ${d.name}`));
      box.child(h_flex().child(button(t, "decide", { label: this.t("v.decideButton"), glyph: "arrow-right", onClick: () => this.openUrl(this.overview.connection?.url) })));
      out.child(box);
    }
    out.child(card(t, "ask-partner").p(16).gap(8).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("v.askPartner")))
      .child(div().text_size(12).text_color(t.muted).child(this.t("v.askPartnerSample")))
      .child(h_flex().child(button(t, "ask-chat", { label: this.t("v.chatObjective"), glyph: "message", variant: "violet", onClick: () => this.chatPartner() }))));
    return out;
  }

  departmentName(data) {
    return (data.departments ?? []).find((d) => d.id === data.department)?.name ?? "";
  }

  objectiveCard(t, data, o) {
    const el = card(t, `obj-${o.id}`).p(16).gap(10);
    el.child(h_flex().gap(10).items_center().justify_between().child(div().text_size(14).font_semibold().text_color(t.foreground).child(o.name))
      .when(Boolean(o.status), (e) => e.child(badge(t, this.t(`biz.states.${o.status}`) || o.status, stateTone(o.status)))));
    for (const kr of o.keyResults ?? []) {
      const pct = progress(kr.value, kr.target);
      el.child(v_flex().gap(4)
        .child(h_flex().gap(8).justify_between().child(div().text_size(12).text_color(t.foreground).child(kr.name))
          .child(mono(div()).text_size(11).text_color(t.muted).child(`${this.n(kr.value)} / ${this.n(kr.target)}`)))
        .child(div().h(6).w_full().rounded_full().bg(t.raised).child(div().h(6).rounded_full().bg(t.accent).w(`${pct ?? 0}%`)))
        .children((data.requests ?? []).filter((r) => r.krId === kr.id).map((r) =>
          div().text_size(11).text_color(t.muted).child(`↳ ${r.name} · ${this.t(`biz.states.${r.status}`) || r.status}`))));
    }
    if (data.capabilities?.levers === "available") {
      const open = this.openPlan === o.id;
      el.child(h_flex().child(button(t, `lv-${o.id}`, { label: this.t(open ? "biz.hidePlan" : "biz.readPlan"), onClick: (_e, cx) => this.togglePlan(cx, o.id) })));
      if (open) el.child(this.planBlock(t, this.plans.get(o.id)));
    }
    return el;
  }

  planBlock(t, state) {
    const box = v_flex().gap(8).p(12).rounded(8).bg(t.raised);
    if (!state || state.loading) return box.child(this.loadingRow(t, this.t("biz.loadingPlan")));
    if (state.error) return box.child(notice(t, "danger", this.t("biz.leversFailed")));
    const plan = state.plan;
    const check = plan.checkin ? ` · ${this.t("biz.checkin")}: ${plan.checkin.expectedAt}` : "";
    box.child(div().text_size(11).text_color(t.muted).child(`${this.t(plan.paused ? "biz.paused" : "biz.active")}${plan.pending ? ` · ${this.t("biz.pendingPlan")}` : ""}${check}`));
    if (!plan.levers.length) box.child(div().text_size(12).text_color(t.muted).child(this.t("biz.leversEmpty")));
    for (const l of plan.levers) {
      box.child(v_flex().gap(2).child(h_flex().gap(8).items_center().justify_between()
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(l.name))
        .child(badge(t, this.t(`biz.assignments.${l.assignment}`) || l.assignment, "neutral")))
        .when(Boolean(l.description), (e) => e.child(div().text_size(11).text_color(t.muted).child(l.description))));
    }
    return box;
  }

  // ---- Trabajo ---------------------------------------------------------------------------------

  /** Wrapped chips to pick one value (a select without a native select). */
  choice(t, id, options, value, onPick, disabled = false) {
    const row = h_flex().gap(6).flex_wrap();
    for (const option of options) {
      const on = option.id === value;
      row.child(button(t, `${id}-${option.id || "none"}`, { label: option.label, variant: on ? "violet" : "secondary", size: "xs", disabled, onClick: (_e, cx) => onPick(option.id, cx) }));
    }
    return row;
  }

  workTab(t, out) {
    if (!this.can("action:biz:read-work")) return out.child(notice(t, "info", this.t("v.locked", { capability: "action:biz:read-work" })));
    if (this.workError && !this.work) return out.child(notice(t, "danger", this.t(this.workError === "workError" ? "biz.workError" : "biz.workError")));
    const data = this.work;
    if (!data || !this.workCtx) return out.child(this.loadingRow(t, this.t("biz.loading")));
    if (this.workError) out.child(notice(t, "danger", this.t(`biz.${this.workError}`)));
    out.child(notice(t, data.enabled ? "success" : "info", data.enabled ? this.t("biz.workEnabled", { target: this.botName(data.target?.target) }) : this.t("biz.workDisabled")));
    const target = card(t, "work-target").p(16).gap(10).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.workBot")))
      .child(this.choice(t, "wb", [{ id: "", label: this.t("biz.workNoBot") }, ...(this.roster ?? []).map((b) => ({ id: b.id, label: b.name }))], this.workBot ?? "",
        (id, cx) => { this.workBot = id; cx.notify(); }))
      .child(h_flex().child(this.gated(t, "save-target", { label: this.t("biz.workSaveBot"), disabled: this.busy.has("target"), onClick: (_e, cx) => this.saveTarget(cx) },
        "workflow:ext-biz-dispatch-config:run")))
      .child(div().text_size(11).text_color(t.muted).child(this.t("biz.workScope")));
    out.child(target);

    const form = this.workForm;
    const ctx = this.workCtx;
    const selected = (ctx.objectives ?? []).find((o) => o.id === form.objective);
    const create = card(t, "work-create").p(16).gap(10).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.workCreate")));
    if (data.identity) create.child(div().text_size(11).text_color(t.muted).child(this.t("biz.workDestination", { identity: data.identity })));
    create.child(eyebrow(t, this.t("biz.department")))
      .child(this.choice(t, "wd", (ctx.departments ?? []).map((d) => ({ id: d.id, label: d.name })), form.dept, (id, cx) => {
        form.dept = id; form.objective = ""; form.anchor = ""; cx.notify();
      }));
    create.child(eyebrow(t, this.t("biz.workObjective")))
      .child(this.choice(t, "wo", [{ id: "", label: this.t("biz.workOptional") }, ...(ctx.objectives ?? []).map((o) => ({ id: o.id, label: o.name }))], form.objective,
        (id, cx) => { form.objective = id; form.anchor = ""; cx.notify(); }));
    if (form.objective && selected) {
      create.child(eyebrow(t, this.t("biz.workAnchor")))
        .child(this.choice(t, "wa", [{ id: "", label: this.t("biz.workOptional") }, ...(selected.keyResults ?? []).map((k) => ({ id: `kr:${k.id}`, label: k.name }))], form.anchor,
          (id, cx) => { form.anchor = id; cx.notify(); }));
    }
    create.child(eyebrow(t, this.t("biz.workTitle"))).child(this.field(t, this.titleInput))
      .child(eyebrow(t, this.t("biz.workInstructions"))).child(this.field(t, this.instrInput));
    const ready = Boolean(form.dept) && Boolean(data.identity);
    create.child(h_flex().child(this.gated(t, "create-work", { label: this.t("biz.workCreate"), variant: "violet", disabled: !ready || this.busy.has("create"),
      onClick: (_e, cx) => this.createWork(cx) }, "action:biz:create-work")));
    if (this.msgs.work) create.child(notice(t, this.msgs.work.ok ? "success" : "danger", this.msgs.work.text));
    out.child(create);

    const available = card(t, "work-available").p(16).gap(6).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.workAvailable")));
    if (data.available?.length) for (const item of data.available) available.child(div().text_size(12).text_color(t.foreground).child(item.title || item.id));
    else available.child(div().text_size(12).text_color(t.muted).child(this.t("biz.workEmpty")));
    out.child(available);
    const history = card(t, "work-history").p(16).gap(6).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("biz.workHistory")));
    if (data.entries?.length) {
      for (const item of data.entries) {
        const uncertain = item.state !== "sent";
        history.child(h_flex().gap(8).items_center().justify_between()
          .child(mono(div()).text_size(11).text_color(t.muted).truncate().child(`${item.id} · ${this.botName(item.target?.target)}`))
          .child(badge(t, this.t(uncertain ? "biz.workUncertain" : "biz.workSent"), uncertain ? "warning" : "success")));
      }
    } else history.child(div().text_size(12).text_color(t.muted).child(this.t("biz.workHistoryEmpty")));
    return out.child(history);
  }

  field(t, state) {
    return h_flex().w_full().h(34).px(10).items_center().rounded(8).border_1().border_color(t.input).bg(t.raised)
      .child(Input.new(state).flex_1().h_full().text_size(13).text_color(t.foreground));
  }

  botName(id) {
    return (this.roster ?? []).find((b) => b.id === id)?.name ?? id ?? "";
  }

  // ---- Tus departamentos -----------------------------------------------------------------------

  accessTab(t, out) {
    const access = this.access;
    if (access.reauthorizeRequired) return out.child(notice(t, "warning", this.t("access.reauthorize")));
    out.child(this.section(t, this.t("access.departmentsTitle"), this.t("v.accessOnly")));
    if (access.admin) out.child(notice(t, "info", this.t("access.admin")));
    const departments = access.departments ?? [];
    if (!departments.length) out.child(div().text_size(12).text_color(t.muted).child(this.t(access.admin ? "access.noneAdmin" : "access.none")));
    else {
      out.child(this.grid(t, departments.map((d) => {
        const role = roleKey(d);
        return card(t, `ad-${d.id}`).p(16).gap(6).child(h_flex().gap(8).items_center().justify_between()
          .child(div().text_size(14).font_semibold().text_color(t.foreground).truncate().child(d.name))
          .when(Boolean(role), (e) => e.child(badge(t, role === "custom" ? (d.role?.name ?? this.t("access.role.custom")) : this.t(`access.role.${role}`), "neutral"))))
          .child(div().text_size(12).text_color(t.muted).child(role ? this.t(`access.roleHint.${role}`) : ""))
          .when((d.teams ?? []).length > 0, (e) => e.child(div().text_size(11).text_color(t.muted).child((d.teams ?? []).map((x) => x.name).join(" · "))));
      }), 320));
    }
    if (access.policy) {
      const policy = card(t, "policy").p(16).gap(8).child(h_flex().gap(8).items_center().justify_between()
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("access.policyTitle")))
        .child(badge(t, this.t(`access.preset.${access.policy.preset}`), "violet")))
        .child(div().text_size(12).text_color(t.muted).child(this.t(`access.presetHint.${access.policy.preset}`)));
      for (const [key, level] of policyLines(access.policy)) {
        policy.child(h_flex().gap(8).items_center().child(icon("check", 14, level > 0 ? t.ansi2 : t.muted))
          .child(div().text_size(12).text_color(t.foreground).child(this.t(`access.policy.${key}.${level}`))));
      }
      policy.child(div().text_size(11).text_color(t.muted).child(this.t("access.policyNote")));
      out.child(policy);
    }
    return out;
  }

  // ---- Setup de la organización ----------------------------------------------------------------

  setupTab(t, out) {
    const s = this.setupState;
    if (!s.loaded && !s.status && !s.noSession) { return out.child(this.loadingRow(t, this.t("setup.loading"))); }
    if (s.noSession || !s.status) {
      return out.child(v_flex().w_full().max_w(560).p(24).gap(12).rounded(12).border_1().border_color(t.border).bg(t.surface)
        .child(div().text_size(18).font_semibold().text_color(t.foreground).child(this.t("access.connectTitle")))
        .child(div().text_size(13).text_color(t.muted).child(this.t("access.connectDescription")))
        .child(div().text_size(12).text_color(t.muted).child(`1. ${this.t("access.connectStepSignIn")}  2. ${this.t("access.connectStepConsent")}  3. ${this.t("access.connectStepPreview")}`))
        .child(h_flex().child(button(t, "managed-connect", { label: this.t("access.connectButton"), variant: "violet", onClick: (_e, cx) => this.managedLogin(cx) }))));
    }
    const st = s.status;
    out.child(this.section(t, this.t("setup.title"), this.t("setup.intro")));
    const acct = v_flex().gap(2).child(div().text_size(11).text_color(t.muted).child(this.t("setup.bizAccount")))
      .child(div().text_size(13).text_color(t.foreground).child(`${st.account?.name || this.t("setup.accountNameUnavailable")}${st.account?.organization ? ` · ${st.account.organization}` : ""}`));
    if (st.admin) acct.child(div().text_size(11).text_color(t.muted).child(this.t("setup.accountAdmin")));
    out.child(acct);
    if (st.noAccess) out.child(notice(t, "warning", this.t("setup.noAccess")));
    if (st.frozen) out.child(notice(t, "danger", this.t("setup.frozen")));
    if ((st.secretsPending?.length ?? 0) > 0) out.child(notice(t, "warning", this.t("setup.secretsPending", { names: st.secretsPending.join(", ") })));
    if (st.paused) out.child(notice(t, "warning", this.t("setup.paused", { reason: this.t(`setup.codes.${st.paused.reason}`) || this.t("setup.codes.other") }),
      !st.frozen ? button(t, "reauthorize", { label: this.t("setup.reauthorizeButton"), variant: "violet", onClick: (_e, cx) => this.managedLogin(cx) }) : null));
    if (s.message) out.child(notice(t, s.message.ok ? "success" : "danger", s.message.text));
    const version = st.shownVersion ?? st.version;
    const available = st.offered?.version ?? st.bizVersion;
    const canReceive = st.connected && !st.frozen && !st.noAccess && !st.remoteFrozen;
    if (st.connected) out.child(notice(t, "success", st.selfPublished && st.selfPublished === version ? this.t("setup.connectedPublisher", { version })
      : this.t("setup.connected", { version: version ?? "-" })));
    else if (!st.noAccess && !s.preview) {
      out.child(notice(t, "info", st.offered ? this.t("setup.offered", { version: st.offered.version }) : this.t("setup.noneOffered")));
    }
    if (canReceive && available && available !== version) out.child(notice(t, "info", this.t("setup.receiveAvailable", { version: available })));
    if (!s.preview && !s.pub && !st.noAccess && !st.frozen) {
      const actions = h_flex().gap(8).flex_wrap();
      const op = (name, label, fn) => button(t, `su-${name}`, { label: s.op === name ? this.t(`setup.progress.${name}`) : label, variant: "violet", disabled: Boolean(s.op), onClick: fn });
      actions.child(op("preview", this.t(st.connected ? "setup.receive" : "setup.connect"), (_e, cx) => this.setupPost(cx, "preview", undefined, (r) => { s.preview = r; })));
      if (st.connected && canReceive && st.admin) actions.child(op("publish-preview", this.t("setup.publish"), (_e, cx) => this.setupPost(cx, "publish-preview", { saveSnapshot: true }, (r) => { s.pub = r; })));
      out.child(actions);
    }
    if (s.preview) out.child(this.setupPreview(t, s, st));
    if (s.pub) out.child(this.setupPublish(t, s));
    if (s.status.notices?.length) {
      const all = [...s.status.notices].reverse();
      const shown = s.allNotices ? all : all.slice(0, 5);
      const list = card(t, "notices").p(14).gap(8).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("setup.notices")));
      for (const n of shown) list.child(div().text_size(12).text_color(t.foreground).child(String(n.text).slice(0, 240)));
      if (all.length > 5) list.child(h_flex().child(button(t, "notices-more", { label: s.allNotices ? this.t("setup.showFewer") : this.t("setup.showAll", { count: all.length }), variant: "ghost",
        onClick: (_e, cx) => { s.allNotices = !s.allNotices; cx.notify(); } })));
      out.child(list);
    }
    return out;
  }

  setupPreview(t, s, st) {
    const p = s.preview;
    const lists = card(t, "setup-preview").p(16).gap(10)
      .child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t(st.connected ? "setup.receivePreview" : "setup.previewTitle")));
    const nothing = p.removalCount === 0 && p.replaced.length === 0;
    lists.child(notice(t, nothing ? "success" : "warning", this.t(nothing ? "setup.nothingLost" : "setup.warning")));
    const names = [...(p.removals?.extensions ?? []).map((e) => this.t("setup.removeExtension", { name: e.id })), ...(p.removals?.mcp_servers ?? []).map((e) => this.t("setup.removeMcp", { name: e.id })),
      ...(p.removals?.bots ?? []).map((e) => this.t("setup.removeBot", { name: e.name })), ...(p.removals?.teams ?? []).map((e) => this.t("setup.removeTeam", { name: e.department }))];
    if (p.replaced.length) {
      lists.child(div().text_size(12).font_semibold().text_color(t.foreground).child(this.t("setup.replaced", { count: p.replaced.length })));
      for (const f of p.replaced.slice(0, 12)) lists.child(mono(div()).text_size(11).text_color(t.muted).child(f.path));
    }
    if (p.removalCount > 0) {
      lists.child(div().text_size(12).font_semibold().text_color(t.foreground).child(this.t("setup.removed", { count: p.removalCount })));
      for (const name of names.slice(0, 12)) lists.child(div().text_size(12).text_color(t.muted).child(name));
    }
    if (!st.connected) lists.child(div().text_size(11).text_color(t.muted).child(this.t("setup.snapshotNote")));
    lists.child(h_flex().gap(8)
      .child(button(t, "su-confirm", { label: s.op === "confirm" ? this.t("setup.progress.confirm") : this.t(st.connected ? "setup.receiveConfirm" : "setup.confirm"), variant: "violet", disabled: Boolean(s.op),
        onClick: (_e, cx) => this.setupPost(cx, "confirm", { digest: p.digest }, () => { s.preview = null; s.message = { ok: true, text: this.t("setup.applied") }; this.refresh(cx); }) }))
      .child(button(t, "su-cancel", { label: this.t("setup.cancel"), disabled: Boolean(s.op),
        onClick: (_e, cx) => st.connected ? (s.preview = null, cx.notify()) : this.setupPost(cx, "cancel", undefined, () => { s.preview = null; }) })));
    return lists;
  }

  setupPublish(t, s) {
    const p = s.pub;
    const box = card(t, "setup-publish").p(16).gap(10).child(div().text_size(14).font_semibold().text_color(t.foreground).child(this.t("setup.pub.title")));
    if (p.uncommitted_changes) box.child(notice(t, "warning", this.t("setup.pub.uncommittedChanges")));
    if (p.blocked) box.child(notice(t, "warning", this.t("setup.pub.blocked", { error: p.error ?? "" })));
    else if (!p.changed) box.child(notice(t, "info", this.t("setup.pub.noChanges")));
    else {
      box.child(div().text_size(12).text_color(t.foreground).child(p.base ? this.t("setup.pub.versions", { base: p.base, version: p.version }) : this.t("setup.pub.versionsFirst", { version: p.version })));
      box.child(div().text_size(12).text_color(t.muted).child(this.t("setup.pub.files", { count: p.files_count ?? 0 })));
    }
    box.child(h_flex().gap(8)
      .when(p.changed && !p.blocked, (e) => e.child(button(t, "pub-confirm", { label: s.op === "publish" ? this.t("setup.progress.publish") : this.t("setup.pub.confirm"), variant: "violet", disabled: Boolean(s.op),
        onClick: (_e, cx) => this.setupPost(cx, "publish", { version: p.version, digest: p.digest }, () => { s.pub = null; s.message = { ok: true, text: this.t("setup.published") }; }) })))
      .child(button(t, "pub-close", { label: this.t(p.changed && !p.blocked ? "setup.pub.cancel" : "setup.pub.close"), disabled: Boolean(s.op), onClick: (_e, cx) => { s.pub = null; cx.notify(); } })));
    return box;
  }

  /** The managed (profile) sign-in is a POST the browser cannot be sent: the web page owns it, so hand off to it. */
  managedLogin(_cx) {
    this.openUrl(`${this.panelUrl.replace(/\/$/, "")}/#/extensions/${this.ext}/${this.page}`);
  }
}
