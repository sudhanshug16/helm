/**
 * Self-contained Hub web dashboard ("Obsidian & Titanium"): HTML + inline CSS
 * + vanilla JS, no external assets. The viewer pastes an API key (kept in
 * `sessionStorage` only) and the page talks to the hub's JSON API with it.
 *
 * The inline script deliberately avoids template literals so this file can
 * hold it in a plain TS template string.
 */

import { getHubMasterTemplateJsonSchema } from "@helm/protocol";
import { PEOPLE_DASHBOARD_SCRIPT } from "./people-dashboard";
import { STARTER_MASTER_TEMPLATE } from "./routes/template";
import { TEMPLATE_FORM_SCRIPT, TEMPLATE_FORM_STYLE } from "./template-schema-form";
import { USAGE_DASHBOARD_SCRIPT, USAGE_DASHBOARD_STYLE } from "./usage-dashboard";

const STYLE = `
:root {
  color-scheme: dark;
  --bg: #08090b;
  --bg-raised: #0f1115;
  --panel: #13161b;
  --panel-2: #181c22;
  --line: #232831;
  --line-strong: #2f3541;
  --text: #e6e9ee;
  --text-2: #a7aebb;
  --text-3: #6d7584;
  --titanium: #c9ced6;
  --accent: #8fb3ff;
  --accent-soft: rgba(143, 179, 255, 0.12);
  --ok: #6fd3a5;
  --ok-soft: rgba(111, 211, 165, 0.12);
  --warn: #f2c46d;
  --warn-soft: rgba(242, 196, 109, 0.13);
  --danger: #ff8a8a;
  --danger-soft: rgba(255, 138, 138, 0.12);
  --radius: 12px;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }
body { background: radial-gradient(1200px 500px at 10% -10%, rgba(143,179,255,0.07), transparent 60%), var(--bg); min-height: 100vh; }
a { color: var(--accent); }
button, input, select, textarea { font: inherit; color: inherit; }
.wrap { max-width: 1240px; margin: 0 auto; padding: 0 16px 64px; }
header.top { position: sticky; top: 0; z-index: 5; backdrop-filter: blur(10px); background: rgba(8,9,11,0.82); border-bottom: 1px solid var(--line); }
header.top .wrap { display: flex; align-items: center; gap: 16px; padding-top: 12px; padding-bottom: 12px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 600; letter-spacing: 0.01em; }
.brand-mark { width: 26px; height: 26px; border-radius: 8px; background: linear-gradient(135deg, #dfe3ea, #6d7584); box-shadow: inset 0 1px 0 rgba(255,255,255,0.5), 0 0 0 1px #2f3541; }
.brand small { color: var(--text-3); font-weight: 500; }
.spacer { flex: 1; }
.who { color: var(--text-2); font-size: 13px; display: flex; gap: 8px; align-items: center; }
nav.tabs { display: flex; gap: 4px; overflow-x: auto; padding: 14px 0 6px; scrollbar-width: none; }
nav.tabs button { background: none; border: 1px solid transparent; color: var(--text-2); padding: 7px 12px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
nav.tabs button:hover { color: var(--text); }
nav.tabs button.on { color: var(--text); background: var(--panel-2); border-color: var(--line-strong); }
.btn { display: inline-flex; align-items: center; gap: 6px; background: var(--panel-2); border: 1px solid var(--line-strong); color: var(--text); padding: 7px 12px; border-radius: 9px; cursor: pointer; font-size: 13px; }
.btn:hover { border-color: #3d4553; background: #1d2129; }
.btn.primary { background: var(--titanium); color: #0b0c0f; border-color: var(--titanium); font-weight: 600; }
.btn.primary:hover { background: #e2e6ec; }
.btn.ghost { background: transparent; }
.btn.small { padding: 3px 8px; font-size: 12px; border-radius: 7px; }
.btn.danger { color: var(--danger); }
.btn:disabled { opacity: 0.5; cursor: default; }
input.field, select.field, textarea.field { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 9px; padding: 7px 10px; outline: none; min-width: 0; }
input.field:focus, select.field:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.grid { display: grid; gap: 14px; }
.kpis { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); margin: 8px 0 18px; }
.kpi { background: linear-gradient(180deg, var(--panel-2), var(--panel)); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px; }
.kpi .label { color: var(--text-3); font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
.kpi .value { font-size: 26px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
.kpi .sub { color: var(--text-2); font-size: 12px; }
.kpi.warn .value { color: var(--warn); }
.kpi.danger .value { color: var(--danger); }
.two { grid-template-columns: repeat(auto-fit, minmax(min(100%, 480px), 1fr)); }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
.card > h3 { margin: 0; padding: 12px 16px; font-size: 13px; font-weight: 600; color: var(--titanium); border-bottom: 1px solid var(--line); display: flex; align-items: center; gap: 8px; }
.card > h3 .count { color: var(--text-3); font-weight: 500; }
.card .body { padding: 14px 16px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th { text-align: left; color: var(--text-3); font-weight: 500; font-size: 12px; padding: 9px 14px; border-bottom: 1px solid var(--line); white-space: nowrap; }
td { padding: 9px 14px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mono { font-family: var(--mono); font-size: 12px; }
.muted { color: var(--text-3); }
.dim { color: var(--text-2); }
.badge { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--line-strong); color: var(--text-2); white-space: nowrap; }
.badge.ok { color: var(--ok); background: var(--ok-soft); border-color: transparent; }
.badge.warn { color: var(--warn); background: var(--warn-soft); border-color: transparent; }
.badge.danger { color: var(--danger); background: var(--danger-soft); border-color: transparent; }
.badge.accent { color: var(--accent); background: var(--accent-soft); border-color: transparent; }
.chip { display: inline-flex; align-items: center; gap: 4px; font-family: var(--mono); font-size: 11px; background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 6px; padding: 1px 4px 1px 7px; margin: 0 4px 4px 0; }
.chip button { background: none; border: 0; color: var(--text-3); cursor: pointer; padding: 0 3px; }
.chip button:hover { color: var(--danger); }
.form-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.form-row .field { flex: 1 1 160px; }
.reveal { border: 1px solid rgba(242,196,109,0.35); background: var(--warn-soft); border-radius: var(--radius); padding: 14px 16px; margin-bottom: 14px; }
.reveal h4 { margin: 0 0 8px; color: var(--warn); font-size: 13px; }
.copyline { display: flex; gap: 8px; align-items: center; margin: 6px 0; flex-wrap: wrap; }
.copyline code { flex: 1 1 240px; font-family: var(--mono); font-size: 12px; background: var(--bg); border: 1px solid var(--line-strong); border-radius: 8px; padding: 6px 9px; overflow-wrap: anywhere; }
.copyline .lbl { width: 120px; color: var(--text-2); font-size: 12px; }
.empty { padding: 28px 16px; text-align: center; color: var(--text-3); }
.feed .item { padding: 11px 16px; border-bottom: 1px solid var(--line); }
.feed .item:last-child { border-bottom: 0; }
.feed .row1 { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
details summary { cursor: pointer; color: var(--text-2); font-size: 12px; margin-top: 6px; }
pre { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 10px; overflow: auto; max-height: 320px; font-family: var(--mono); font-size: 12px; margin: 8px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.issue { padding: 14px 16px; border-bottom: 1px solid var(--line); }
.issue:last-child { border-bottom: 0; }
.issue h4 { margin: 6px 0 4px; font-size: 14px; }
.issue .desc { color: var(--text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.issue .actions { display: flex; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
.issue img { max-width: 100%; border-radius: 8px; border: 1px solid var(--line); margin-top: 8px; }
.filters { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
.login { max-width: 460px; margin: 12vh auto 0; background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 28px; }
.login h1 { margin: 0 0 6px; font-size: 20px; }
.login p { color: var(--text-2); margin: 0 0 18px; }
.login .form-row .field { flex: 1 1 100%; }
.err { color: var(--danger); font-size: 13px; margin-top: 10px; min-height: 18px; }
.toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); background: var(--panel-2); border: 1px solid var(--line-strong); padding: 8px 14px; border-radius: 10px; font-size: 13px; opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 20; }
.toast.on { opacity: 1; }
.hidden { display: none !important; }
.json-editor { width: 100%; min-height: 440px; resize: vertical; background: var(--bg); border: 1px solid var(--line-strong); border-radius: 10px; padding: 12px; font: 12.5px/1.55 var(--mono); color: var(--text); tab-size: 2; }
.json-editor:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.tpl-meta { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
.tpl-msg { font-size: 13px; margin-top: 10px; min-height: 18px; white-space: pre-wrap; }
.tpl-msg.ok { color: var(--ok); }
.tpl-msg.bad { color: var(--danger); }
.prov-banner { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 11px 16px; margin-bottom: 14px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; color: var(--text-2); font-size: 13px; }
.prov-banner code { font-family: var(--mono); font-size: 12px; color: var(--accent); background: var(--accent-soft); padding: 2px 7px; border-radius: 6px; }
.prov-form { display: grid; gap: 10px; }
.prov-preview { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--text-2); }
.prov-preview code { font-family: var(--mono); color: var(--accent); background: var(--bg); border: 1px solid var(--line-strong); border-radius: 7px; padding: 3px 8px; overflow-wrap: anywhere; }
.prov-cond { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding-top: 6px; border-top: 1px dashed var(--line); }
.prov-cond .field { flex: 1 1 200px; }
.prov-list { display: grid; gap: 14px; }
.prov-card > h3 { flex-wrap: wrap; row-gap: 8px; }
.prov-card-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.prov-endpoint { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 10px 12px; margin-bottom: 12px; }
.prov-endpoint .copyline { margin: 4px 0; }
.prov-endpoint .copyline:first-child code { border-color: rgba(143,179,255,0.4); color: var(--text); }
.prov-config { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; padding: 8px 0; border-top: 1px solid var(--line); font-size: 13px; }
.prov-edit { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 12px; margin-bottom: 12px; display: grid; gap: 8px; }
.prov-accts { display: grid; gap: 10px; margin-top: 8px; }
.prov-acct { background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; padding: 11px 13px; display: grid; gap: 8px; }
.prov-acct-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.prov-acct-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.prov-acct-err { color: var(--danger); font-size: 12px; background: var(--danger-soft); border-radius: 7px; padding: 5px 9px; overflow-wrap: anywhere; }
.prov-quotas { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 10px; }
.prov-qbar { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; display: grid; gap: 4px; }
.prov-qbar-top { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--text-2); }
.prov-qbar-val { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--text); }
.prov-qmeta { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: 12px; color: var(--text-3); }
.prov-oauth { margin-top: 10px; background: var(--bg-raised); border: 1px solid rgba(143,179,255,0.38); border-radius: 10px; padding: 12px 14px; display: grid; gap: 10px; }
.prov-oauth h4 { margin: 0; font-size: 13px; color: var(--accent); display: flex; align-items: center; gap: 8px; }
.prov-oauth-step { font-size: 12.5px; color: var(--text-2); display: grid; gap: 6px; }
.prov-oauth-tip { font-size: 12px; color: var(--text-3); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding-top: 6px; border-top: 1px solid var(--line); }
.prov-oauth-tip code { font-family: var(--mono); color: var(--text-2); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 2px 6px; }
.prov-foot { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--line); }
.usr-limits-summary { font-size: 12px; color: var(--titanium); margin-bottom: 6px; font-variant-numeric: tabular-nums; }
.usr-limits-grid { display: grid; grid-template-columns: repeat(2, minmax(92px, 118px)); gap: 5px; align-items: center; }
.usr-lim-field { display: grid; gap: 2px; }
.usr-lim-field span { font-size: 10.5px; color: var(--text-3); text-transform: uppercase; letter-spacing: 0.04em; }
.usr-lim-field input.field { padding: 4px 7px; font-size: 12px; width: 100%; }
.usr-limits-foot { display: flex; gap: 6px; align-items: center; margin-top: 6px; }
.usr-create-grid { display: grid; gap: 8px; }
.usr-create-label { font-size: 11px; color: var(--text-3); text-transform: uppercase; letter-spacing: 0.05em; margin-top: 2px; }
.usr-keys-list { display: grid; gap: 6px; margin-bottom: 6px; min-width: 240px; }
.usr-key-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; background: var(--bg-raised); border: 1px solid var(--line); border-radius: 8px; padding: 4px 8px; }
.usr-key-lbl { font-size: 12px; font-weight: 500; color: var(--text); }
.usr-key-actions { display: inline-flex; gap: 4px; align-items: center; margin-left: auto; }
.usr-key-form { display: grid; gap: 6px; margin-top: 6px; padding: 8px; background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 9px; }
.usr-key-form input.field { padding: 5px 8px; font-size: 12px; }
.usr-key-rename { display: flex; gap: 4px; align-items: center; flex: 1 1 180px; }
.usr-key-rename input.field { padding: 3px 7px; font-size: 12px; flex: 1 1 100px; }
.usr-key-err { color: var(--danger); font-size: 12px; }
@media (max-width: 640px) {
  .kpi .value { font-size: 22px; }
  .copyline .lbl { width: 100%; }
  .usr-limits-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  th, td { padding: 8px 10px; }
}
`;

const SCRIPT = `
(function () {
  "use strict";
  var KEY_STORE = "helm-hub-key";
  var state = { key: null, session: null, tab: "overview", issueFilter: "open", reveal: null, webhookSecret: null, webhookDeleted: null, templateMsg: null };
  // Master Template editor: draft object (Form) and text (Raw JSON) kept in sync on mode switch.
  var tpl = { saved: null, draft: null, mode: "form", jsonText: "", jsonError: "", errors: {}, sections: {}, stash: {} };
  var openItems = typeof WeakMap === "function" ? new WeakMap() : null;
  var SF = HelmSchemaForm;
  var HU = HelmUsage;
  var esc = HU.esc, usd = HU.usd, ago = HU.ago, resetIn = HU.resetIn;
  // Providers tab state: cached providers, active inline OAuth flows, inline edit drawers, stats refresh flags.
  var prov = { items: null, statsById: {}, oauth: {}, editOpen: {}, loadingStats: {}, loadingAllStats: false, addType: "claude", addSlug: "" };
  // The person's own devices: what was loaded, and which inline forms are open.
  var devices = { list: null, renameOpen: {}, addOpen: false, addErr: "" };
  // What the form for a new webhook starts with.
  var wh = { kind: "github", name: "" }, webhooks = [];
  // Usage tab: range preset, dimension filters, chart metric, recent-requests page, bird's-eye + quota stats.
  var usage = { range: "30d", filters: {}, metric: "tokens", offset: 0, pageSize: 25, data: null, logs: null, overview: null, providerStats: null, me: null, seq: 0 };
  var root = document.getElementById("app");

  function num(n) { return Number(n || 0).toLocaleString(); }
  function toast(msg) {
    var t = document.getElementById("toast");
    t.textContent = msg; t.classList.add("on");
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove("on"); }, 1800);
  }
  /** Whether the secret on screen may go: copied, or the person says so. */
  function mayDropSecret() {
    return !state.webhookSecret || state.webhookSecretCopied || confirm("You have not copied the secret of " + state.webhookSecret.webhook.name + ". It can’t be shown again. Go on without it?");
  }
  function copy(text) {
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { if (state.webhookSecret && text === state.webhookSecret.secret) state.webhookSecretCopied = true; toast("Copied"); }, function () { toast("Copy failed"); });
  }
  function loadKey() { try { return sessionStorage.getItem(KEY_STORE); } catch (e) { return null; } }
  function saveKey(k) { try { if (k) sessionStorage.setItem(KEY_STORE, k); else sessionStorage.removeItem(KEY_STORE); } catch (e) {} }

  async function api(method, path, body) {
    var res = await fetch(path, {
      method: method,
      headers: { authorization: "Bearer " + state.key, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    var json = {};
    try { json = await res.json(); } catch (e) {}
    if (!res.ok) {
      var err = new Error(json.error || "HTTP " + res.status);
      err.issues = json.issues || null;
      err.canForget = json.canForget === true;
      throw err;
    }
    return json;
  }

  function statusBadge(s) {
    var tone = s === "ok" || s === "resolved" ? "ok" : s === "error" || s === "open" ? "danger" : s === "budget_exceeded" || s === "acknowledged" ? "warn" : "";
    return '<span class="badge ' + tone + '">' + esc(s) + "</span>";
  }
  function sevBadge(s) {
    var tone = s === "critical" || s === "high" ? "danger" : s === "medium" ? "warn" : "";
    return '<span class="badge ' + tone + '">' + esc(s) + "</span>";
  }
  function n1Badge(count) {
    return count > 0 ? '<span class="badge warn" title="N+1 query pattern detected">N+1 ×' + num(count) + "</span>" : "";
  }
  function card(title, count, inner) {
    return '<div class="card"><h3>' + esc(title) + (count != null ? ' <span class="count">' + esc(count) + "</span>" : "") + "</h3>" + inner + "</div>";
  }
  function table(head, rows, emptyMsg) {
    if (!rows.length) return '<div class="empty">' + esc(emptyMsg || "Nothing yet") + "</div>";
    return '<div class="scroll"><table><thead><tr>' + head.map(function (h) {
      return '<th class="' + (h.num ? "num" : "") + '">' + esc(h.label) + "</th>";
    }).join("") + "</tr></thead><tbody>" + rows.join("") + "</tbody></table></div>";
  }
  function copyLine(label, value) {
    return '<div class="copyline"><span class="lbl">' + esc(label) + "</span><code>" + esc(value) + '</code><button class="btn small" data-copy="' + esc(value) + '">Copy</button></div>';
  }
  function kpi(label, value, sub, tone) {
    return '<div class="kpi ' + (tone || "") + '"><div class="label">' + esc(label) + '</div><div class="value">' + value + '</div><div class="sub">' + (sub || "&nbsp;") + "</div></div>";
  }

  // ---- views -------------------------------------------------------------

  function runsTable(runs) {
    return table(
      [{ label: "Automation" }, { label: "Status" }, { label: "Trigger" }, { label: "User / device" }, { label: "MCP calls", num: true }, { label: "SQL", num: true }, { label: "Duration", num: true }, { label: "Started" }],
      runs.map(function (r) {
        return "<tr><td><div>" + esc(r.automationName || r.automationId) + ' ' + n1Badge((r.nPlusOneWarnings || []).length) + '</div><div class="mono muted">' + esc(r.automationId) + "</div>" +
          (r.error ? '<div class="dim" style="color:var(--danger)">' + esc(r.error) + "</div>" : "") +
          ((r.nPlusOneWarnings || []).map(function (w) { return '<div class="muted mono">' + esc(w.serverId + "/" + w.tool + " ×" + w.count + " — " + w.message) + "</div>"; }).join("")) +
          "</td><td>" + statusBadge(r.status) + '</td><td class="dim">' + esc(r.triggerKind) +
          '</td><td class="mono muted">' + esc((r.userId || "—") + " / " + r.deviceId) + '</td><td class="num">' + num(r.mcpCalls) +
          '</td><td class="num">' + num(r.sqlCount) + '</td><td class="num">' + num(r.durationMs) + " ms</td><td class=\\"dim\\">" + ago(r.startedAt) + "</td></tr>";
      }),
      "No automation runs reported yet"
    );
  }

  function eventsFeed(events) {
    if (!events.length) return '<div class="empty">No webhook events yet</div>';
    return '<div class="feed">' + events.map(function (e) {
      return '<div class="item"><div class="row1"><span class="mono">#' + esc(e.seq) + "</span><strong>" + esc(e.topic) + "</strong>" +
        '<span class="muted">' + esc(e.source) + "</span>" +
        (e.doneAt ? '<span class="badge ok">done ' + ago(e.doneAt) + "</span>" : '<span class="badge warn">waiting for Helm</span>') +
        (e.dedupeKey ? '<span class="muted mono">dedupe ' + esc(e.dedupeKey) + "</span>" : "") +
        '<span class="spacer"></span><span class="muted">' + ago(e.receivedAt) + "</span></div>" +
        "<details><summary>Payload</summary><pre>" + esc(JSON.stringify(e.payload, null, 2)) + "</pre></details></div>";
    }).join("") + "</div>";
  }

  function chips(list, emptyMsg) {
    if (!list || !list.length) return '<span class="muted">' + esc(emptyMsg) + "</span>";
    return list.map(function (p) { return '<span class="chip">' + esc(p) + "</span>"; }).join("");
  }

  /** What is shown once: an invite link, or a key the person made for a device of their own. */
  function revealBannerHtml() {
    var r = state.reveal;
    if (!r) return "";
    return '<div class="reveal" id="reveal"><h4>' + esc(r.title) + "</h4>" + (r.text ? '<div class="muted" style="margin-bottom:6px">' + esc(r.text) + "</div>" : "") +
      copyLine(r.invite ? "Invite link" : "API key", r.invite ? r.invite.url : r.key) +
      '<div style="margin-top:8px"><button type="button" class="btn small" data-act="dismiss-reveal">Done</button></div></div>';
  }
  function until(iso) { return new Date(iso).toLocaleString(); }
  function revealInvite(email, res, before) {
    state.reveal = {
      invite: res.invite, title: "Send this link to " + email,
      text: (before ? before + " " : "") + "It works once, until " + until(res.invite.expiresAt) + ", and signs in whoever opens it. Send it to that person only." +
        (res.containerError ? " Their cloud container has not stopped yet, the Hub keeps trying: " + res.containerError : ""),
    };
  }

  /** Scope is "me", or "admin" for somebody else's device, which an admin can only sign out. */
  function renderKeyRow(k, scope) {
    if (scope === "me" && devices.renameOpen[k.id]) {
      return '<div class="usr-key-row">' +
        '<form class="usr-key-rename" data-rename-key="' + esc(k.id) + '">' +
          '<input class="field" name="label" maxlength="80" value="' + esc(k.label || "") + '" placeholder="Name of the device" required>' +
          '<button type="submit" class="btn primary small">Save</button>' +
          '<button type="button" class="btn small ghost" data-act="key-rename-cancel" data-key="' + esc(k.id) + '">Cancel</button>' +
        "</form></div>";
    }
    return '<div class="usr-key-row" title="' + esc("Key " + k.prefix + "…, made " + until(k.createdAt)) + '">' +
      '<span class="usr-key-lbl">' + (k.label ? esc(k.label) : '<span class="muted">unnamed</span>') +
        (k.kind === "cloud" ? ' <span class="badge">cloud container</span>' : "") + (k.current ? ' <span class="badge ok">this one</span>' : "") + "</span>" +
      '<span class="muted">' + (k.lastUsedAt ? "used " + ago(k.lastUsedAt) : "never used") + "</span>" +
      '<span class="usr-key-actions">' +
        (scope === "me" && k.kind !== "cloud" ? '<button type="button" class="btn small ghost" data-act="key-rename-open" data-key="' + esc(k.id) + '">Rename</button>' : "") +
        '<button type="button" class="btn small danger ghost" data-act="revoke" data-key="' + esc(k.id) + '" data-name="' + esc(k.label) + '" data-key-scope="' + esc(scope) + '"' + (k.kind !== "cloud" && k.lastUsedAt && Date.now() - Date.parse(k.lastUsedAt) < 7 * 86400000 ? ' data-used="' + esc(ago(k.lastUsedAt)) + '"' : "") + '>Sign out</button>' +
      "</span></div>";
  }

  function renderDevicesCard() {
    var list = devices.list || [];
    return card("Your devices", list.length, '<div class="body">' +
      (list.length ? '<div class="usr-keys-list">' + list.map(function (k) { return renderKeyRow(k, "me"); }).join("") + "</div>" : "") +
      (devices.addOpen
        ? '<form class="usr-key-form" id="create-key"><input class="field" name="label" maxlength="80" placeholder="Name of the device or tool" required>' +
          (devices.addErr ? '<div class="usr-key-err">' + esc(devices.addErr) + "</div>" : "") +
          '<div class="form-row"><button type="submit" class="btn primary small">Make the key</button><button type="button" class="btn small ghost" data-act="key-form-toggle">Cancel</button></div></form>'
        : '<div class="form-row"><button type="button" class="btn small primary" data-act="device-invite">Add a device</button>' +
          '<button type="button" class="btn small ghost" data-act="key-form-toggle">Make a key for a tool or a phone</button></div>') + "</div>");
  }

  function paintDevices() {
    var host = document.getElementById("devices-root");
    if (host && devices.list) host.innerHTML = renderDevicesCard();
    else render();
  }

  function auditTable(entries, withUser) {
    return table([{ label: "When" }, { label: "Who" }, { label: "What" }].concat(withUser ? [{ label: "Account" }] : []), entries.map(function (e) {
      return '<tr><td class="dim" style="white-space:nowrap" title="' + esc(until(e.at)) + '">' + ago(e.at) + "</td><td>" + esc(e.actor) + "</td><td>" + esc(e.action) +
        (e.detail ? '<div class="muted">' + esc(e.detail) + "</div>" : "") + "</td>" + (withUser ? "<td>" + esc(e.user || "") + "</td>" : "") + "</tr>";
    }), "Nothing yet");
  }

  async function viewAccount() {
    var res = await Promise.all([api("GET", "/api/me/keys"), api("GET", "/api/me/audit"), api("GET", "/api/me")]);
    devices.list = res[0].keys;
    return revealBannerHtml() + '<div id="devices-root">' + renderDevicesCard() + '</div><div style="height:14px"></div>' +
      card("What was done to your account", null, auditTable(res[1].entries, false)) + '<div style="height:14px"></div>' +
      card("Your endpoints", null, '<div class="body">' + copyLine("Personal automations repo", res[2].gitUserRepoUrl) + copyLine("Shared automations repo", res[2].gitOrgRepoUrl) + "</div>");
  }

  async function viewAudit() {
    return card("Audit log", null, auditTable((await api("GET", "/api/admin/audit?limit=500")).entries, true));
  }

  async function viewOverview() {
    if (state.session.isAdmin) {
      var o = await api("GET", "/api/admin/overview");
      var html = '<div class="grid kpis">' +
        kpi("Users", num(o.users.active), num(o.users.admins) + " admin · " + num(o.users.disabled) + " disabled") +
        kpi("Automation runs · 7d", num(o.runs.last7d), num(o.runs.last24h) + " in 24h · " + num(o.automations.activeLast7d) + " automations") +
        kpi("N+1 warnings · 7d", num(o.nPlusOneWarnings), num(o.runs.nPlusOneRunsLast7d) + " runs affected", o.nPlusOneWarnings ? "warn" : "") +
        kpi("Open issues", num(o.openIssues), num(o.issues.acknowledged) + " acknowledged", o.openIssues ? "danger" : "") +
        kpi("Token spend · month", usd(o.usage.totals.estimatedCostUsd), num(o.usage.totals.inputTokens + o.usage.totals.outputTokens) + " tokens · " + num(o.usage.totals.requests) + " req") +
        kpi("Waiting events", num(o.events.waiting), "webhook deliveries that no Helm has taken yet") +
        "</div>";
      html += '<div class="grid two">' +
        card("Spend by user", null, table([{ label: "User" }, { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Est. cost", num: true }],
          o.usage.byUser.map(function (r) { return "<tr><td>" + esc(r.userName) + '</td><td class="num">' + num(r.requests) + '</td><td class="num">' + num(r.inputTokens + r.outputTokens) + '</td><td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>"; }), "No usage yet")) +
        card("Spend by provider", null, table([{ label: "Provider" }, { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Est. cost", num: true }],
          o.usage.byProvider.map(function (r) { return "<tr><td>" + esc(r.provider) + '</td><td class="num">' + num(r.requests) + '</td><td class="num">' + num(r.inputTokens + r.outputTokens) + '</td><td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>"; }), "No usage yet")) +
        "</div><div style=\\"height:14px\\"></div>";
      html += '<div class="grid">' + card("Recent runs", o.runs.recent.length, runsTable(o.runs.recent.slice(0, 8))) + "</div>";
      html += '<div style="height:14px"></div>' + card("Org endpoints", null, '<div class="body">' + copyLine("Shared automations repo", o.gitOrgRepoUrl) + "</div>");
      return html;
    }
    var meRes = await Promise.all([
      api("GET", "/api/me"),
      api("GET", "/api/usage"),
      api("GET", "/api/telemetry/runs?limit=10"),
    ]);
    var me = meRes[0];
    var myUsage = meRes[1];
    var runs = meRes[2];
    var limit = me.monthlyTokenLimit;
    var used = myUsage.quota ? myUsage.quota.usedThisMonth : 0;
    var lim = me.budget || me.limits || null;
    var w5 = lim && lim.window5h ? lim.window5h : null;
    var w7 = lim && lim.windowWeekly ? lim.windowWeekly : null;
    var budgetKpis = "";
    if (w5 && w5.limitUsd != null) {
      budgetKpis += kpi("5h USD budget", usd(w5.spentUsd || 0), "of " + usd(w5.limitUsd) + (w5.resetAt ? " · resets in " + resetIn(w5.resetAt) : ""), w5.spentUsd >= w5.limitUsd ? "danger" : w5.spentUsd >= w5.limitUsd * 0.8 ? "warn" : "");
    }
    if (w7 && w7.limitUsd != null) {
      budgetKpis += kpi("7d USD budget", usd(w7.spentUsd || 0), "of " + usd(w7.limitUsd) + (w7.resetAt ? " · resets in " + resetIn(w7.resetAt) : ""), w7.spentUsd >= w7.limitUsd ? "danger" : w7.spentUsd >= w7.limitUsd * 0.8 ? "warn" : "");
    }
    return '<div class="grid kpis">' +
      kpi("Tokens · month", num(used), limit != null ? "of " + num(limit) + " limit" : "no limit", limit != null && used >= limit ? "danger" : "") +
      kpi("Est. spend · month", usd(myUsage.totals.estimatedCostUsd), num(myUsage.totals.requests) + " requests") +
      budgetKpis +
      kpi("Recent runs", num(runs.runs.length), "") +
      kpi("Providers", me.allowedProviders.length ? esc(me.allowedProviders.join(", ")) : "all", "allowed") +
      "</div>" + card("Recent runs", runs.runs.length, runsTable(runs.runs));
  }

  // ---- Built-in Providers & OAuth Accounts ----------------------------------

  var PROVIDER_META = {
    claude: { label: "Claude", badge: "accent", protocol: "anthropic", sub: true, placeholder: "claude" },
    codex: { label: "Codex", badge: "ok", protocol: "openai-responses", sub: true, placeholder: "codex" },
    antigravity: { label: "Antigravity", badge: "warn", protocol: "gemini", sub: true, placeholder: "antigravity" },
    openai_compatible: { label: "OpenAI-Compatible", badge: "", protocol: "openai", sub: false, placeholder: "openrouter" },
  };
  function provMeta(type) { return PROVIDER_META[type] || { label: String(type || "Provider"), badge: "", protocol: "openai", sub: false, placeholder: "provider" }; }
  function provOrigin() { try { return location.origin && location.origin !== "null" ? location.origin : ""; } catch (e) { return ""; } }
  function provEndpoint(p) { return p.endpointUrl || (provOrigin() + "/p/" + p.slug); }
  function provCliHint(p) {
    if (p.type === "claude") return "helm hub setup claude --provider " + p.slug;
    if (p.type === "codex") return "helm hub setup codex --provider " + p.slug;
    if (p.type === "antigravity") return "helm hub setup antigravity --provider " + p.slug;
    return "OPENAI_BASE_URL=" + provEndpoint(p) + "/v1 OPENAI_API_KEY=<your-hub-key>";
  }
  function quotaBarColor(pctVal, inverted) {
    if (inverted) return pctVal <= 0 ? "var(--danger)" : pctVal <= 20 ? "var(--warn)" : "var(--ok)";
    return pctVal >= 100 ? "var(--danger)" : pctVal >= 80 ? "var(--warn)" : "var(--ok)";
  }
  function renderQuotaBars(quota, providerType) {
    if (!quota) return '<div class="muted" style="font-size:12px">No quota snapshot yet — click Refresh stats to poll live utilization.</div>';
    var html = "";
    var wins = Array.isArray(quota.windows) ? quota.windows : [];
    if (wins.length) {
      html += '<div class="prov-quotas">' + wins.map(function (w) {
        var isAntigravity = providerType === "antigravity" && w.remainingPercent != null;
        var pctVal = isAntigravity
          ? Number(w.remainingPercent)
          : (w.usedPercent != null ? Number(w.usedPercent) : (w.remainingPercent != null ? Math.max(0, 100 - Number(w.remainingPercent)) : 0));
        var clamped = Math.min(100, Math.max(0, Math.round(pctVal)));
        var barW = Math.max(clamped > 0 ? 2 : 0, clamped);
        var valText = isAntigravity ? clamped + "% left" : clamped + "% used";
        var reset = resetIn(w.resetAt);
        return '<div class="prov-qbar">' +
          '<div class="prov-qbar-top"><span>' + esc(w.label || w.name) + '</span><span class="prov-qbar-val">' + esc(valText) + "</span></div>" +
          '<div class="u-bar"><span style="width:' + barW + "%;background:" + quotaBarColor(pctVal, isAntigravity) + '"></span></div>' +
          '<div class="muted" style="font-size:11px">' + (reset ? "resets in " + esc(reset) : (w.status ? esc(w.status) : "&nbsp;")) + "</div></div>";
      }).join("") + "</div>";
    }
    var meta = [];
    if (quota.credits) {
      if (quota.credits.unlimited) meta.push("Credits: unlimited");
      else if (quota.credits.balance != null) meta.push("Credits: " + esc(quota.credits.balance));
    }
    if (quota.extraUsage && quota.extraUsage.enabled) {
      meta.push("Extra usage: enabled" + (quota.extraUsage.utilization != null ? " (" + Math.round(quota.extraUsage.utilization) + "%)" : ""));
    }
    if (quota.fetchedAt) meta.push("polled " + ago(quota.fetchedAt) + (quota.source ? " via " + esc(quota.source) : ""));
    if (meta.length) html += '<div class="prov-qmeta">' + meta.join(" · ") + "</div>";
    if (quota.error) html += '<div class="prov-acct-err">Quota error: ' + esc(quota.error) + "</div>";
    return html;
  }
  function takesKeys(type) { return type === "claude" || type === "codex"; }
  function firstKindOptions(kind) {
    return '<option value="subscription"' + (kind === "api_key" ? "" : " selected") + '>Subscriptions first</option><option value="api_key"' + (kind === "api_key" ? " selected" : "") + ">API keys first</option>";
  }
  function accessOptions(access) {
    return [["any", "Subscriptions and API keys"], ["subscription", "Subscriptions only"], ["api_key", "API keys only"]].map(function (o) {
      return '<option value="' + o[0] + '"' + ((access || "any") === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
    }).join("");
  }
  function renderKeyForm(p) {
    return '<form class="prov-foot" data-add-key="' + esc(p.id) + '">' +
      '<input class="field" name="apiKey" type="password" autocomplete="off" required placeholder="' + (p.type === "claude" ? "Anthropic API key (sk-ant-api...)" : "OpenAI API key (sk-...)") + '">' +
      '<input class="field" style="flex:0 1 200px" name="label" maxlength="120" placeholder="Name (optional)">' +
      '<button type="submit" class="btn small">Add API key</button>' +
      '<span class="muted" style="font-size:12px">The key is not shown again.</span></form>';
  }
  function renderAccountRow(p, a) {
    var isKey = a.kind === "api_key";
    var nowMs = Date.now();
    var inCooldown = a.cooldownUntil && Date.parse(a.cooldownUntil) > nowMs;
    var statusHtml = a.disabled
      ? '<span class="badge danger">disabled</span>'
      : inCooldown
        ? '<span class="badge warn">cooldown · ' + esc(resetIn(a.cooldownUntil, nowMs) || "active") + "</span>"
        : a.lastError
          ? '<span class="badge danger">error</span>'
          : '<span class="badge ok">active</span>';
    var plan = a.planType || (a.quota && a.quota.planType) || "";
    var title = a.label || a.email || a.id;
    return '<div class="prov-acct">' +
      '<div class="prov-acct-head">' +
        '<strong>' + esc(title) + "</strong>" +
        (a.email && a.email !== title ? '<span class="muted">' + esc(a.email) + "</span>" : "") +
        (isKey ? '<span class="badge">API key</span>' : "") +
        (plan ? '<span class="badge accent">' + esc(plan) + "</span>" : "") +
        (a.projectId ? '<span class="mono muted" title="Cloud project">proj: ' + esc(a.projectId) + "</span>" : "") +
        statusHtml +
        '<span class="spacer"></span>' +
        '<div class="prov-acct-actions">' +
          (inCooldown ? '<button type="button" class="btn small" data-act="acct-clear-cooldown" data-prov="' + esc(p.id) + '" data-acct="' + esc(a.id) + '">Clear cooldown</button>' : "") +
          (isKey ? "" : '<button type="button" class="btn small" data-act="acct-refresh" data-prov="' + esc(p.id) + '" data-acct="' + esc(a.id) + '">Refresh token</button>') +
          '<button type="button" class="btn small" data-act="acct-toggle" data-prov="' + esc(p.id) + '" data-acct="' + esc(a.id) + '" data-disabled="' + (a.disabled ? "1" : "0") + '">' + (a.disabled ? "Enable" : "Disable") + "</button>" +
          '<button type="button" class="btn small danger" data-act="acct-delete" data-prov="' + esc(p.id) + '" data-acct="' + esc(a.id) + '">Delete</button>' +
        "</div></div>" +
      (a.lastError ? '<div class="prov-acct-err">' + esc(a.lastError) + "</div>" : "") +
      (isKey ? "" : renderQuotaBars(a.quota, p.type)) +
      (a.lastUsedAt || a.quotaUpdatedAt ? '<div class="prov-qmeta">' +
        (a.lastUsedAt ? "Last used " + ago(a.lastUsedAt) : "") +
        (a.lastUsedAt && a.quotaUpdatedAt ? " · " : "") +
        (a.quotaUpdatedAt ? "Quota updated " + ago(a.quotaUpdatedAt) : "") + "</div>" : "") +
      "</div>";
  }
  function renderOAuthPanel(p) {
    var m = provMeta(p.type);
    var sess = prov.oauth[p.id];
    var cliAuth = "helm hub auth " + p.slug;
    if (!sess) {
      return '<div class="prov-foot">' +
        '<button type="button" class="btn primary small" data-act="oauth-start" data-prov="' + esc(p.id) + '" data-type="' + esc(p.type) + '">Connect OAuth Account</button>' +
        '<span class="muted" style="font-size:12px">Or automate locally: <code class="mono">' + esc(cliAuth) + '</code></span>' +
        '<button type="button" class="btn small ghost" data-copy="' + esc(cliAuth) + '">Copy CLI</button></div>';
    }
    return '<div class="prov-oauth" data-oauth-panel="' + esc(p.id) + '">' +
      '<h4>Connect ' + esc(m.label) + ' OAuth Account <span class="spacer"></span><button type="button" class="btn small ghost" data-act="oauth-cancel" data-prov="' + esc(p.id) + '">Cancel</button></h4>' +
      '<div class="prov-oauth-step"><div><strong>1. Sign in with your ' + esc(m.label) + ' subscription:</strong></div>' +
        '<div class="form-row"><a class="btn primary small" href="' + esc(sess.authorizeUrl) + '" target="_blank" rel="noopener noreferrer">Open ' + esc(m.label) + " Sign-In ↗</a>" +
        '<button type="button" class="btn small" data-copy="' + esc(sess.authorizeUrl) + '">Copy authorize URL</button></div></div>' +
      '<div class="prov-oauth-step"><div><strong>2. Paste the callback redirect URL (or <code>code#state</code>):</strong> After signing in, your browser redirects to <span class="mono">' + esc(sess.redirectUri || ("http://localhost:" + (sess.callbackPort || "") + (sess.callbackPath || "/callback"))) + '</span> (a connection-refused page is expected on remote hubs). Copy the full URL from your browser address bar and paste it below.</div>' +
        '<div class="form-row">' +
          '<input class="field" data-oauth-callback="' + esc(p.id) + '" placeholder="Paste http://localhost:.../callback?code=...&state=... or code#state" value="' + esc(sess.callbackInput || "") + '">' +
          '<input class="field" style="flex:0 1 180px" data-oauth-label="' + esc(p.id) + '" placeholder="Account label (optional)" value="' + esc(sess.label || "") + '">' +
          '<button type="button" class="btn primary" data-act="oauth-complete" data-prov="' + esc(p.id) + '"' + (sess.busy ? " disabled" : "") + ">" + (sess.busy ? "Completing…" : "Complete OAuth") + "</button>" +
        "</div>" +
        (sess.error ? '<div class="err" style="margin-top:0">' + esc(sess.error) + "</div>" : "") +
      "</div>" +
      '<div class="prov-oauth-tip"><span>Tip: run</span><code>' + esc(cliAuth) + '</code><span>locally to capture the localhost callback automatically.</span><button type="button" class="btn small ghost" data-copy="' + esc(cliAuth) + '">Copy</button></div>' +
      "</div>";
  }
  function renderProviderEditForm(p) {
    var cfg = p.configSummary || {};
    var models = (p.models || cfg.models || []).join(", ");
    var inner = '<div class="form-row">' +
      '<input class="field" name="name" placeholder="Display name" value="' + esc(p.name) + '" required>' +
      (p.type === "antigravity"
        ? '<select class="field" name="clientVariant" style="flex:0 1 200px"><option value="consumer"' + ((cfg.clientVariant || "consumer") === "consumer" ? " selected" : "") + '>Consumer (default)</option><option value="unified"' + (cfg.clientVariant === "unified" ? " selected" : "") + ">Unified / Enterprise</option></select>"
        : "") +
      "</div>";
    if (p.type === "antigravity") {
      inner += '<div class="form-row">' +
        '<input class="field" name="oauthClientId" placeholder="Custom OAuth client ID (optional — uses built-in default)" value="' + esc(cfg.oauthClientId || "") + '">' +
        '<input class="field" name="oauthClientSecret" type="password" autocomplete="off" placeholder="' + (cfg.hasOAuthClientSecret ? "Custom OAuth secret configured (leave blank to keep)" : "Custom OAuth client secret (optional)") + '">' +
        "</div>";
    }
    if (takesKeys(p.type)) {
      inner += '<div class="form-row"><select class="field" name="firstKind" aria-label="Which accounts are used first" style="flex:0 1 240px">' + firstKindOptions(cfg.firstKind) + "</select>" +
        '<span class="muted" style="font-size:12px">The other kind takes over when none of these is left.</span></div>';
    }
    if (p.type === "openai_compatible") {
      inner += '<div class="form-row">' +
        '<input class="field" name="baseUrl" type="url" placeholder="https://api.example.com/v1" value="' + esc(cfg.baseUrl || "") + '" required>' +
        '<input class="field" name="apiKey" type="password" autocomplete="off" placeholder="' + (cfg.hasApiKey ? "API key configured (leave blank to keep)" : "Upstream API key") + '">' +
        '<input class="field" name="models" placeholder="Models (comma-separated, optional)" value="' + esc(models) + '">' +
        "</div>";
    }
    return '<form class="prov-edit" data-edit-provider="' + esc(p.id) + '" data-edit-type="' + esc(p.type) + '">' +
      '<div style="font-size:12px;color:var(--text-2);font-weight:600">Edit provider settings</div>' + inner +
      '<div class="form-row"><button type="submit" class="btn primary small">Save changes</button>' +
      '<button type="button" class="btn small ghost" data-act="prov-edit-toggle" data-prov="' + esc(p.id) + '">Cancel</button></div></form>';
  }
  function mergedProviderAccounts(p) {
    var base = Array.isArray(p.accounts) ? p.accounts : [];
    var fresh = prov.statsById[p.id];
    if (!fresh || !Array.isArray(fresh)) return base;
    var byId = {};
    fresh.forEach(function (a) { byId[a.id] = a; });
    return base.map(function (a) { return byId[a.id] ? Object.assign({}, a, byId[a.id]) : a; });
  }
  function renderProviderCard(p) {
    var m = provMeta(p.type);
    var cfg = p.configSummary || {};
    var endpoint = provEndpoint(p);
    var accounts = mergedProviderAccounts(p);
    var statsBusy = !!prov.loadingStats[p.id];
    var head = '<h3>' +
      '<span class="badge ' + m.badge + '">' + esc(m.label) + "</span>" +
      '<span>' + esc(p.name) + "</span>" +
      '<span class="mono muted">/p/' + esc(p.slug) + "</span>" +
      '<span class="badge">' + esc(p.protocol || m.protocol) + "</span>" +
      '<span class="badge ' + (p.enabled ? "ok" : "danger") + '">' + (p.enabled ? "enabled" : "disabled") + "</span>" +
      '<span class="spacer"></span>' +
      '<div class="prov-card-actions">' +
        (m.sub ? '<button type="button" class="btn small" data-act="prov-stats-refresh" data-prov="' + esc(p.id) + '"' + (statsBusy ? " disabled" : "") + ">" + (statsBusy ? "Refreshing…" : "Refresh stats") + "</button>" : "") +
        '<button type="button" class="btn small" data-act="prov-edit-toggle" data-prov="' + esc(p.id) + '">' + (prov.editOpen[p.id] ? "Close edit" : "Edit") + "</button>" +
        '<button type="button" class="btn small" data-act="prov-toggle" data-prov="' + esc(p.id) + '" data-enabled="' + (p.enabled ? "1" : "0") + '">' + (p.enabled ? "Disable" : "Enable") + "</button>" +
        '<button type="button" class="btn small danger" data-act="prov-delete" data-prov="' + esc(p.id) + '" data-slug="' + esc(p.slug) + '">Delete</button>' +
      "</div></h3>";
    var body = '<div class="body">' +
      '<div class="prov-endpoint">' +
        copyLine("Explicit Endpoint URL", endpoint) +
        copyLine("Quick CLI setup", provCliHint(p)) +
      "</div>";
    if (prov.editOpen[p.id]) body += renderProviderEditForm(p);
    if (p.type === "openai_compatible") {
      var modelList = p.models || cfg.models || [];
      body += '<div class="prov-config">' +
        '<div><span class="muted">Upstream URL: </span><span class="mono">' + esc(cfg.baseUrl || "—") + "</span></div>" +
        '<div>' + (cfg.hasApiKey ? '<span class="badge ok">API key configured</span>' : '<span class="badge warn">API key not set</span>') + "</div>" +
        '<div><span class="muted">Models: </span>' + (modelList.length ? chips(modelList, "all upstream models") : '<span class="muted">all upstream models</span>') + "</div>" +
      "</div>";
    } else {
      body += '<div class="form-row" style="justify-content:space-between;margin-bottom:4px">' +
        '<div style="font-size:12.5px;color:var(--text-2)"><strong>' + (takesKeys(p.type) ? "Accounts" : "Subscription accounts") + '</strong> · ' +
          num(p.activeAccountCount != null ? p.activeAccountCount : accounts.filter(function (a) { return !a.disabled; }).length) + " active of " + num(accounts.length) +
          (takesKeys(p.type) ? " · " + (cfg.firstKind === "api_key" ? "API keys first" : "subscriptions first") : "") +
          (p.type === "antigravity" && cfg.clientVariant ? ' · <span class="badge">' + esc(cfg.clientVariant) + "</span>" : "") +
          (p.type === "antigravity" && cfg.hasOAuthClientSecret ? ' · <span class="badge ok">OAuth client configured</span>' : "") +
        "</div></div>";
      body += accounts.length
        ? '<div class="prov-accts">' + accounts.map(function (a) { return renderAccountRow(p, a); }).join("") + "</div>"
        : '<div class="empty" style="padding:16px">No accounts yet. Connect one below to start routing through /p/' + esc(p.slug) + ".</div>";
      body += renderOAuthPanel(p) + (takesKeys(p.type) ? renderKeyForm(p) : "");
    }
    body += "</div>";
    return '<div class="card prov-card" data-provider-id="' + esc(p.id) + '">' + head + body + "</div>";
  }
  function renderAddProviderCard() {
    var t = prov.addType || "claude";
    var m = provMeta(t);
    var previewSlug = (prov.addSlug || m.placeholder || "my-provider").trim() || "<slug>";
    var previewUrl = provOrigin() + "/p/" + previewSlug;
    return card("Add Provider", null, '<div class="body"><form id="create-provider" class="prov-form">' +
      '<div class="form-row">' +
        '<select class="field" name="type" data-prov-type-select="1" style="flex:0 1 240px">' +
          '<option value="claude"' + (t === "claude" ? " selected" : "") + '>Claude (Anthropic subscriptions and API keys)</option>' +
          '<option value="codex"' + (t === "codex" ? " selected" : "") + '>Codex (OpenAI subscriptions and API keys)</option>' +
          '<option value="antigravity"' + (t === "antigravity" ? " selected" : "") + '>Antigravity (Google / Gemini subscription)</option>' +
          '<option value="openai_compatible"' + (t === "openai_compatible" ? " selected" : "") + '>OpenAI-Compatible (API key + base URL)</option>' +
        "</select>" +
        '<input class="field" name="slug" data-prov-slug-input="1" pattern="[a-z0-9][a-z0-9_-]{0,63}" placeholder="URL slug (e.g. ' + esc(m.placeholder) + ')" value="' + esc(prov.addSlug || "") + '" required>' +
        '<input class="field" name="name" placeholder="Display name (e.g. Team ' + esc(m.label) + ')">' +
        '<button class="btn primary" type="submit">Add provider</button>' +
      "</div>" +
      '<div class="prov-preview"><span>Explicit Endpoint URL preview:</span><code id="prov-slug-preview">' + esc(previewUrl) + "</code></div>" +
      '<div class="prov-cond' + (t === "openai_compatible" ? "" : " hidden") + '" data-prov-cond="openai_compatible">' +
        '<input class="field" name="baseUrl" type="url" placeholder="Upstream Base URL (e.g. https://openrouter.ai/api/v1)">' +
        '<input class="field" name="apiKey" type="password" autocomplete="off" placeholder="Upstream API key (sk-...)">' +
        '<input class="field" name="models" placeholder="Allowed/advertised models (comma-separated, optional)">' +
      "</div>" +
      '<div class="prov-cond' + (t === "antigravity" ? "" : " hidden") + '" data-prov-cond="antigravity">' +
        '<select class="field" name="clientVariant" style="flex:0 1 200px"><option value="consumer">Consumer (default)</option><option value="unified">Unified / Enterprise</option></select>' +
        '<input class="field" name="oauthClientId" placeholder="Custom OAuth client ID (optional — uses built-in default)">' +
        '<input class="field" name="oauthClientSecret" type="password" autocomplete="off" placeholder="Custom OAuth client secret (optional)">' +
      "</div>" +
      "</form></div>");
  }
  function renderProvidersHtml(items) {
    var totalProviders = items.length;
    var enabledProviders = items.filter(function (p) { return p.enabled; }).length;
    var totalAccts = items.reduce(function (s, p) { return s + (p.accountCount != null ? p.accountCount : (p.accounts || []).length); }, 0);
    var activeAccts = items.reduce(function (s, p) { return s + (p.activeAccountCount != null ? p.activeAccountCount : (p.accounts || []).filter(function (a) { return !a.disabled; }).length); }, 0);
    var html = '<div class="grid kpis">' +
      kpi("Configured providers", num(enabledProviders) + ' <span class="muted" style="font-size:15px">/ ' + num(totalProviders) + "</span>", "enabled on /p/<slug>") +
      kpi("Accounts", num(activeAccts) + ' <span class="muted" style="font-size:15px">/ ' + num(totalAccts) + "</span>", "active in all providers") +
      "</div>";
    html += '<div class="prov-banner">' +
      '<span>Each provider exposes an explicit URL <code>' + esc(provOrigin()) + '/p/&lt;slug&gt;</code> so coding CLIs and SDKs target the exact provider directly.</span>' +
      '<span class="spacer"></span>' +
      '<button type="button" class="btn small" data-act="prov-stats-all"' + (prov.loadingAllStats ? " disabled" : "") + ">" + (prov.loadingAllStats ? "Refreshing all stats…" : "Refresh all stats") + "</button>" +
      "</div>";
    html += renderAddProviderCard() + '<div style="height:14px"></div>';
    html += items.length
      ? '<div class="prov-list">' + items.map(renderProviderCard).join("") + "</div>"
      : card("Configured providers", 0, '<div class="empty">No built-in providers yet — add Claude, Codex, Antigravity, or an OpenAI-compatible provider above.</div>');
    return html;
  }
  function paintProviders() {
    var host = document.getElementById("providers-root");
    if (host && prov.items) host.innerHTML = renderProvidersHtml(prov.items);
  }
  async function viewProviders() {
    var res = await api("GET", "/api/admin/providers");
    prov.statsById = {};
    prov.items = Array.isArray(res.items) ? res.items : [];
    return '<div id="providers-root">' + renderProvidersHtml(prov.items) + "</div>";
  }

  function usdCap(n) {
    var v = Number(n);
    return isFinite(v) && Math.floor(v) === v ? "$" + v.toLocaleString() : usd(v);
  }
  function formatUserLimitsSummary(u) {
    var parts = [];
    if (u.limit5hUsd != null) parts.push(usdCap(u.limit5hUsd) + " / 5h");
    if (u.limitWeeklyUsd != null) parts.push(usdCap(u.limitWeeklyUsd) + " / 7d");
    if (u.limitMonthlyUsd != null) parts.push(usdCap(u.limitMonthlyUsd) + " / mo");
    if (u.monthlyTokenLimit != null) parts.push(HU.compact(u.monthlyTokenLimit) + " tok / mo");
    return parts.length ? parts.join(" · ") : "No limits";
  }

  function renderUsersHtml(users, people) {
    var ui = { esc: esc, usd: usd, ago: ago, num: num, kpi: kpi };
    var activity = {};
    people.forEach(function (p) { activity[p.userId] = p; });
    var html = revealBannerHtml() + HelmPeople.kpis(people, ui);
    html += card("Invite someone", null, '<div class="body"><form id="create-user" class="usr-create-grid">' +
      '<div class="form-row">' +
        '<input class="field" name="email" type="email" placeholder="Work email" aria-label="Work email" required>' +
        '<input class="field" name="name" placeholder="Name" aria-label="Name" maxlength="120">' +
        '<select class="field" name="role" style="flex:0 0 120px"><option value="member">member</option><option value="admin">admin</option></select>' +
        '<input class="field" name="providers" placeholder="Allowed providers (comma, blank = all)">' +
        '<select class="field" name="accountAccess" aria-label="Accounts this user may use" style="flex:0 1 210px">' + accessOptions() + "</select>" +
      "</div>" +
      '<div class="usr-create-label">Optional USD &amp; token budgets (blank = unlimited)</div>' +
      '<div class="form-row">' +
        '<input class="field" name="limit5hUsd" type="number" min="0" step="0.01" placeholder="5h USD Limit ($)">' +
        '<input class="field" name="limitWeeklyUsd" type="number" min="0" step="0.01" placeholder="Weekly (7d) USD Limit ($)">' +
        '<input class="field" name="limitMonthlyUsd" type="number" min="0" step="0.01" placeholder="Monthly USD Limit ($)">' +
        '<input class="field" name="limit" type="number" min="0" placeholder="Monthly token limit">' +
        '<button class="btn primary" type="submit">Make invite link</button>' +
      "</div></form></div>");
    html += '<div style="height:14px"></div>';
    html += card("People", users.length, table(
      [{ label: "Person" }, { label: "Role" }, { label: "Devices" }, { label: "USD & token limits" }, { label: "Tokens · month", num: true }, { label: "Est. cost", num: true }, { label: "" }],
      users.map(function (u) {
        var tokens = u.usage.inputTokens + u.usage.outputTokens;
        var summary = formatUserLimitsSummary(u);
        var keyList = u.keys.length
          ? '<div class="usr-keys-list">' + u.keys.map(function (k) { return renderKeyRow(k, "admin"); }).join("") + "</div>"
          : u.disabled ? "" : '<div class="muted">Nobody is signed in' + (u.invite && !u.invite.usedAt ? ". Invited until " + esc(until(u.invite.expiresAt)) : "") + "</div>";
        var btn = function (act, label, tone) { return '<button type="button" class="btn small ' + (tone || "") + '" data-act="' + act + '" data-user="' + esc(u.id) + '" data-email="' + esc(u.email) + '">' + label + "</button>"; };
        var gone = !u.disabled ? "" : '<div class="muted">' + (u.deleteAt ? "Everything is deleted on " + esc(until(u.deleteAt)) : "The data stays until you delete the account") + "</div>";
        return '<tr><td><div><strong>' + esc(u.name) + "</strong> " + (u.disabled ? '<span class="badge danger">disabled</span>' : "") + '</div><div class="muted">' + esc(u.email) + '</div><div class="mono muted">' + esc(u.id) + "</div>" + gone + (activity[u.id] ? HelmPeople.activity(activity[u.id], ui) : "") +
          (u.allowedProviders.length ? '<div class="muted">providers: ' + esc(u.allowedProviders.join(", ")) + "</div>" : "") + "</td>" +
          '<td><span class="badge ' + (u.role === "admin" ? "accent" : "") + '">' + esc(u.role) + "</span></td>" +
          "<td>" + keyList + "</td>" +
          '<td><div class="usr-limits-summary">' + esc(summary) + "</div>" +
            '<div class="usr-limits-grid">' +
              '<label class="usr-lim-field"><span>5h USD ($)</span><input class="field" type="number" min="0" step="0.01" data-limit-5h-for="' + esc(u.id) + '" value="' + esc(u.limit5hUsd == null ? "" : u.limit5hUsd) + '" placeholder="∞"></label>' +
              '<label class="usr-lim-field"><span>7d USD ($)</span><input class="field" type="number" min="0" step="0.01" data-limit-weekly-for="' + esc(u.id) + '" value="' + esc(u.limitWeeklyUsd == null ? "" : u.limitWeeklyUsd) + '" placeholder="∞"></label>' +
              '<label class="usr-lim-field"><span>Mo USD ($)</span><input class="field" type="number" min="0" step="0.01" data-limit-monthly-for="' + esc(u.id) + '" value="' + esc(u.limitMonthlyUsd == null ? "" : u.limitMonthlyUsd) + '" placeholder="∞"></label>' +
              '<label class="usr-lim-field"><span>Mo Tokens</span><input class="field" type="number" min="0" data-limit-for="' + esc(u.id) + '" value="' + esc(u.monthlyTokenLimit == null ? "" : u.monthlyTokenLimit) + '" placeholder="∞"></label>' +
            "</div>" +
            '<label class="usr-lim-field" style="margin-top:5px"><span>Allowed providers</span><input class="field" data-providers-for="' + esc(u.id) + '" value="' + esc((u.allowedProviders || []).join(", ")) + '" placeholder="all (comma-separated slugs)"></label>' +
            '<label class="usr-lim-field" style="margin-top:5px"><span>Accounts</span><select class="field" data-access-for="' + esc(u.id) + '">' + accessOptions(u.accountAccess) + "</select></label>" +
            '<div class="usr-limits-foot"><button type="button" class="btn small" data-act="save-limit" data-user="' + esc(u.id) + '">Save limits</button></div></td>' +
          '<td class="num">' + num(tokens) + '</td><td class="num">' + usd(u.usage.estimatedCostUsd) + "</td>" +
          '<td><div class="usr-key-actions" style="flex-wrap:wrap">' + (u.disabled
            ? btn("user-enable", "Enable") + btn("user-delete", "Delete now", "danger")
            : btn("user-reset", u.keys.length ? "Reset" : "New invite") + btn("user-disable", "Disable", "danger")) + "</div></td></tr>";
      }),
      "Nobody yet. Invite the first person above."
    )) + '<p class="muted">The Hub shows you when and how much, never what someone wrote.</p>';
    return html;
  }

  async function viewUsers() {
    var res = await Promise.all([api("GET", "/api/admin/users"), api("GET", "/api/admin/people")]);
    return renderUsersHtml(res[0].users, res[1].people);
  }

  // ---- Usage analytics (HelmUsage renders; this wires data + events) ---------

  function usageDaysForRange(r) { return r === "24h" ? 1 : r === "7d" ? 7 : r === "month" ? 31 : r === "all" ? 365 : 30; }
  function usageUi() {
    return {
      range: usage.range,
      filters: usage.filters,
      metric: usage.metric,
      isAdmin: !!state.session.isAdmin,
      overview: usage.overview,
      providerStats: usage.providerStats,
      me: usage.me,
    };
  }
  function usageQuery(extra) { return HU.buildQuery(usage.range, usage.filters, extra); }
  async function fetchUsage() {
    var reqs = [
      api("GET", "/api/usage/analytics" + usageQuery()),
      api("GET", "/api/usage/logs" + usageQuery({ limit: usage.pageSize, offset: usage.offset })),
    ];
    if (state.session.isAdmin) {
      reqs.push(api("GET", "/api/admin/usage/overview?days=" + usageDaysForRange(usage.range)).catch(function () { return null; }));
      reqs.push(api("GET", "/api/admin/providers/stats").catch(function () { return null; }));
    } else {
      reqs.push(api("GET", "/api/me").catch(function () { return null; }));
    }
    var res = await Promise.all(reqs);
    usage.data = res[0];
    usage.logs = res[1];
    if (state.session.isAdmin) {
      usage.overview = res[2];
      usage.providerStats = res[3];
      usage.me = null;
    } else {
      usage.me = res[2];
      usage.overview = null;
      usage.providerStats = null;
    }
  }
  async function refreshUsageQuotaStats() {
    toast("Refreshing subscription quotas…");
    try {
      usage.providerStats = await api("GET", "/api/admin/providers/stats?refresh=1");
      var host = document.getElementById("usage-root");
      if (host) {
        host.innerHTML = HU.render(usage.data, usage.logs, usageUi());
        paintUsageCharts();
      }
      toast("Subscription quotas updated");
    } catch (e) { toast(e.message); }
  }
  async function viewUsage() {
    await fetchUsage();
    return '<div id="usage-root">' + HU.render(usage.data, usage.logs, usageUi()) + "</div>";
  }
  function paintUsageCharts() {
    if (state.tab === "usage") HU.paintCharts(document.getElementById("usage-root"), usage.data, usageUi());
  }
  function syncUsageHash() {
    try { history.replaceState(null, "", HU.stateToHash(usage.range, usage.filters)); } catch (e) {}
  }
  /** Re-query with the current range / filters and repaint the tab in place (keeps scroll). */
  async function refreshUsage(resetPage) {
    if (resetPage) usage.offset = 0;
    syncUsageHash();
    var seq = ++usage.seq;
    try {
      await fetchUsage();
      if (seq !== usage.seq) return;
      var host = document.getElementById("usage-root");
      if (!host) return;
      HU.hideTip();
      host.innerHTML = HU.render(usage.data, usage.logs, usageUi());
      paintUsageCharts();
    } catch (e) {
      toast(e.message);
    }
  }
  async function pageUsageLogs(dir) {
    usage.offset = Math.max(0, usage.offset + dir * usage.pageSize);
    try {
      usage.logs = await api("GET", "/api/usage/logs" + usageQuery({ limit: usage.pageSize, offset: usage.offset }));
      var slot = document.getElementById("u-logs");
      if (slot) slot.innerHTML = HU.logsCard(usage.logs, usageUi());
    } catch (e) { toast(e.message); }
  }
  async function exportUsageCsv() {
    var rows = [], offset = 0, total = 0;
    toast("Preparing CSV…");
    try {
      do {
        var page = await api("GET", "/api/usage/logs" + usageQuery({ limit: 200, offset: offset }));
        total = page.total;
        rows = rows.concat(page.rows);
        offset += page.rows.length;
      } while (page.rows.length && offset < total && rows.length < 10000);
    } catch (e) { return toast(e.message); }
    var blob = new Blob([HU.logsCsv(rows)], { type: "text/csv;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "helm-hub-usage-" + usage.range + "-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast("Exported " + rows.length + " request" + (rows.length === 1 ? "" : "s") + (rows.length < total ? " (first " + rows.length + " of " + total + ")" : ""));
  }

  async function viewAutomations() {
    var html = "";
    if (state.session.isAdmin) {
      var o = await api("GET", "/api/admin/overview?limit=50");
      html += card("Automations · last 7 days", o.automations.summaries.length, table(
        [{ label: "Automation" }, { label: "Last status" }, { label: "Runs", num: true }, { label: "Errors", num: true }, { label: "N+1", num: true }, { label: "Avg duration", num: true }, { label: "Last run" }],
        o.automations.summaries.map(function (m) {
          return "<tr><td><div>" + esc(m.automationName) + '</div><div class="mono muted">' + esc(m.automationId) + "</div></td><td>" + statusBadge(m.lastStatus) +
            '</td><td class="num">' + num(m.runs) + '</td><td class="num">' + num(m.errors) + '</td><td class="num">' + (m.nPlusOneWarnings ? n1Badge(m.nPlusOneWarnings) : "0") +
            '</td><td class="num">' + num(m.avgDurationMs) + ' ms</td><td class="dim">' + ago(m.lastRunAt) + "</td></tr>";
        }),
        "No automations have reported runs"
      )) + '<div style="height:14px"></div>';
    }
    var runs = await api("GET", "/api/telemetry/runs?limit=100");
    return html + card("Recent runs", runs.runs.length, runsTable(runs.runs));
  }

  function webhookKindBadge(kind) {
    var tone = kind === "github" ? "accent" : kind === "slack" ? "ok" : "";
    return '<span class="badge ' + tone + '">' + esc(kind) + "</span>";
  }

  /** Stays, on every tab, until it is put away: the Hub can't show the secret again. */
  function webhookSecretHtml() {
    var r = state.webhookSecret;
    if (!r) return "";
    return '<div class="reveal" id="webhook-secret-reveal"><h4>' + esc(r.webhook.name) + "</h4>" + copyLine("Address", r.webhook.url) +
      '<p class="dim" style="margin:6px 0 4px;font-size:12.5px">The secret is shown only now. Paste it where the sender asks for it.</p>' + copyLine("Secret", r.secret) +
      '<div style="margin-top:8px"><button class="btn small" data-act="wh-secret-done">Done</button></div></div>';
  }

  function webhooksTable(list) {
    return table(
      [{ label: "Webhook" }, { label: "Address" }, { label: "Events" }, { label: "Status" }, { label: "" }],
      list.map(function (w) {
        var meta = [w.defaultTopic, w.linkKind && "link: " + w.linkKind, w.externalIdPath && "id: " + w.externalIdPath, w.signatureHeader && "header: " + w.signatureHeader].filter(Boolean);
        var data = '" data-wh="' + esc(w.id) + '" data-kind="' + esc(w.kind) + '" data-name="' + esc(w.name) + '"';
        return "<tr><td><strong>" + esc(w.name) + "</strong> " + webhookKindBadge(w.kind) + "</td>" +
          '<td><div class="copyline" style="margin:0"><code>' + esc(w.url) + '</code><button class="btn small" data-copy="' + esc(w.url) + '">Copy</button></div></td>' +
          '<td><span class="mono muted">' + esc(meta.join(" · ")) + "</span></td>" +
          "<td>" + (w.enabled ? '<span class="badge ok">on</span>' : '<span class="badge warn">paused</span>') + "</td>" +
          '<td><div class="form-row"><button class="btn small" data-act="wh-toggle' + data + ' data-enabled="' + (w.enabled ? "1" : "0") + '">' + (w.enabled ? "Pause" : "Resume") + "</button>" +
          '<button class="btn small" data-act="wh-secret' + data + '>New secret</button>' +
          '<button class="btn small danger" data-act="wh-delete' + data + '>Delete</button></div></td></tr>';
      }),
      "No webhooks yet"
    );
  }

  function webhookForm() {
    var kinds = [["github", "GitHub"], ["slack", "Slack"], ["generic", "Any other sender"]];
    return '<form id="create-webhook" class="prov-form"><div class="form-row">' +
      '<select class="field" name="kind" data-wh-kind-select="1">' + kinds.map(function (k) { return '<option value="' + k[0] + '"' + (wh.kind === k[0] ? " selected" : "") + ">" + k[1] + "</option>"; }).join("") + "</select>" +
      '<input class="field" name="name" value="' + esc(wh.name) + '" placeholder="Name" required>' +
      '<button class="btn primary" type="submit">Create</button></div>' +
      '<div class="prov-cond' + (wh.kind === "slack" ? "" : " hidden") + '" data-wh-cond="slack"><input class="field" name="slackSecret" type="password" autocomplete="off" placeholder="Slack’s signing secret, from Basic Information of your Slack app"></div>' +
      '<div class="prov-cond' + (wh.kind === "generic" ? "" : " hidden") + '" data-wh-cond="generic">' +
      '<input class="field" name="defaultTopic" value="' + esc(wh.defaultTopic || "") + '" placeholder="Topic (optional, e.g. linear.issue)">' +
      '<input class="field" name="linkKind" value="' + esc(wh.linkKind || "") + '" placeholder="Link kind (optional, e.g. linear_issue)">' +
      '<input class="field" name="externalIdPath" value="' + esc(wh.externalIdPath || "") + '" placeholder="Where the id is (optional, e.g. data.id)">' +
      '<input class="field" name="signatureHeader" value="' + esc(wh.signatureHeader || "") + '" placeholder="Signature header (optional, x-helm-signature)"></div>' +
      '<div class="muted" style="font-size:12px">The Hub makes the address, and the secret except for Slack. What arrives goes only to your own Helm, and waits while it is off.</div></form>';
  }

  async function viewEvents() {
    var gap = '<div style="height:14px"></div>', html = webhookSecretHtml(), gone = state.webhookDeleted;
    if (state.session.user) {
      var results = await Promise.all([api("GET", "/api/webhooks"), api("GET", "/api/events/recent?limit=100")]);
      webhooks = results[0].webhooks;
      if (gone) html += '<div class="reveal"><p style="margin:0 0 8px">' + esc(gone.name) + ' is deleted. Its address will not work again.</p><button class="btn small" data-act="wh-again">Create again</button> <button class="btn small ghost" data-act="wh-again-no">Dismiss</button></div>';
      html += card("New webhook", null, '<div class="body">' + webhookForm() + "</div>") + gap + card("Your webhooks", results[0].webhooks.length, webhooksTable(results[0].webhooks)) + gap +
        card("Recent events", results[1].events.length, eventsFeed(results[1].events)) + gap;
    } else html += card("Your webhooks", null, '<div class="empty">Webhooks belong to a person. Sign in with your own key to see yours.</div>') + gap;
    if (state.session.isAdmin) html += card("Delete someone’s webhook", null, '<div class="body"><form id="delete-any-webhook" class="form-row"><input class="field" name="address" placeholder="Its address" required><button class="btn small danger" type="submit">Delete</button></form></div>');
    return html;
  }

  /** Shows the secret the Hub just made. Slack has none to show. */
  function gotWebhook(res) {
    if (res.secret) { state.webhookSecret = res; state.webhookSecretCopied = false; }
    render();
  }

  function attachmentView(a) {
    var isImage = /^image\\//.test(a.contentType || "");
    var body = isImage
      ? '<img alt="' + esc(a.name) + '" src="data:' + esc(a.contentType) + ";base64," + esc(a.content.replace(/^data:[^,]*,/, "")) + '">'
      : "<pre>" + esc(a.content) + "</pre>";
    return "<details><summary>📎 " + esc(a.name) + ' <span class="muted">' + esc(a.contentType) + "</span></summary>" + body + "</details>";
  }

  async function viewIssues() {
    var q = state.issueFilter === "all" ? "" : "?status=" + state.issueFilter;
    var data = await api("GET", "/api/issues" + q);
    var filters = ["open", "acknowledged", "resolved", "all"].map(function (s) {
      return '<button class="btn small ' + (state.issueFilter === s ? "primary" : "") + '" data-act="issue-filter" data-status="' + s + '">' + s + "</button>";
    }).join("");
    var list = data.issues.length ? data.issues.map(function (i) {
      return '<div class="issue"><div class="row1" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' + sevBadge(i.severity) + statusBadge(i.status) +
        '<span class="badge">' + esc(i.kind) + "</span>" + (i.automationId ? '<span class="mono muted">' + esc(i.automationId) + "</span>" : "") +
        (i.mcpServerId ? '<span class="mono muted">' + esc(i.mcpServerId + (i.mcpTool ? "/" + i.mcpTool : "")) + "</span>" : "") +
        '<span class="spacer"></span><span class="muted">' + esc(i.userId || "admin") + " · " + ago(i.createdAt) + "</span></div>" +
        "<h4>" + esc(i.title) + '</h4><div class="desc">' + esc(i.description) + "</div>" +
        (i.attachments || []).map(attachmentView).join("") +
        '<div class="actions">' + ["open", "acknowledged", "resolved"].map(function (s) {
          return '<button class="btn small ' + (i.status === s ? "primary" : "") + '" data-act="issue-status" data-issue="' + esc(i.id) + '" data-status="' + s + '"' + (i.status === s ? " disabled" : "") + ">" + s + "</button>";
        }).join("") + "</div></div>";
    }).join("") : '<div class="empty">No issues here</div>';
    return '<div class="filters">' + filters + "</div>" + card("Issue & feedback reports", data.issues.length, list);
  }

  function readJsonScript(id) {
    var el = document.getElementById(id);
    try { return el ? JSON.parse(el.textContent) : {}; } catch (e) { return {}; }
  }
  function starterTemplate() { return readJsonScript("helm-starter-template"); }
  var TEMPLATE_SCHEMA = readJsonScript("helm-template-schema");

  function templateCounts(t) {
    // Schema-driven: one KPI per top-level section, so new sections show up automatically.
    var root = SF.resolve(TEMPLATE_SCHEMA, TEMPLATE_SCHEMA);
    return SF.layout(TEMPLATE_SCHEMA).sections.map(function (k) {
      return [SF.labelOf(k, SF.resolve(root.properties[k], TEMPLATE_SCHEMA)), SF.countOf(t[k]) || 0];
    });
  }
  function templateMsg() {
    var m = state.templateMsg;
    return '<div id="template-msg" class="tpl-msg ' + (m ? m.tone : "") + '">' + esc(m ? m.text : "") + "</div>";
  }
  function setTemplateMsg(tone, text) {
    state.templateMsg = { tone: tone, text: text };
    var el = document.getElementById("template-msg");
    if (el) { el.className = "tpl-msg " + tone; el.textContent = text; }
  }
  function issuesText(issues) {
    return (issues || []).slice(0, 8).map(function (i) { return "• " + ((i.path || []).join(".") || "(root)") + ": " + i.message; }).join("\\n");
  }

  // ---- Master Template: schema-driven form ---------------------------------

  function blankTemplate() { return SF.defaultFor(TEMPLATE_SCHEMA, TEMPLATE_SCHEMA); }
  function prunedDraft() { return SF.prune(tpl.draft, TEMPLATE_SCHEMA, TEMPLATE_SCHEMA); }
  function prettyDraft() { return JSON.stringify(prunedDraft(), null, 2); }
  function setDraft(value) {
    tpl.draft = SF.isObj(value) ? value : blankTemplate();
    tpl.errors = {};
    tpl.jsonError = "";
    tpl.jsonText = prettyDraft();
  }
  function isItemOpen(item) { return !!openItems && SF.isObj(item) && openItems.get(item) === true; }
  function setItemOpen(item, open) { if (openItems && SF.isObj(item)) openItems.set(item, !!open); }
  function formCtx() {
    return { errors: tpl.errors, isItemOpen: isItemOpen, isSectionOpen: function (k) { return tpl.sections[k] !== false; } };
  }
  /** Open the section and every array item on the way to path (for validation errors). */
  function expandTo(path) {
    if (!path.length) return;
    tpl.sections[path[0]] = true;
    for (var i = 1; i < path.length; i++) {
      if (typeof path[i] === "number") setItemOpen(SF.getAt(tpl.draft, path.slice(0, i + 1)), true);
    }
  }
  function editorHtml() {
    if (tpl.mode === "json") {
      return '<textarea id="template-json" class="json-editor" spellcheck="false" autocomplete="off" placeholder="{ &quot;name&quot;: &quot;Workspace Template&quot;, &quot;webApps&quot;: [] }">' + esc(tpl.jsonText) + "</textarea>" +
        (tpl.jsonError ? '<div class="tpl-json-err" role="alert">' + esc(tpl.jsonError) + "</div>" : "");
    }
    return '<div id="sf-root">' + SF.renderForm(TEMPLATE_SCHEMA, tpl.draft, formCtx()) + "</div>";
  }
  function toolbarHtml() {
    return '<div class="tpl-toolbar"><div class="tpl-modes" role="tablist" aria-label="Editor mode">' +
      '<button type="button" role="tab" data-act="template-mode" data-mode="form" class="' + (tpl.mode === "form" ? "on" : "") + '" aria-selected="' + (tpl.mode === "form") + '">Form</button>' +
      '<button type="button" role="tab" data-act="template-mode" data-mode="json" class="' + (tpl.mode === "json" ? "on" : "") + '" aria-selected="' + (tpl.mode === "json") + '">Raw JSON</button></div>' +
      '<span class="spacer"></span>' +
      '<button class="btn small" data-act="template-import">Import JSON</button>' +
      '<input type="file" id="template-import-file" accept="application/json,.json" class="hidden">' +
      '<button class="btn small" data-act="template-starter">Load Starter Example</button>' +
      (tpl.mode === "json" ? '<button class="btn small" data-act="template-format">Format JSON</button>' : "") +
      (tpl.saved ? '<button class="btn small ghost" data-act="template-revert">Revert to saved</button>' : "") + "</div>";
  }
  /** Re-render the editor in place, keeping focus and the caret on the same field. */
  function paintTemplate() {
    var host = document.getElementById("tpl-editor");
    if (!host) return;
    var a = document.activeElement;
    var focusSel = null, caret = null;
    if (a && a.dataset) {
      if (a.dataset.sfPath && a.dataset.sfKind) focusSel = '[data-sf-path="' + a.dataset.sfPath + '"][data-sf-kind="' + a.dataset.sfKind + '"]';
      else if (a.dataset.sfTags) focusSel = '[data-sf-tags="' + a.dataset.sfTags + '"]';
      try { caret = a.selectionStart; } catch (e) { caret = null; }
    }
    var tb = document.getElementById("tpl-toolbar");
    if (tb) tb.innerHTML = toolbarHtml();
    host.innerHTML = editorHtml();
    if (focusSel) {
      var el = host.querySelector(focusSel);
      if (el) { el.focus(); try { if (caret != null && el.setSelectionRange) el.setSelectionRange(caret, caret); } catch (e) {} }
    }
  }
  function focusIn(selector) {
    var el = document.querySelector(selector);
    if (!el) return;
    if (el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" });
    var input = el.matches("input,textarea,select") ? el : el.querySelector("input,textarea,select");
    if (input) input.focus({ preventScroll: true });
  }
  function clearErrorsUnder(key) {
    Object.keys(tpl.errors).forEach(function (k) { if (k === key || k.indexOf(key + ".") === 0) delete tpl.errors[k]; });
  }
  function fieldSchema(path) { return SF.schemaAt(TEMPLATE_SCHEMA, path); }
  function addTags(key, text) {
    var path = SF.parsePath(key);
    var itemSchema = fieldSchema(path.concat(0));
    var numeric = itemSchema.type === "number" || itemSchema.type === "integer";
    var list = (SF.getAt(tpl.draft, path) || []).slice();
    var added = 0;
    String(text || "").split(/[\\n\\r,]+/).map(function (v) { return v.trim(); }).filter(Boolean).forEach(function (v) {
      var val = numeric ? Number(v) : v;
      if (numeric && !isFinite(val)) return;
      if (list.indexOf(val) >= 0) return;
      list.push(val); added++;
    });
    SF.setAt(tpl.draft, path, list);
    clearErrorsUnder(key);
    paintTemplate();
    var input = document.querySelector('[data-sf-tags="' + key + '"]');
    if (input) { input.value = ""; input.focus(); }
    return added;
  }
  function moveItem(path, delta) {
    var listPath = path.slice(0, -1), i = path[path.length - 1];
    var list = SF.getAt(tpl.draft, listPath);
    var j = i + delta;
    if (!Array.isArray(list) || j < 0 || j >= list.length) return;
    var tmp = list[i]; list[i] = list[j]; list[j] = tmp;
    clearErrorsUnder(SF.pathKey(listPath));
  }
  function updateSummary(path) {
    // Live-update the collapsed header of the closest array item containing this field.
    for (var n = path.length - 1; n > 0; n--) {
      if (typeof path[n] !== "number") continue;
      var itemPath = path.slice(0, n + 1);
      var el = document.querySelector('[data-sf-summary="' + SF.pathKey(itemPath) + '"]');
      if (!el) return;
      var text = SF.summaryText(fieldSchema(itemPath.slice(0, -1)), TEMPLATE_SCHEMA, SF.getAt(tpl.draft, itemPath));
      el.innerHTML = text ? esc(text) : '<span class="muted">untitled</span>';
      return;
    }
  }
  function onFieldInput(t) {
    var path = SF.parsePath(t.dataset.sfPath);
    var kind = t.dataset.sfKind;
    if (kind === "text" || kind === "url" || kind === "textarea") SF.setAt(tpl.draft, path, t.value);
    else if (kind === "number" || kind === "integer") SF.setAt(tpl.draft, path, t.value === "" ? undefined : Number(t.value));
    else if (kind === "json") {
      try { SF.setAt(tpl.draft, path, t.value.trim() ? JSON.parse(t.value) : undefined); delete tpl.errors[t.dataset.sfPath]; } catch (e) { tpl.errors[t.dataset.sfPath] = "Not valid JSON: " + e.message; }
      return;
    } else return;
    var key = t.dataset.sfPath;
    if (tpl.errors[key]) {
      delete tpl.errors[key];
      var field = t.closest("[data-sf-field]");
      if (field) { field.classList.remove("sf-has-err"); var msg = field.querySelector(":scope > .sf-error"); if (msg) msg.remove(); }
    }
    updateSummary(path);
  }
  function onFieldChange(t) {
    var key = t.dataset.sfPath, path = SF.parsePath(key), kind = t.dataset.sfKind;
    if (kind === "select") SF.setAt(tpl.draft, path, t.value === "" ? undefined : t.value);
    else if (kind === "boolean") SF.setAt(tpl.draft, path, t.checked);
    else if (kind === "objtoggle") {
      if (t.checked) SF.setAt(tpl.draft, path, tpl.stash[key] !== undefined ? tpl.stash[key] : SF.defaultFor(fieldSchema(path), TEMPLATE_SCHEMA));
      else { tpl.stash[key] = SF.getAt(tpl.draft, path); SF.setAt(tpl.draft, path, undefined); }
    } else if (kind === "json") { paintTemplate(); return; }
    else return;
    clearErrorsUnder(key);
    paintTemplate();
  }
  function switchMode(mode) {
    if (mode === tpl.mode) return;
    if (mode === "json") {
      tpl.jsonText = prettyDraft();
      tpl.jsonError = "";
      tpl.mode = "json";
      return paintTemplate();
    }
    var parsed;
    try { parsed = JSON.parse(tpl.jsonText || "{}"); } catch (e) {
      tpl.jsonError = "Fix the JSON before switching to Form: " + e.message;
      return paintTemplate();
    }
    if (!SF.isObj(parsed)) { tpl.jsonError = "The template must be a JSON object."; return paintTemplate(); }
    tpl.draft = parsed;
    tpl.jsonError = "";
    tpl.mode = "form";
    paintTemplate();
  }
  /** The body to save: the pruned form draft, or the parsed Raw JSON. */
  function templateBody() {
    if (tpl.mode === "form") return prunedDraft();
    var parsed = JSON.parse(tpl.jsonText);
    tpl.draft = SF.isObj(parsed) ? parsed : tpl.draft;
    return parsed;
  }
  async function saveTemplate() {
    var body;
    try { body = templateBody(); } catch (e) { tpl.jsonError = ""; return setTemplateMsg("bad", "Not valid JSON: " + e.message); }
    try {
      var saved = await api("PUT", "/api/admin/template", body);
      tpl.saved = saved.template;
      setDraft(JSON.parse(JSON.stringify(saved.template)));
      state.templateMsg = { tone: "ok", text: "Saved " + saved.template.name + " v" + saved.template.version + "." };
      toast("Template saved");
      return render();
    } catch (e) {
      if (!e.issues) return setTemplateMsg("bad", e.message);
      tpl.errors = SF.issueMap(e.issues);
      e.issues.forEach(function (i) { expandTo(i.path || []); });
      var n = e.issues.length;
      setTemplateMsg("bad", e.message + " — " + n + " field" + (n === 1 ? "" : "s") + " need" + (n === 1 ? "s" : "") + " fixing" +
        (tpl.mode === "json" ? " (switch to Form to see them highlighted)" : "") + ":\\n" + issuesText(e.issues));
      paintTemplate();
      if (tpl.mode === "form") {
        var first = (e.issues[0] && e.issues[0].path) || [];
        for (var len = first.length; len >= 0; len--) {
          var key = SF.pathKey(first.slice(0, len));
          if (document.querySelector('[data-sf-field="' + key + '"]')) { focusIn('[data-sf-field="' + key + '"]'); break; }
          if (document.querySelector('[data-sf-item="' + key + '"]')) { focusIn('[data-sf-item="' + key + '"]'); break; }
        }
      }
    }
  }
  function importTemplateText(text, name) {
    var parsed;
    try { parsed = JSON.parse(text); } catch (e) { return setTemplateMsg("bad", "Could not import " + (name || "JSON") + ": " + e.message); }
    if (!SF.isObj(parsed)) return setTemplateMsg("bad", "Could not import " + (name || "JSON") + ": expected a JSON object.");
    var inner = SF.isObj(parsed.template) ? parsed.template : parsed;
    setDraft(inner);
    paintTemplate();
    setTemplateMsg("", "Imported " + (name || "JSON") + " — review it, then Validate & Save.");
  }

  async function viewTemplate() {
    var data = await api("GET", "/api/template");
    var t = data.template;
    tpl.saved = t;
    if (tpl.draft == null) setDraft(t ? JSON.parse(JSON.stringify(t)) : blankTemplate());
    var meta = t
      ? '<div class="tpl-meta"><strong>' + esc(t.name) + '</strong><span class="badge accent">v' + esc(t.version) + "</span>" +
        (t.updatedAt ? '<span class="muted">updated ' + ago(t.updatedAt) + "</span>" : "") + "</div>" +
        (t.description ? '<p class="dim" style="margin:0 0 12px">' + esc(t.description) + "</p>" : "") +
        '<div class="grid kpis">' + templateCounts(t).map(function (c) { return kpi(c[0], num(c[1]), ""); }).join("") + "</div>"
      : '<div class="empty">No Master Template yet. ' + (state.session.isAdmin ? "Fill in the form below (or load the starter example), then Validate &amp; Save." : "Ask a Hub admin to publish one.") + "</div>";
    var html = card("Master Template", null, '<div class="body">' + meta +
      '<p class="muted" style="margin:12px 0 0">Every connected pod can preview and apply this template from Settings → Helm Hub. Applying only adds what is missing and never overwrites a teammate&#39;s own changes. Admins can also snapshot a configured pod there (Populate from this pod).</p></div>');
    if (!state.session.isAdmin) {
      return html + (t ? '<div style="height:14px"></div>' + card("Template JSON", null, '<div class="body"><pre>' + esc(JSON.stringify(t, null, 2)) + "</pre></div>") : "");
    }
    html += '<div style="height:14px"></div>' + card("Edit template", null, '<div class="body"><div id="tpl-toolbar">' + toolbarHtml() + "</div>" +
      '<div id="tpl-editor">' + editorHtml() + "</div>" +
      '<div class="form-row" style="margin-top:14px"><span class="muted" style="font-size:12px">Fields come straight from the template schema; blank optional fields are left out.</span>' +
      '<span class="spacer"></span><button class="btn primary" data-act="template-save">Validate &amp; Save</button></div>' + templateMsg() + "</div>");
    return html;
  }

  function fmtBytes(n) {
    var v = Number(n || 0);
    if (v >= 1073741824) return (v / 1073741824).toFixed(2) + " GB";
    if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
    if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
    return v + " B";
  }

  async function viewCloud() {
    if (!state.session.isAdmin) {
      var mine = await api("GET", "/api/cloud/pod");
      var syncSt = await api("GET", "/api/sync/status").catch(function () { return null; });
      var p = mine.pod;
      var regionOpts = (mine.regions || []).map(function (r) {
        return '<option value="' + esc(r.region) + '"' + (mine.preferredRegion === r.region ? " selected" : "") + ">" + esc(r.label + " (" + r.region + " · " + r.availableSlots + " free)") + "</option>";
      }).join("");
      var storageKpi = syncSt ? kpi("Storage (" + esc((syncSt.storageBackend || "local").toUpperCase()) + ")", fmtBytes(syncSt.usedBytes), "of " + fmtBytes(syncSt.quotaBytes)) : "";
      var xferHtml = syncSt && syncSt.activeTransfers && syncSt.activeTransfers.length
        ? '<div class="reveal" style="margin-top:12px"><h4>Active Fleet Transfers</h4>' + syncSt.activeTransfers.map(function (t) {
            return '<div class="mono">' + esc(t.podName + " " + (t.direction === "upload" ? "uploading " : "downloading ") + t.path) + "</div>";
          }).join("") + "</div>"
        : "";
      var body = p
        ? '<div class="body"><div class="grid kpis">' +
            kpi("Status", statusBadge(p.status === "running" ? "ok" : p.status === "error" ? "error" : p.status), "Container " + esc(p.containerName)) +
            kpi("Region", esc(p.region), "Nearest AWS region") +
            storageKpi +
          "</div>" +
          copyLine("Cloud Pod URL", p.proxyUrl) +
          xferHtml +
          '<div class="form-row" style="margin-top:12px"><button class="btn" data-act="cloud-my-restart">Restart my Cloud Pod</button></div>' +
          (p.lastError ? '<div class="err">' + esc(p.lastError) + "</div>" : "") +
          "</div>"
        : '<div class="body"><p class="dim" style="margin-top:0">No Cloud Pod provisioned yet. Pick a region (or leave Auto for nearest) and provision one now.</p>' +
          '<form id="cloud-my-ensure" class="form-row">' +
          '<select class="field" name="region"><option value="">Auto (nearest region)</option>' + regionOpts + "</select>" +
          '<button class="btn primary" type="submit">Provision my Cloud Pod</button></form>' + xferHtml + "</div>";
      return card("My Cloud Pod", null, body);
    }
    var hData = await api("GET", "/api/admin/cloud/hosts");
    var pData = await api("GET", "/api/admin/cloud/pods");
    var uData = await api("GET", "/api/admin/users");
    var hosts = hData.hosts || [];
    var pods = pData.pods || [];
    var users = uData.users || [];
    var runningCount = pods.filter(function (x) { return x.status === "running"; }).length;
    var totalCap = hosts.reduce(function (acc, h) { return acc + (h.enabled ? h.maxPods : 0); }, 0);
    var summary = '<div class="grid kpis">' +
      kpi("Regional hosts", num(hosts.length), hosts.filter(function (h) { return h.enabled; }).length + " enabled") +
      kpi("Cloud Pods", num(pods.length), runningCount + " running") +
      kpi("Total capacity", num(totalCap), Math.max(0, totalCap - pods.length) + " free slots") +
      "</div>";

    var addHostCard = card("Register regional AWS Cloud Host", null,
      '<div class="body"><form id="create-cloud-host" class="form-row">' +
      '<input class="field" name="region" placeholder="AWS region (e.g. ap-south-1, us-east-1)" required>' +
      '<input class="field" name="label" placeholder="Label (e.g. Mumbai EC2 #1)" required>' +
      '<input class="field" name="endpointUrl" placeholder="Agent URL (https://ap-south-1.pods.noscrubs.dev)" required>' +
      '<input class="field" name="agentToken" type="password" placeholder="Agent shared secret token" required>' +
      '<input class="field" name="maxPods" type="number" min="1" max="500" value="40" style="max-width:110px">' +
      '<button class="btn primary" type="submit">Add host</button></form></div>');

    var hostsTable = table(
      [{ label: "Region" }, { label: "Label" }, { label: "Endpoint" }, { label: "Pods", num: true }, { label: "Health" }, { label: "Actions" }],
      hosts.map(function (h) {
        var health = h.lastHealthError ? '<span class="badge danger" title="' + esc(h.lastHealthError) + '">error</span>'
          : h.lastHealthAt ? '<span class="badge ok">ok · ' + ago(h.lastHealthAt) + "</span>" : '<span class="muted">not checked</span>';
        return '<tr><td class="mono">' + esc(h.region) + "</td><td>" + esc(h.label) + (h.enabled ? "" : ' <span class="badge warn">disabled</span>') +
          '</td><td class="mono dim">' + esc(h.endpointUrl) + '</td><td class="num">' + num(h.activePods) + " / " + num(h.maxPods) +
          "</td><td>" + health + '</td><td><div class="form-row" style="gap:4px">' +
          '<button class="btn small" data-act="cloud-host-health" data-host="' + esc(h.id) + '">Check</button>' +
          '<button class="btn small" data-act="cloud-host-toggle" data-host="' + esc(h.id) + '" data-enabled="' + (h.enabled ? "1" : "0") + '">' + (h.enabled ? "Disable" : "Enable") + "</button>" +
          '<button class="btn small danger" data-act="cloud-host-delete" data-host="' + esc(h.id) + '">Remove</button>' +
          "</div></td></tr>";
      }),
      "No regional hosts registered yet. Provision an EC2 host with deploy/cloud-pods/provision-aws.sh and register it above."
    );

    var podByUser = {};
    pods.forEach(function (p) { podByUser[p.userId] = p; });
    var regionSelectOpts = '<option value="">Auto (nearest)</option>' +
      (hData.regions || []).map(function (r) { return '<option value="' + esc(r.region) + '">' + esc(r.region + " (" + r.label + ")") + "</option>"; }).join("");

    var podsTable = table(
      [{ label: "User" }, { label: "Storage" }, { label: "Region" }, { label: "Status" }, { label: "Container" }, { label: "Actions" }],
      users.map(function (u) {
        var p = podByUser[u.id];
        var storageCell = '<div class="mono">' + fmtBytes(u.storageUsedBytes || 0) + ' / <span class="muted">' + fmtBytes(u.storageQuotaBytes || 21474836480) + "</span></div>";
        if (!p) {
          return "<tr><td><div>" + esc(u.name) + '</div><div class="muted">' + esc(u.email) + "</div></td><td>" + storageCell + '</td><td class="muted">—</td><td><span class="badge">none</span></td><td class="muted">—</td>' +
            '<td><div class="form-row" style="gap:4px"><select class="field" style="max-width:160px;padding:3px 7px;font-size:12px" data-cloud-region-for="' + esc(u.id) + '">' + regionSelectOpts + "</select>" +
            '<button class="btn small primary" data-act="cloud-pod-provision" data-user="' + esc(u.id) + '">Provision</button></div></td></tr>';
        }
        return "<tr><td><div>" + esc(u.name) + '</div><div class="muted">' + esc(u.email) + "</div></td><td>" + storageCell + '</td><td class="mono">' + esc(p.region) + "</td><td>" +
          statusBadge(p.status === "running" ? "ok" : p.status === "error" ? "error" : p.status) +
          (p.lastError ? '<div class="dim" style="color:var(--danger);font-size:12px">' + esc(p.lastError) + "</div>" : "") +
          '</td><td class="mono dim">' + esc(p.containerName) + '</td><td><div class="form-row" style="gap:4px">' +
          '<button class="btn small" data-act="cloud-pod-restart" data-user="' + esc(u.id) + '">Restart</button>' +
          '<button class="btn small" data-act="cloud-pod-stop" data-user="' + esc(u.id) + '">Stop</button>' +
          '<button class="btn small danger" data-act="cloud-pod-delete" data-user="' + esc(u.id) + '">Delete</button>' +
          "</div></td></tr>";
      }),
      "No users yet"
    );

    return summary + addHostCard + '<div style="height:14px"></div>' + card("Regional AWS hosts", hosts.length, hostsTable) +
      '<div style="height:14px"></div>' + card("User Cloud Pods", pods.length, podsTable);
  }

  var VIEWS = { overview: viewOverview, account: viewAccount, providers: viewProviders, users: viewUsers, cloud: viewCloud, usage: viewUsage, automations: viewAutomations, events: viewEvents, issues: viewIssues, template: viewTemplate, audit: viewAudit };
  var LABELS = { overview: "Overview", account: "Your account", providers: "Providers", users: "People", cloud: "Cloud Pods", usage: "Usage", automations: "Automations & runs", events: "Events", issues: "Issues", template: "Master Template", audit: "Audit log" };
  var ADMIN_TABS = { providers: true, users: true, audit: true };
  function hasTab(t) { return ADMIN_TABS[t] ? state.session.isAdmin : t === "account" ? !!state.session.user : true; }

  function shell() {
    var s = state.session;
    var tabs = Object.keys(VIEWS).filter(hasTab);
    root.innerHTML = '<header class="top"><div class="wrap"><div class="brand"><div class="brand-mark"></div>Helm Hub <small>' + esc(s.hubVersion) + "</small></div>" +
      '<div class="spacer"></div><div class="who">' + (s.user ? esc(s.user.name) + ' <span class="muted">' + esc(s.user.email) + "</span>" : "Bootstrap admin") +
      (s.isAdmin ? ' <span class="badge accent">admin</span>' : "") + '<button class="btn small" data-act="refresh">Refresh</button><button class="btn small ghost" data-act="logout">Sign out</button></div></div></header>' +
      '<div class="wrap"><nav class="tabs">' + tabs.map(function (t) { return '<button data-tab="' + t + '" class="' + (state.tab === t ? "on" : "") + '">' + LABELS[t] + "</button>"; }).join("") +
      '</nav><main id="view"><div class="empty">Loading…</div></main></div>';
  }

  async function render() {
    if (!state.session) return renderLogin();
    if (!hasTab(state.tab)) state.tab = "overview";
    shell();
    var view = document.getElementById("view");
    try {
      view.innerHTML = await VIEWS[state.tab]();
      if (state.tab === "usage") paintUsageCharts();
    } catch (e) {
      view.innerHTML = '<div class="empty" style="color:var(--danger)">' + esc(e.message) + "</div>";
    }
  }

  function renderLogin(err) {
    root.innerHTML = '<div class="wrap"><div class="login"><div class="brand" style="margin-bottom:18px"><div class="brand-mark"></div>Helm Hub</div>' +
      "<h1>Sign in</h1><p>Paste your Hub API key or the admin key. It stays in this tab's session storage only.</p>" +
      '<form id="login" class="form-row"><input class="field" name="key" type="password" autocomplete="off" placeholder="API key (hk_…) or admin key" required><button class="btn primary" type="submit">Connect</button></form>' +
      '<div class="err">' + esc(err || "") + "</div></div></div>";
  }

  async function connect(key) {
    state.key = key;
    try {
      state.session = await api("GET", "/api/session");
      saveKey(key);
      await render();
    } catch (e) {
      state.key = null; state.session = null; saveKey(null);
      renderLogin(e.message === "unauthorized" ? "That key was not accepted." : e.message);
    }
  }

  function parseOptNum(val) {
    var s = String(val == null ? "" : val).trim();
    return s === "" ? null : Number(s);
  }
  function parseCsvList(val) {
    return String(val || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
  }

  document.addEventListener("submit", async function (ev) {
    var form = ev.target;
    if (form.id === "login") {
      ev.preventDefault();
      connect(form.key.value.trim());
    } else if (form.id === "create-user") {
      ev.preventDefault();
      var providers = parseCsvList(form.providers.value);
      var body = {
        email: form.email.value.trim(),
        role: form.role.value,
        allowedProviders: providers,
        accountAccess: form.accountAccess ? form.accountAccess.value : "any",
        monthlyTokenLimit: parseOptNum(form.limit.value),
        limit5hUsd: parseOptNum(form.limit5hUsd && form.limit5hUsd.value),
        limitWeeklyUsd: parseOptNum(form.limitWeeklyUsd && form.limitWeeklyUsd.value),
        limitMonthlyUsd: parseOptNum(form.limitMonthlyUsd && form.limitMonthlyUsd.value),
      };
      if (form.name.value.trim()) body.name = form.name.value.trim();
      try {
        var res = await api("POST", "/api/admin/users", body);
        revealInvite(res.user.email, res);
        toast("Invite link made");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.id === "create-key") {
      ev.preventDefault();
      try {
        var kRes = await api("POST", "/api/me/keys", { label: form.label.value.trim() });
        devices.addOpen = false; devices.addErr = "";
        state.reveal = { key: kRes.apiKey.key, title: "The key for " + kRes.apiKey.label, text: "Save it now, it is not shown again. Your admin can't see it either." };
        render();
      } catch (e) { devices.addErr = e.message; paintDevices(); }
    } else if (form.dataset && form.dataset.renameKey) {
      ev.preventDefault();
      try {
        await api("PATCH", "/api/me/keys/" + encodeURIComponent(form.dataset.renameKey), { label: form.label.value.trim() });
        delete devices.renameOpen[form.dataset.renameKey];
        toast("Renamed");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.id === "create-provider") {
      ev.preventDefault();
      var pType = form.type.value;
      var slug = form.slug.value.trim().toLowerCase();
      var pName = form.name.value.trim() || provMeta(pType).label + " (" + slug + ")";
      var pBody = { slug: slug, name: pName, type: pType, enabled: true };
      var cfg = {};
      if (pType === "openai_compatible") {
        if (form.baseUrl && form.baseUrl.value.trim()) cfg.baseUrl = form.baseUrl.value.trim();
        if (form.apiKey && form.apiKey.value.trim()) cfg.apiKey = form.apiKey.value.trim();
        var models = parseCsvList(form.models && form.models.value);
        if (models.length) cfg.models = models;
      } else if (pType === "antigravity") {
        if (form.clientVariant && form.clientVariant.value) cfg.clientVariant = form.clientVariant.value;
        if (form.oauthClientId && form.oauthClientId.value.trim()) cfg.oauthClientId = form.oauthClientId.value.trim();
        if (form.oauthClientSecret && form.oauthClientSecret.value.trim()) cfg.oauthClientSecret = form.oauthClientSecret.value.trim();
      }
      if (Object.keys(cfg).length) pBody.config = cfg;
      try {
        await api("POST", "/api/admin/providers", pBody);
        prov.addSlug = "";
        toast("Provider /p/" + slug + " added");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.dataset && form.dataset.addKey) {
      ev.preventDefault();
      var keyBody = { apiKey: form.apiKey.value.trim() };
      if (form.label.value.trim()) keyBody.label = form.label.value.trim();
      form.apiKey.value = "";
      try {
        await api("POST", "/api/admin/providers/" + encodeURIComponent(form.dataset.addKey) + "/accounts", keyBody);
        toast("API key added");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.dataset && form.dataset.editProvider) {
      ev.preventDefault();
      var pid = form.dataset.editProvider;
      var eType = form.dataset.editType;
      var patch = { name: form.name.value.trim() };
      var eCfg = {};
      if (eType === "openai_compatible") {
        if (form.baseUrl && form.baseUrl.value.trim()) eCfg.baseUrl = form.baseUrl.value.trim();
        if (form.apiKey && form.apiKey.value.trim()) eCfg.apiKey = form.apiKey.value.trim();
        if (form.models) eCfg.models = parseCsvList(form.models.value);
      } else if (eType === "antigravity") {
        if (form.clientVariant && form.clientVariant.value) eCfg.clientVariant = form.clientVariant.value;
        if (form.oauthClientId && form.oauthClientId.value.trim()) eCfg.oauthClientId = form.oauthClientId.value.trim();
        if (form.oauthClientSecret && form.oauthClientSecret.value.trim()) eCfg.oauthClientSecret = form.oauthClientSecret.value.trim();
      }
      if (form.firstKind) eCfg.firstKind = form.firstKind.value;
      if (Object.keys(eCfg).length) patch.config = eCfg;
      try {
        await api("PATCH", "/api/admin/providers/" + encodeURIComponent(pid), patch);
        delete prov.editOpen[pid];
        toast("Provider updated");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.id === "create-webhook") {
      ev.preventDefault();
      if (!mayDropSecret()) return;
      var wBody = { kind: form.kind.value, name: form.name.value.trim() };
      (wBody.kind === "slack" ? ["slackSecret"] : wBody.kind === "generic" ? ["defaultTopic", "linkKind", "externalIdPath", "signatureHeader"] : []).forEach(function (field) {
        if (form[field].value.trim()) wBody[field] = form[field].value.trim();
      });
      try {
        var made = await api("POST", "/api/webhooks", wBody);
        wh = { kind: wBody.kind, name: "" }; state.webhookDeleted = null;
        toast(made.webhook.name + " created");
        gotWebhook(made);
      } catch (e) { toast(e.message); }
    } else if (form.id === "delete-any-webhook") {
      ev.preventDefault();
      if (!confirm("Delete this webhook? Its owner stops getting events, and the address never works again.")) return;
      try {
        await api("DELETE", "/api/webhooks/" + encodeURIComponent(form.address.value.trim().replace(/^.*\\/webhooks\\//, "").split("/")[0]));
        toast("Webhook deleted");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.id === "create-cloud-host") {
      ev.preventDefault();
      try {
        await api("POST", "/api/admin/cloud/hosts", {
          region: form.region.value.trim().toLowerCase(),
          label: form.label.value.trim(),
          endpointUrl: form.endpointUrl.value.trim(),
          agentToken: form.agentToken.value.trim(),
          maxPods: Number(form.maxPods.value) || 40,
          enabled: true,
        });
        toast("Cloud host registered");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.id === "cloud-my-ensure") {
      ev.preventDefault();
      try {
        var rVal = form.region && form.region.value ? form.region.value : undefined;
        var tz = "";
        try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) {}
        await api("POST", "/api/cloud/pod/ensure", { region: rVal, timezone: tz || undefined });
        toast("Cloud Pod ready");
        render();
      } catch (e) { toast(e.message); }
    }
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.id === "template-json") { tpl.jsonText = t.value; return; }
    if (t.dataset && t.dataset.provSlugInput) {
      prov.addSlug = t.value;
      var preview = document.getElementById("prov-slug-preview");
      if (preview) {
        var s = t.value.trim().toLowerCase() || provMeta(prov.addType).placeholder || "<slug>";
        preview.textContent = provOrigin() + "/p/" + s;
      }
      return;
    }
    if (t.dataset && t.dataset.oauthCallback && prov.oauth[t.dataset.oauthCallback]) {
      prov.oauth[t.dataset.oauthCallback].callbackInput = t.value;
      return;
    }
    if (t.dataset && t.dataset.oauthLabel && prov.oauth[t.dataset.oauthLabel]) {
      prov.oauth[t.dataset.oauthLabel].label = t.value;
      return;
    }
    if (t.dataset && t.dataset.sfPath && t.dataset.sfKind) onFieldInput(t);
  });
  document.addEventListener("change", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.dataset && t.dataset.provTypeSelect) {
      prov.addType = t.value;
      var form = document.getElementById("create-provider");
      if (form) {
        var m = provMeta(prov.addType);
        form.querySelectorAll("[data-prov-cond]").forEach(function (el) {
          el.classList.toggle("hidden", el.dataset.provCond !== prov.addType);
        });
        if (form.slug) form.slug.placeholder = "URL slug (e.g. " + m.placeholder + ")";
        if (form.name) form.name.placeholder = "Display name (e.g. Team " + m.label + ")";
        var preview = document.getElementById("prov-slug-preview");
        if (preview) preview.textContent = provOrigin() + "/p/" + ((form.slug && form.slug.value.trim().toLowerCase()) || m.placeholder);
      }
      return;
    }
    if (t.dataset && t.dataset.whKindSelect) {
      wh.kind = t.value;
      var wForm = document.getElementById("create-webhook");
      if (wForm) wForm.querySelectorAll("[data-wh-cond]").forEach(function (el) { el.classList.toggle("hidden", el.dataset.whCond !== wh.kind); });
      return;
    }
    if (t.dataset && t.dataset.uFilter) {
      if (t.value) usage.filters[t.dataset.uFilter] = t.value; else delete usage.filters[t.dataset.uFilter];
      return refreshUsage(true);
    }
    if (t.id === "template-import-file") {
      var file = t.files && t.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { importTemplateText(String(reader.result || ""), file.name); };
      reader.onerror = function () { setTemplateMsg("bad", "Could not read " + file.name); };
      reader.readAsText(file);
      t.value = "";
      return;
    }
    if (t.dataset && t.dataset.sfPath && t.dataset.sfKind) onFieldChange(t);
  });
  document.addEventListener("keydown", function (ev) {
    var t = ev.target;
    if (!t || !t.dataset || !t.dataset.sfTags) return;
    if (ev.key === "Enter" || ev.key === ",") {
      ev.preventDefault();
      if (t.value.trim()) addTags(t.dataset.sfTags, t.value);
    } else if (ev.key === "Backspace" && !t.value) {
      var path = SF.parsePath(t.dataset.sfTags);
      var list = SF.getAt(tpl.draft, path);
      if (Array.isArray(list) && list.length) { list.pop(); paintTemplate(); }
    }
  });
  document.addEventListener("paste", function (ev) {
    var t = ev.target;
    if (!t || !t.dataset || !t.dataset.sfTags) return;
    var text = (ev.clipboardData || window.clipboardData).getData("text");
    if (!/[\\n\\r,]/.test(text)) return;
    ev.preventDefault();
    var n = addTags(t.dataset.sfTags, t.value + "," + text);
    toast("Added " + n + " item" + (n === 1 ? "" : "s"));
  });
  // Schema-form structural actions (sections, array items, tags, unset).
  document.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-sf-act]");
    if (!el || !tpl.draft) return;
    var act = el.dataset.sfAct;
    var key = el.dataset.sfPath || "";
    var path = SF.parsePath(key);
    if (act === "jump") {
      ev.preventDefault();
      if (el.dataset.sfKey !== "general") tpl.sections[el.dataset.sfKey] = true;
      paintTemplate();
      var sec = document.getElementById("sf-sec-" + el.dataset.sfKey);
      if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (act === "section") { tpl.sections[el.dataset.sfKey] = tpl.sections[el.dataset.sfKey] === false; return paintTemplate(); }
    if (act === "item-toggle") { var it = SF.getAt(tpl.draft, path); setItemOpen(it, !isItemOpen(it)); return paintTemplate(); }
    if (act === "item-add") {
      var list = SF.getAt(tpl.draft, path);
      if (!Array.isArray(list)) { list = []; SF.setAt(tpl.draft, path, list); }
      var item = SF.defaultFor(fieldSchema(path.concat(0)), TEMPLATE_SCHEMA);
      list.push(item);
      setItemOpen(item, true);
      tpl.sections[path[0]] = true;
      paintTemplate();
      return focusIn('[data-sf-item="' + SF.pathKey(path.concat(list.length - 1)) + '"] .sf-item-body');
    }
    if (act === "item-up" || act === "item-down") { moveItem(path, act === "item-up" ? -1 : 1); return paintTemplate(); }
    if (act === "item-dup") {
      var plist = SF.getAt(tpl.draft, path.slice(0, -1));
      var copyItem = JSON.parse(JSON.stringify(plist[path[path.length - 1]]));
      plist.splice(path[path.length - 1] + 1, 0, copyItem);
      setItemOpen(copyItem, true);
      clearErrorsUnder(SF.pathKey(path.slice(0, -1)));
      return paintTemplate();
    }
    if (act === "item-remove") {
      var rlist = SF.getAt(tpl.draft, path.slice(0, -1));
      rlist.splice(path[path.length - 1], 1);
      clearErrorsUnder(SF.pathKey(path.slice(0, -1)));
      return paintTemplate();
    }
    if (act === "tag-add") { var input = document.querySelector('[data-sf-tags="' + key + '"]'); if (input && input.value.trim()) addTags(key, input.value); return; }
    if (act === "tag-remove") {
      var tags = SF.getAt(tpl.draft, path);
      if (Array.isArray(tags)) tags.splice(Number(el.dataset.sfIndex), 1);
      clearErrorsUnder(key);
      return paintTemplate();
    }
    if (act === "tag-clear") { if (confirm("Remove all items?")) { SF.setAt(tpl.draft, path, []); clearErrorsUnder(key); paintTemplate(); } return; }
    if (act === "unset") { SF.setAt(tpl.draft, path, undefined); clearErrorsUnder(key); return paintTemplate(); }
  });

  // Usage tab actions: range presets, metric switch, filter chips, cross-filter rows, paging, CSV.
  function usageAction(el) {
    var act = el.dataset.uAct;
    if (act === "range") { usage.range = el.dataset.uRange; return refreshUsage(true); }
    if (act === "metric") {
      usage.metric = el.dataset.uMetric;
      var root = document.getElementById("usage-root");
      if (root) root.innerHTML = HU.render(usage.data, usage.logs, usageUi());
      return paintUsageCharts();
    }
    if (act === "clear") { delete usage.filters[el.dataset.uKey]; return refreshUsage(true); }
    if (act === "reset") { usage.filters = {}; return refreshUsage(true); }
    if (act === "xf") {
      var set = {};
      try { set = JSON.parse(el.dataset.uSet || "{}"); } catch (e) {}
      Object.keys(set).forEach(function (k) { if (set[k] != null && set[k] !== "") usage.filters[k] = set[k]; });
      return refreshUsage(true);
    }
    if (act === "page") return pageUsageLogs(Number(el.dataset.uDir) || 0);
    if (act === "export") return exportUsageCsv();
    if (act === "refresh-stats") return refreshUsageQuotaStats();
  }
  document.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-u-act]");
    if (el && !el.disabled) usageAction(el);
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    var el = ev.target && ev.target.closest ? ev.target.closest("tr[data-u-act]") : null;
    if (el) { ev.preventDefault(); usageAction(el); }
  });
  HU.attachTooltips(document);
  var resizeTimer = null;
  window.addEventListener("resize", function () { clearTimeout(resizeTimer); resizeTimer = setTimeout(paintUsageCharts, 150); });

  document.addEventListener("click", async function (ev) {
    var el = ev.target.closest("[data-tab],[data-act],[data-copy]");
    if (!el) return;
    if (el.dataset.copy !== undefined) return copy(el.dataset.copy);
    if (el.dataset.tab) {
      state.tab = el.dataset.tab;
      try { history.replaceState(null, "", state.tab === "usage" ? HU.stateToHash(usage.range, usage.filters) : "#" + state.tab); } catch (e) {}
      return render();
    }
    var act = el.dataset.act;
    try {
      if (act === "logout") {
        if (!mayDropSecret()) return;
        saveKey(null); state.key = null; state.session = null; state.reveal = null; state.webhookSecret = null; state.webhookDeleted = null;
        tpl.draft = null; tpl.saved = null; tpl.errors = {};
        prov.items = null; prov.statsById = {}; prov.oauth = {}; prov.editOpen = {}; prov.loadingStats = {}; prov.loadingAllStats = false;
        state.reveal = null; devices = { list: null, renameOpen: {}, addOpen: false, addErr: "" };
        wh = { kind: "github", name: "" }; webhooks = [];
        usage.data = null; usage.logs = null; usage.overview = null; usage.providerStats = null; usage.me = null; usage.offset = 0;
        return renderLogin();
      }
      if (act === "refresh") { prov.statsById = {}; return render(); }
      if (act === "prov-edit-toggle") {
        var editId = el.dataset.prov;
        if (prov.editOpen[editId]) delete prov.editOpen[editId]; else prov.editOpen[editId] = true;
        return paintProviders();
      }
      if (act === "prov-toggle") {
        await api("PATCH", "/api/admin/providers/" + encodeURIComponent(el.dataset.prov), { enabled: el.dataset.enabled !== "1" });
        toast(el.dataset.enabled === "1" ? "Provider disabled" : "Provider enabled");
        return render();
      }
      if (act === "prov-delete") {
        if (!confirm("Delete provider /p/" + (el.dataset.slug || el.dataset.prov) + " and all connected accounts?")) return;
        await api("DELETE", "/api/admin/providers/" + encodeURIComponent(el.dataset.prov));
        delete prov.oauth[el.dataset.prov];
        delete prov.editOpen[el.dataset.prov];
        delete prov.statsById[el.dataset.prov];
        toast("Provider deleted");
        return render();
      }
      if (act === "prov-stats-refresh") {
        var spId = el.dataset.prov;
        prov.loadingStats[spId] = true;
        paintProviders();
        try {
          var sRes = await api("POST", "/api/admin/providers/" + encodeURIComponent(spId) + "/stats/refresh", {});
          if (sRes && Array.isArray(sRes.accounts)) prov.statsById[spId] = sRes.accounts;
          toast("Quota stats refreshed");
        } finally {
          delete prov.loadingStats[spId];
          paintProviders();
        }
        return;
      }
      if (act === "prov-stats-all") {
        prov.loadingAllStats = true;
        paintProviders();
        try {
          var allStats = await api("GET", "/api/admin/providers/stats?refresh=1");
          (allStats.items || []).forEach(function (it) {
            if (it.providerId && Array.isArray(it.accounts)) prov.statsById[it.providerId] = it.accounts;
          });
          toast("All provider stats refreshed");
        } finally {
          prov.loadingAllStats = false;
          paintProviders();
        }
        return;
      }
      if (act === "oauth-start") {
        var opId = el.dataset.prov;
        var started = await api("POST", "/api/admin/providers/" + encodeURIComponent(opId) + "/oauth/start", {});
        prov.oauth[opId] = Object.assign({ callbackInput: "", label: "", busy: false, error: "" }, started);
        paintProviders();
        return;
      }
      if (act === "oauth-cancel") {
        delete prov.oauth[el.dataset.prov];
        return paintProviders();
      }
      if (act === "oauth-complete") {
        var cpId = el.dataset.prov;
        var sess = prov.oauth[cpId];
        if (!sess) return;
        var cbInput = document.querySelector('[data-oauth-callback="' + cpId + '"]');
        var lblInput = document.querySelector('[data-oauth-label="' + cpId + '"]');
        var callbackUrl = cbInput ? cbInput.value.trim() : (sess.callbackInput || "").trim();
        var label = lblInput ? lblInput.value.trim() : (sess.label || "").trim();
        if (!callbackUrl) { sess.error = "Paste the redirect URL (or code#state) first."; return paintProviders(); }
        sess.busy = true; sess.error = ""; sess.callbackInput = callbackUrl; sess.label = label;
        paintProviders();
        try {
          var payload = { sessionId: sess.sessionId, callbackUrl: callbackUrl };
          if (label) payload.label = label;
          await api("POST", "/api/admin/providers/" + encodeURIComponent(cpId) + "/oauth/complete", payload);
          delete prov.oauth[cpId];
          toast("OAuth account connected");
          return render();
        } catch (err) {
          sess.busy = false;
          sess.error = err.message;
          paintProviders();
          return;
        }
      }
      if (act === "acct-clear-cooldown") {
        await api("PATCH", "/api/admin/providers/" + encodeURIComponent(el.dataset.prov) + "/accounts/" + encodeURIComponent(el.dataset.acct), { clearCooldown: true });
        toast("Cooldown cleared");
        return render();
      }
      if (act === "acct-refresh") {
        await api("POST", "/api/admin/providers/" + encodeURIComponent(el.dataset.prov) + "/accounts/" + encodeURIComponent(el.dataset.acct) + "/refresh", {});
        toast("Token refreshed");
        return render();
      }
      if (act === "acct-toggle") {
        await api("PATCH", "/api/admin/providers/" + encodeURIComponent(el.dataset.prov) + "/accounts/" + encodeURIComponent(el.dataset.acct), { disabled: el.dataset.disabled !== "1" });
        toast(el.dataset.disabled === "1" ? "Account enabled" : "Account disabled");
        return render();
      }
      if (act === "acct-delete") {
        if (!confirm("Remove this account from the provider?")) return;
        await api("DELETE", "/api/admin/providers/" + encodeURIComponent(el.dataset.prov) + "/accounts/" + encodeURIComponent(el.dataset.acct));
        toast("Account removed");
        return render();
      }
      if (act === "dismiss-reveal") { state.reveal = null; return render(); }
      if (act === "wh-secret-done") { if (mayDropSecret()) { state.webhookSecret = null; render(); } return; }
      if (act === "wh-toggle") {
        await api("PATCH", "/api/webhooks/" + encodeURIComponent(el.dataset.wh), { enabled: el.dataset.enabled !== "1" });
        toast(el.dataset.enabled === "1" ? "Paused" : "Resumed");
        return render();
      }
      if (act === "wh-secret") {
        if (!mayDropSecret()) return;
        var slackSecret;
        if (el.dataset.kind === "slack") {
          slackSecret = prompt("Slack’s new signing secret. The old one stops working at once.");
          if (!slackSecret) return;
        } else if (!confirm("Make a new secret for " + el.dataset.name + "? The old one stops working at once, until you give the sender the new one.")) return;
        var renewed = await api("POST", "/api/webhooks/" + encodeURIComponent(el.dataset.wh) + "/secret", slackSecret ? { slackSecret: slackSecret } : {});
        toast("The old secret no longer works");
        return gotWebhook(renewed);
      }
      if (act === "wh-delete") {
        if (!confirm("Delete " + el.dataset.name + "? Its address never works again.")) return;
        await api("DELETE", "/api/webhooks/" + encodeURIComponent(el.dataset.wh));
        if (state.webhookSecret && state.webhookSecret.webhook.id === el.dataset.wh) state.webhookSecret = null;
        state.webhookDeleted = webhooks.find(function (w) { return w.id === el.dataset.wh; }) || null;
        return render();
      }
      if (act === "wh-again") { wh = state.webhookDeleted; state.webhookDeleted = null; return render(); }
      if (act === "wh-again-no") { state.webhookDeleted = null; return render(); }
      if (act === "issue-filter") { state.issueFilter = el.dataset.status; return render(); }
      if (act === "template-mode") return switchMode(el.dataset.mode);
      if (act === "template-import") { var picker = document.getElementById("template-import-file"); if (picker) picker.click(); return; }
      if (act === "template-starter") {
        if ((tpl.saved || tpl.mode === "json" && tpl.jsonText.trim()) && !confirm("Replace the current draft with the starter example?")) return;
        setDraft(starterTemplate());
        paintTemplate();
        return setTemplateMsg("", "Starter example loaded — adapt it, then Validate & Save.");
      }
      if (act === "template-revert") {
        setDraft(tpl.saved ? JSON.parse(JSON.stringify(tpl.saved)) : blankTemplate());
        paintTemplate();
        return setTemplateMsg("", "Reverted to the saved template.");
      }
      if (act === "template-format") {
        try { tpl.jsonText = JSON.stringify(JSON.parse(tpl.jsonText), null, 2); tpl.jsonError = ""; } catch (e) { return setTemplateMsg("bad", "Not valid JSON: " + e.message); }
        paintTemplate();
        return setTemplateMsg("", "");
      }
      if (act === "template-save") return saveTemplate();
      if (act === "issue-status") { await api("PATCH", "/api/issues/" + encodeURIComponent(el.dataset.issue), { status: el.dataset.status }); toast("Issue " + el.dataset.status); return render(); }
      if (act === "revoke") {
        var own = el.dataset.keyScope === "me";
        if (!confirm("Sign out " + (el.dataset.name || "this device") + "? Its key stops now and for good." +
          (el.dataset.used ? "\\n\\nThis key is still in use (used " + el.dataset.used + "). All that has it stops, also Claude Code, Codex and helm hub in a terminal. To keep a computer that uses it, add that computer with a link of its own first.\\n\\n" : " ") + "If you have a cloud container, it starts anew with another key, and agents that run in it stop.")) return;
        await api("DELETE", (own ? "/api/me/keys/" : "/api/admin/keys/") + encodeURIComponent(el.dataset.key));
        toast("Signed out");
        return render();
      }
      if (act === "device-invite") {
        var link = await api("POST", "/api/me/invites", {});
        state.reveal = { invite: link.invite, title: "Open this on your other device", text: "Or paste it in Helm there, under Settings, Helm Hub. To show a phone a code it can scan, use Helm on your computer: Settings, Helm Hub, Add a device. It works once, until " + until(link.invite.expiresAt) + ", and signs in whoever opens it." };
        return render();
      }
      if (act === "key-form-toggle") { devices.addOpen = !devices.addOpen; devices.addErr = ""; return paintDevices(); }
      if (act === "key-rename-open") { devices.renameOpen[el.dataset.key] = true; return paintDevices(); }
      if (act === "key-rename-cancel") { delete devices.renameOpen[el.dataset.key]; return paintDevices(); }
      if (act === "save-limit") {
        var uid = el.dataset.user;
        var inputTok = document.querySelector('[data-limit-for="' + uid + '"]');
        var input5h = document.querySelector('[data-limit-5h-for="' + uid + '"]');
        var input7d = document.querySelector('[data-limit-weekly-for="' + uid + '"]');
        var inputMo = document.querySelector('[data-limit-monthly-for="' + uid + '"]');
        var inputProv = document.querySelector('[data-providers-for="' + uid + '"]');
        var patch = { monthlyTokenLimit: parseOptNum(inputTok && inputTok.value) };
        if (input5h) patch.limit5hUsd = parseOptNum(input5h.value);
        if (input7d) patch.limitWeeklyUsd = parseOptNum(input7d.value);
        if (inputMo) patch.limitMonthlyUsd = parseOptNum(inputMo.value);
        if (inputProv) patch.allowedProviders = parseCsvList(inputProv.value);
        var inputAccess = document.querySelector('[data-access-for="' + uid + '"]');
        if (inputAccess) patch.accountAccess = inputAccess.value;
        await api("PATCH", "/api/admin/users/" + encodeURIComponent(uid), patch);
        toast("Limits saved"); return render();
      }
      if (act === "user-reset") {
        if (!confirm("Reset the account of " + el.dataset.email + "? Every device of theirs is signed out now, their cloud container stops, and you get a new invite link to send them. They see this in their log.")) return;
        revealInvite(el.dataset.email, await api("POST", "/api/admin/users/" + encodeURIComponent(el.dataset.user) + "/reset", {}), "Their devices are signed out.");
        return render();
      }
      if (act === "user-enable") {
        revealInvite(el.dataset.email, await api("POST", "/api/admin/users/" + encodeURIComponent(el.dataset.user) + "/enable", {}), "The account works again. Their old devices stay signed out.");
        return render();
      }
      if (act === "user-disable") {
        if (!confirm("Disable " + el.dataset.email + "? Their devices are signed out now and their cloud container stops. Their data is deleted after 30 days.")) return;
        var off = await api("POST", "/api/admin/users/" + encodeURIComponent(el.dataset.user) + "/disable", {});
        toast(off.containerError ? "Disabled. The cloud container has not stopped yet, the Hub keeps trying." : "Disabled");
        return render();
      }
      if (act === "user-delete") {
        if (prompt("This deletes the chats, files, secrets, clips and cloud container of " + el.dataset.email + " now. There is no way back. Type the email address to go on.") !== el.dataset.email) return;
        await api("DELETE", "/api/admin/users/" + encodeURIComponent(el.dataset.user));
        toast("Deleted");
        return render();
      }
      if (act === "cloud-host-health") {
        var hRes = await api("POST", "/api/admin/cloud/hosts/" + encodeURIComponent(el.dataset.host) + "/health", {});
        toast(hRes.ok ? "Host healthy" : "Health check failed");
        return render();
      }
      if (act === "cloud-host-toggle") {
        await api("PATCH", "/api/admin/cloud/hosts/" + encodeURIComponent(el.dataset.host), { enabled: el.dataset.enabled !== "1" });
        toast(el.dataset.enabled === "1" ? "Host disabled" : "Host enabled");
        return render();
      }
      if (act === "cloud-host-delete") {
        if (!confirm("Remove this regional Cloud Host from Hub?")) return;
        var hostPath = "/api/admin/cloud/hosts/" + encodeURIComponent(el.dataset.host);
        try { await api("DELETE", hostPath); } catch (e) {
          if (!e.canForget || !confirm(e.message + " Is the host gone for good, or do you delete the files there yourself? Then the Hub can remove it now.")) throw e;
          await api("DELETE", hostPath + "?forget=1");
        }
        toast("Host removed");
        return render();
      }
      if (act === "cloud-pod-provision") {
        var cUid = el.dataset.user;
        var regSel = document.querySelector('[data-cloud-region-for="' + cUid + '"]');
        var regVal = regSel && regSel.value ? regSel.value : undefined;
        await api("POST", "/api/admin/cloud/pods/" + encodeURIComponent(cUid) + "/provision", regVal ? { region: regVal } : {});
        toast("Cloud Pod provisioned");
        return render();
      }
      if (act === "cloud-pod-restart") {
        await api("POST", "/api/admin/cloud/pods/" + encodeURIComponent(el.dataset.user) + "/restart", {});
        toast("Cloud Pod restarted");
        return render();
      }
      if (act === "cloud-pod-stop") {
        await api("POST", "/api/admin/cloud/pods/" + encodeURIComponent(el.dataset.user) + "/stop", {});
        toast("Cloud Pod stopped");
        return render();
      }
      if (act === "cloud-pod-delete") {
        if (!confirm("Delete this user's Cloud Pod container?")) return;
        var podPath = "/api/admin/cloud/pods/" + encodeURIComponent(el.dataset.user);
        try { await api("DELETE", podPath); } catch (e) {
          if (!confirm(e.message + " Is that host gone for good? Then the Hub can forget the container. If the host answers again, the Hub stops the container. Its files stay there.")) return;
          await api("DELETE", podPath + "?forget=1");
        }
        toast("Cloud Pod deleted");
        return render();
      }
      if (act === "cloud-my-restart") {
        await api("POST", "/api/cloud/pod/restart", {});
        toast("Cloud Pod restarted");
        return render();
      }
    } catch (e) { toast(e.message); }
  });

  // Deep links: /dashboard#template opens the Master Template tab (e.g. from Helm Desktop);
  // /dashboard#usage?range=7d&provider=anthropic opens Usage with those filters.
  function tabFromHash() { var h = (location.hash || "").replace(/^#/, "").split("?")[0]; return VIEWS[h] ? h : null; }
  function usageFromHash() {
    if (tabFromHash() !== "usage") return false;
    var st = HU.hashToState(location.hash);
    var changed = st.range !== usage.range || JSON.stringify(st.filters) !== JSON.stringify(usage.filters);
    usage.range = st.range; usage.filters = st.filters;
    return changed;
  }
  state.tab = tabFromHash() || state.tab;
  usageFromHash();
  // Closing the page with a secret nobody copied: the browser asks.
  window.addEventListener("beforeunload", function (ev) { if (state.webhookSecret && !state.webhookSecretCopied) ev.preventDefault(); });
  window.addEventListener("hashchange", function () {
    var t = tabFromHash();
    var usageChanged = usageFromHash();
    if (t && t !== state.tab) { state.tab = t; if (state.session) render(); }
    else if (t === "usage" && usageChanged && state.session) refreshUsage(true);
  });

  var saved = loadKey();
  if (saved) connect(saved); else renderLogin();
})();
`;

/** JSON for an inline `<script type="application/json">` (no `</script>` breakout). */
const inlineJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Helm Hub</title>
<style>${STYLE}${TEMPLATE_FORM_STYLE}${USAGE_DASHBOARD_STYLE}</style>
</head>
<body>
<div id="app"></div>
<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script id="helm-starter-template" type="application/json">${inlineJson(STARTER_MASTER_TEMPLATE)}</script>
<script id="helm-template-schema" type="application/json">${inlineJson(getHubMasterTemplateJsonSchema())}</script>
<script>${TEMPLATE_FORM_SCRIPT}
${USAGE_DASHBOARD_SCRIPT}
${PEOPLE_DASHBOARD_SCRIPT}
${SCRIPT}</script>
</body>
</html>`;
}
