/**
 * Self-contained Hub web dashboard ("Obsidian & Titanium"): HTML + inline CSS
 * + vanilla JS, no external assets. The viewer pastes an API key (kept in
 * `sessionStorage` only) and the page talks to the hub's JSON API with it.
 *
 * The inline script deliberately avoids template literals so this file can
 * hold it in a plain TS template string.
 */

import { getHubMasterTemplateJsonSchema } from "@helm/protocol";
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
.bar { height: 6px; border-radius: 3px; background: var(--line); overflow: hidden; min-width: 60px; }
.bar > span { display: block; height: 100%; background: linear-gradient(90deg, #6d7584, var(--titanium)); }
.login { max-width: 460px; margin: 12vh auto 0; background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 28px; }
.login h1 { margin: 0 0 6px; font-size: 20px; }
.login p { color: var(--text-2); margin: 0 0 18px; }
.login .form-row .field { flex: 1 1 100%; }
.err { color: var(--danger); font-size: 13px; margin-top: 10px; min-height: 18px; }
.toast { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); background: var(--panel-2); border: 1px solid var(--line-strong); padding: 8px 14px; border-radius: 10px; font-size: 13px; opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 20; }
.toast.on { opacity: 1; }
.section-title { display: flex; align-items: center; gap: 10px; margin: 6px 0 12px; }
.section-title h2 { margin: 0; font-size: 16px; font-weight: 600; }
.hidden { display: none !important; }
.json-editor { width: 100%; min-height: 440px; resize: vertical; background: var(--bg); border: 1px solid var(--line-strong); border-radius: 10px; padding: 12px; font: 12.5px/1.55 var(--mono); color: var(--text); tab-size: 2; }
.json-editor:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.tpl-meta { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
.tpl-msg { font-size: 13px; margin-top: 10px; min-height: 18px; white-space: pre-wrap; }
.tpl-msg.ok { color: var(--ok); }
.tpl-msg.bad { color: var(--danger); }
.upstream .row { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; padding: 4px 0; }
.upstream .row .lbl { width: 150px; flex: 0 0 150px; color: var(--text-2); font-size: 12px; }
.upstream .row .val { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
.upstream .chip { padding: 1px 7px; }
.upstream .probe { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--line); }
.upstream .probe-err { color: var(--danger); font-size: 12px; margin-top: 6px; overflow-wrap: anywhere; }
@media (max-width: 640px) {
  .kpi .value { font-size: 22px; }
  .copyline .lbl { width: 100%; }
  .upstream .row .lbl { width: 100%; flex-basis: 100%; }
  th, td { padding: 8px 10px; }
}
`;

const SCRIPT = `
(function () {
  "use strict";
  var KEY_STORE = "helm-hub-key";
  var state = { key: null, session: null, tab: "overview", issueFilter: "open", reveal: null, templateMsg: null, cliproxy: null, cliproxyLoading: false };
  // Master Template editor: draft object (Form) and text (Raw JSON) kept in sync on mode switch.
  var tpl = { saved: null, draft: null, mode: "form", jsonText: "", jsonError: "", errors: {}, sections: {}, stash: {} };
  var openItems = typeof WeakMap === "function" ? new WeakMap() : null;
  var SF = HelmSchemaForm;
  var HU = HelmUsage;
  // Usage tab: range preset, dimension filters, chart metric, recent-requests page.
  var usage = { range: "30d", filters: {}, metric: "tokens", offset: 0, pageSize: 25, data: null, logs: null, seq: 0 };
  var root = document.getElementById("app");

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function num(n) { return Number(n || 0).toLocaleString(); }
  function usd(n) { var v = Number(n || 0); return "$" + (v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(4)); }
  function ago(iso) {
    if (!iso) return "—";
    var s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (!isFinite(s)) return esc(iso);
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.round(s / 60) + "m ago";
    if (s < 86400) return Math.round(s / 3600) + "h ago";
    return Math.round(s / 86400) + "d ago";
  }
  function toast(msg) {
    var t = document.getElementById("toast");
    t.textContent = msg; t.classList.add("on");
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.remove("on"); }, 1800);
  }
  function copy(text) {
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast("Copied"); }, function () { toast("Copy failed"); });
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
        '<span class="badge ' + (e.scope === "shared" ? "accent" : "") + '">' + esc(e.scope) + "</span>" +
        '<span class="muted">' + esc(e.source) + "</span>" +
        (e.claims ? '<span class="badge ok">claimed ×' + esc(e.claims) + "</span>" : "") +
        (e.dedupeKey ? '<span class="muted mono">dedupe ' + esc(e.dedupeKey) + "</span>" : "") +
        '<span class="spacer"></span><span class="muted">' + (e.userId ? esc(e.userId) + " · " : "") + ago(e.receivedAt) + "</span></div>" +
        "<details><summary>Payload</summary><pre>" + esc(JSON.stringify(e.payload, null, 2)) + "</pre></details></div>";
    }).join("") + "</div>";
  }

  function chips(list, emptyMsg) {
    if (!list || !list.length) return '<span class="muted">' + esc(emptyMsg) + "</span>";
    return list.map(function (p) { return '<span class="chip">' + esc(p) + "</span>"; }).join("");
  }
  function upstreamRow(label, value) {
    return '<div class="row"><span class="lbl">' + esc(label) + '</span><span class="val">' + value + "</span></div>";
  }
  function cliProxyProbeHtml() {
    if (state.cliproxyLoading) return '<div class="probe muted">Checking CLIProxyAPI…</div>';
    var st = state.cliproxy;
    if (!st) return '<div class="probe muted">Press Refresh to probe CLIProxyAPI.</div>';
    if (st.failed) return '<div class="probe"><div class="probe-err">' + esc(st.failed) + "</div></div>";
    if (!st.enabled) return "";
    var reach = st.reachable ? '<span class="badge ok">reachable</span>' : '<span class="badge danger">unreachable</span>';
    var mgmt = !st.managementConfigured ? '<span class="badge">not configured</span>'
      : st.managementOk ? '<span class="badge ok">ok</span>' : '<span class="badge danger">failed</span>';
    var sum = st.summary || {};
    var html = '<div class="probe">' + upstreamRow("Reachability", reach + (st.checkedAt ? ' <span class="muted">· checked ' + ago(st.checkedAt) + "</span>" : "")) +
      upstreamRow("Management API", mgmt);
    if (sum.models != null) html += upstreamRow("Models", num(sum.models) + ' <span class="muted">listed by /v1/models</span>');
    if (sum.authFiles != null) {
      var byProv = Object.keys(sum.authProviders || {}).map(function (k) { return k + " ×" + sum.authProviders[k]; });
      html += upstreamRow("OAuth accounts", num(sum.activeAuthFiles) + " active of " + num(sum.authFiles) + (byProv.length ? " · " + chips(byProv, "") : ""));
    }
    if (st.error) html += '<div class="probe-err">' + esc(st.error) + "</div>";
    return html + "</div>";
  }
  function upstreamCard(o) {
    var cp = o.cliProxy || { enabled: false, providers: [] };
    var direct = o.directProviders || [];
    var mode = cp.enabled ? '<span class="badge accent">CLIProxyAPI</span>' : '<span class="badge">Direct</span>';
    var body = '<div class="body upstream">' + upstreamRow("Mode", mode);
    if (cp.enabled) {
      var url = state.cliproxy && state.cliproxy.url ? '<span class="mono">' + esc(state.cliproxy.url) + "</span>" : '<span class="muted">—</span>';
      body += upstreamRow("CLIProxyAPI URL", url) +
        upstreamRow("Via CLIProxyAPI", chips(cp.providers.map(function (p) { return "llm/" + p; }), "no providers")) +
        upstreamRow("Direct vendor keys", chips(direct, "none") + ' <span class="muted">· dictation + other providers</span>') +
        '<div id="cliproxy-status">' + cliProxyProbeHtml() + "</div>";
    } else {
      body += upstreamRow("Direct vendor keys", chips(direct, "none configured")) +
        '<div class="probe muted">Set HELM_HUB_CLIPROXY_URL (and HELM_HUB_CLIPROXY_KEY) to route LLM calls through CLIProxyAPI.</div>';
    }
    body += "</div>";
    return '<div class="card"><h3>Upstream Proxy <span class="count">' + (cp.enabled ? "CLIProxyAPI" : "Direct") + '</span><span class="spacer"></span>' +
      (cp.enabled ? '<button class="btn small" data-act="cliproxy-refresh"' + (state.cliproxyLoading ? " disabled" : "") + ">Refresh</button>" : "") + "</h3>" + body + "</div>";
  }
  async function refreshCliProxy() {
    if (state.cliproxyLoading) return;
    state.cliproxyLoading = true;
    paintCliProxy();
    try {
      var st = await api("GET", "/api/admin/cliproxy/status");
      st.checkedAt = new Date().toISOString();
      state.cliproxy = st;
    } catch (e) {
      state.cliproxy = { failed: "Status check failed: " + e.message };
    }
    state.cliproxyLoading = false;
    paintCliProxy();
  }
  function paintCliProxy() {
    var slot = document.getElementById("upstream-card");
    if (slot && state.lastOverview) slot.innerHTML = upstreamCard(state.lastOverview);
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
        kpi("Queued events", num(o.events.total), "webhook deliveries") +
        "</div>";
      state.lastOverview = { cliProxy: o.cliProxy, directProviders: o.directProviders };
      html += '<div id="upstream-card">' + upstreamCard(state.lastOverview) + '</div><div style="height:14px"></div>';
      html += '<div class="grid two">' +
        card("Spend by user", null, table([{ label: "User" }, { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Est. cost", num: true }],
          o.usage.byUser.map(function (r) { return "<tr><td>" + esc(r.userName) + '</td><td class="num">' + num(r.requests) + '</td><td class="num">' + num(r.inputTokens + r.outputTokens) + '</td><td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>"; }), "No usage yet")) +
        card("Spend by provider", null, table([{ label: "Provider" }, { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Est. cost", num: true }],
          o.usage.byProvider.map(function (r) { return "<tr><td>" + esc(r.provider) + '</td><td class="num">' + num(r.requests) + '</td><td class="num">' + num(r.inputTokens + r.outputTokens) + '</td><td class="num">' + usd(r.estimatedCostUsd) + "</td></tr>"; }), "No usage yet")) +
        "</div><div style=\\"height:14px\\"></div>";
      html += '<div class="grid two">' + card("Recent runs", o.runs.recent.length, runsTable(o.runs.recent.slice(0, 8))) + card("Recent webhook events", o.events.recent.length, eventsFeed(o.events.recent.slice(0, 8))) + "</div>";
      html += '<div style="height:14px"></div>' + card("Org endpoints", null, '<div class="body">' + copyLine("Org webhook URL", o.orgWebhookBaseUrl + "/<topic>") + copyLine("Shared automations repo", o.gitOrgRepoUrl) + "</div>");
      return html;
    }
    var me = await api("GET", "/api/me");
    var usage = await api("GET", "/api/usage");
    var runs = await api("GET", "/api/telemetry/runs?limit=10");
    var limit = me.monthlyTokenLimit;
    var used = usage.quota ? usage.quota.usedThisMonth : 0;
    return '<div class="grid kpis">' +
      kpi("Tokens · month", num(used), limit != null ? "of " + num(limit) + " limit" : "no limit", limit != null && used >= limit ? "danger" : "") +
      kpi("Est. spend · month", usd(usage.totals.estimatedCostUsd), num(usage.totals.requests) + " requests") +
      kpi("Recent runs", num(runs.runs.length), "") +
      kpi("Providers", me.allowedProviders.length ? esc(me.allowedProviders.join(", ")) : "all", "allowed") +
      "</div>" +
      card("Your endpoints", null, '<div class="body">' + copyLine("Webhook base URL", me.webhookBaseUrl + "/<topic>") + copyLine("Personal automations repo", me.gitUserRepoUrl) + copyLine("Shared automations repo", me.gitOrgRepoUrl) + "</div>") +
      '<div style="height:14px"></div>' + card("Recent runs", runs.runs.length, runsTable(runs.runs));
  }

  async function viewUsers() {
    var data = await api("GET", "/api/admin/users");
    var html = "";
    if (state.reveal) {
      var r = state.reveal;
      html += '<div class="reveal"><h4>Save this API key now — it will not be shown again</h4>' +
        copyLine("User", r.email) + copyLine("API key", r.key) + (r.webhookBaseUrl ? copyLine("Webhook URL", r.webhookBaseUrl + "/<topic>") : "") + (r.gitUserRepoUrl ? copyLine("Automations repo", r.gitUserRepoUrl) : "") +
        '<div style="margin-top:8px"><button class="btn small" data-act="dismiss-reveal">I saved it</button></div></div>';
    }
    html += card("Create user", null, '<div class="body"><form id="create-user" class="form-row">' +
      '<input class="field" name="email" type="email" placeholder="email@company.com" required>' +
      '<input class="field" name="name" placeholder="Name (optional)">' +
      '<select class="field" name="role" style="flex:0 0 120px"><option value="member">member</option><option value="admin">admin</option></select>' +
      '<input class="field" name="limit" type="number" min="0" placeholder="Monthly token limit">' +
      '<input class="field" name="providers" placeholder="Allowed providers (comma, blank = all)">' +
      '<button class="btn primary" type="submit">Create user</button></form></div>');
    html += '<div style="height:14px"></div>';
    html += card("Users & API keys", data.users.length, table(
      [{ label: "User" }, { label: "Role" }, { label: "Active keys" }, { label: "Monthly limit" }, { label: "Tokens · month", num: true }, { label: "Est. cost", num: true }, { label: "" }],
      data.users.map(function (u) {
        var tokens = u.usage.inputTokens + u.usage.outputTokens;
        return '<tr><td><div><strong>' + esc(u.name) + "</strong> " + (u.disabled ? '<span class="badge danger">disabled</span>' : "") + '</div><div class="muted">' + esc(u.email) + '</div><div class="mono muted">' + esc(u.id) + "</div>" +
          (u.allowedProviders.length ? '<div class="muted">providers: ' + esc(u.allowedProviders.join(", ")) + "</div>" : "") + "</td>" +
          '<td><span class="badge ' + (u.role === "admin" ? "accent" : "") + '">' + esc(u.role) + "</span></td>" +
          "<td>" + (u.keys.length ? u.keys.map(function (k) {
            return '<span class="chip" title="' + esc((k.label || "key") + " · last used " + (k.lastUsedAt || "never")) + '">' + esc(k.prefix) + "…" + '<button data-act="revoke" data-key="' + esc(k.id) + '" title="Revoke">×</button></span>';
          }).join("") : '<span class="muted">none</span>') + '<div><button class="btn small ghost" data-act="new-key" data-user="' + esc(u.id) + '" data-email="' + esc(u.email) + '">+ key</button></div></td>' +
          '<td><div class="form-row" style="flex-wrap:nowrap"><input class="field" style="width:120px;flex:0 0 120px" type="number" min="0" data-limit-for="' + esc(u.id) + '" value="' + esc(u.monthlyTokenLimit == null ? "" : u.monthlyTokenLimit) + '" placeholder="∞"><button class="btn small" data-act="save-limit" data-user="' + esc(u.id) + '">Save</button></div></td>' +
          '<td class="num">' + num(tokens) + '</td><td class="num">' + usd(u.usage.estimatedCostUsd) + "</td>" +
          '<td style="white-space:nowrap"><button class="btn small" data-copy="' + esc(u.webhookBaseUrl + "/") + '">Webhook URL</button> ' +
          '<button class="btn small ' + (u.disabled ? "" : "danger") + '" data-act="toggle-user" data-user="' + esc(u.id) + '" data-disabled="' + (u.disabled ? "1" : "0") + '">' + (u.disabled ? "Enable" : "Disable") + "</button></td></tr>";
      }),
      "No users yet — create the first one above"
    ));
    return html;
  }

  // ---- Usage analytics (HelmUsage renders; this wires data + events) ---------

  function usageUi() { return { range: usage.range, filters: usage.filters, metric: usage.metric, isAdmin: !!state.session.isAdmin }; }
  function usageQuery(extra) { return HU.buildQuery(usage.range, usage.filters, extra); }
  async function fetchUsage() {
    var res = await Promise.all([
      api("GET", "/api/usage/analytics" + usageQuery()),
      api("GET", "/api/usage/logs" + usageQuery({ limit: usage.pageSize, offset: usage.offset })),
    ]);
    usage.data = res[0];
    usage.logs = res[1];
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
    var host = document.getElementById("usage-root");
    if (host) host.classList.add("u-busy");
    try {
      await fetchUsage();
      if (seq !== usage.seq) return;
      host = document.getElementById("usage-root");
      if (!host) return;
      HU.hideTip();
      host.innerHTML = HU.render(usage.data, usage.logs, usageUi());
      paintUsageCharts();
    } catch (e) {
      toast(e.message);
    } finally {
      if (host) host.classList.remove("u-busy");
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

  async function viewEvents() {
    var ev = await api("GET", "/api/events/recent?limit=100");
    return card("Queued & recent webhook events", ev.events.length, eventsFeed(ev.events));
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

  var VIEWS = { overview: viewOverview, users: viewUsers, usage: viewUsage, automations: viewAutomations, events: viewEvents, issues: viewIssues, template: viewTemplate };
  var LABELS = { overview: "Overview", users: "Users & keys", usage: "Usage", automations: "Automations & runs", events: "Events", issues: "Issues", template: "Master Template" };

  function shell() {
    var s = state.session;
    var tabs = Object.keys(VIEWS).filter(function (t) { return t !== "users" || s.isAdmin; });
    root.innerHTML = '<header class="top"><div class="wrap"><div class="brand"><div class="brand-mark"></div>Helm Hub <small>v' + esc(s.hubVersion) + "</small></div>" +
      '<div class="spacer"></div><div class="who">' + (s.user ? esc(s.user.name) + ' <span class="muted">' + esc(s.user.email) + "</span>" : "Bootstrap admin") +
      (s.isAdmin ? ' <span class="badge accent">admin</span>' : "") + '<button class="btn small" data-act="refresh">Refresh</button><button class="btn small ghost" data-act="logout">Sign out</button></div></div></header>' +
      '<div class="wrap"><nav class="tabs">' + tabs.map(function (t) { return '<button data-tab="' + t + '" class="' + (state.tab === t ? "on" : "") + '">' + LABELS[t] + "</button>"; }).join("") +
      '</nav><main id="view"><div class="empty">Loading…</div></main></div>';
  }

  async function render() {
    if (!state.session) return renderLogin();
    if (state.tab === "users" && !state.session.isAdmin) state.tab = "overview";
    shell();
    var view = document.getElementById("view");
    try {
      view.innerHTML = await VIEWS[state.tab]();
      if (state.tab === "usage") paintUsageCharts();
      if (state.tab === "overview" && state.session.isAdmin && state.lastOverview && state.lastOverview.cliProxy && state.lastOverview.cliProxy.enabled && !state.cliproxy) refreshCliProxy();
    } catch (e) {
      view.innerHTML = '<div class="empty" style="color:var(--danger)">' + esc(e.message) + "</div>";
    }
  }

  function renderLogin(err) {
    root.innerHTML = '<div class="wrap"><div class="login"><div class="brand" style="margin-bottom:18px"><div class="brand-mark"></div>Helm Hub</div>' +
      "<h1>Sign in</h1><p>Paste your Hub API key (<span class=\\"mono\\">hk_…</span>) or the admin key. It stays in this tab's session storage only.</p>" +
      '<form id="login" class="form-row"><input class="field" name="key" type="password" autocomplete="off" placeholder="hk_… or admin key" required><button class="btn primary" type="submit">Connect</button></form>' +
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

  document.addEventListener("submit", async function (ev) {
    var form = ev.target;
    if (form.id === "login") {
      ev.preventDefault();
      connect(form.key.value.trim());
    } else if (form.id === "create-user") {
      ev.preventDefault();
      var providers = form.providers.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
      var body = { email: form.email.value.trim(), role: form.role.value, allowedProviders: providers };
      if (form.name.value.trim()) body.name = form.name.value.trim();
      if (form.limit.value !== "") body.monthlyTokenLimit = Number(form.limit.value);
      try {
        var res = await api("POST", "/api/admin/users", body);
        state.reveal = { email: res.user.email, key: res.apiKey.key, webhookBaseUrl: res.webhookBaseUrl, gitUserRepoUrl: res.gitUserRepoUrl };
        toast("User created");
        render();
      } catch (e) { toast(e.message); }
    }
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.id === "template-json") { tpl.jsonText = t.value; return; }
    if (t.dataset && t.dataset.sfPath && t.dataset.sfKind) onFieldInput(t);
  });
  document.addEventListener("change", function (ev) {
    var t = ev.target;
    if (!t) return;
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
        saveKey(null); state.key = null; state.session = null; state.reveal = null; state.cliproxy = null; state.lastOverview = null;
        tpl.draft = null; tpl.saved = null; tpl.errors = {};
        usage.data = null; usage.logs = null; usage.offset = 0;
        return renderLogin();
      }
      if (act === "refresh") { state.cliproxy = null; return render(); }
      if (act === "cliproxy-refresh") return refreshCliProxy();
      if (act === "dismiss-reveal") { state.reveal = null; return render(); }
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
        state.templateMsg = null;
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
        if (!confirm("Revoke this API key? Pods using it will lose access.")) return;
        await api("DELETE", "/api/admin/keys/" + encodeURIComponent(el.dataset.key)); toast("Key revoked"); return render();
      }
      if (act === "new-key") {
        var res = await api("POST", "/api/admin/users/" + encodeURIComponent(el.dataset.user) + "/keys", { label: "dashboard" });
        state.reveal = { email: el.dataset.email, key: res.apiKey.key }; return render();
      }
      if (act === "save-limit") {
        var input = document.querySelector('[data-limit-for="' + el.dataset.user + '"]');
        var v = input.value.trim();
        await api("PATCH", "/api/admin/users/" + encodeURIComponent(el.dataset.user), { monthlyTokenLimit: v === "" ? null : Number(v) });
        toast("Limit saved"); return render();
      }
      if (act === "toggle-user") {
        await api("PATCH", "/api/admin/users/" + encodeURIComponent(el.dataset.user), { disabled: el.dataset.disabled !== "1" });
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
${SCRIPT}</script>
</body>
</html>`;
}
