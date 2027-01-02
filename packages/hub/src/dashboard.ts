/**
 * Self-contained Hub web dashboard ("Obsidian & Titanium"): HTML + inline CSS
 * + vanilla JS, no external assets. The viewer pastes an API key (kept in
 * `sessionStorage` only) and the page talks to the hub's JSON API with it.
 *
 * The inline script deliberately avoids template literals so this file can
 * hold it in a plain TS template string.
 */

import { STATUS_TONE_PATTERNS } from "@helm/protocol";
import { APPS_DASHBOARD_SCRIPT, APPS_DASHBOARD_STYLE } from "./apps-dashboard";
import { PEOPLE_DASHBOARD_SCRIPT, PEOPLE_DASHBOARD_STYLE } from "./people-dashboard";
import { SETUP_DASHBOARD_SCRIPT, SETUP_DASHBOARD_STYLE } from "./setup-dashboard";
import { USAGE_DASHBOARD_SCRIPT, USAGE_DASHBOARD_STYLE } from "./usage-dashboard";

const STYLE = `
:root {
  color-scheme: dark light;
  --bg: #08090b;
  --bg-raised: #0f1115;
  --panel: #13161b;
  --panel-2: #181c22;
  --header-bg: rgba(8, 9, 11, 0.84);
  --line: #232831;
  --line-strong: #2f3541;
  --text: #f3f4f6;
  --text-2: #a7aebb;
  --text-3: #8c95a6;
  --titanium: #c9ced6;
  --btn-hover: #1d2129;
  --btn-primary-bg: #e5e7eb;
  --btn-primary-fg: #0b0c10;
  --btn-primary-hover: #ffffff;
  --accent: #38bdf8;
  --accent-soft: rgba(56, 189, 248, 0.12);
  --ok: #34d399;
  --ok-soft: rgba(52, 211, 153, 0.12);
  --warn: #fbbf24;
  --warn-soft: rgba(251, 191, 36, 0.13);
  --danger: #ff8598;
  --danger-soft: rgba(255, 133, 152, 0.12);
  --radius: 12px;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    color-scheme: light;
    --bg: #f6f7f9;
    --bg-raised: #ffffff;
    --panel: #ffffff;
    --panel-2: #eef1f6;
    --header-bg: rgba(246, 247, 249, 0.90);
    --line: #e2e6ee;
    --line-strong: #c8d0de;
    --text: #0e1015;
    --text-2: #4b5160;
    --text-3: #5c6372;
    --titanium: #1f2937;
    --btn-hover: #e5e9f0;
    --btn-primary-bg: #15171d;
    --btn-primary-fg: #ffffff;
    --btn-primary-hover: #000000;
    --accent: #025e91;
    --accent-soft: rgba(2, 94, 145, 0.09);
    --ok: #047857;
    --ok-soft: rgba(4, 120, 87, 0.09);
    --warn: #92400e;
    --warn-soft: rgba(146, 64, 14, 0.10);
    --danger: #be123c;
    --danger-soft: rgba(190, 18, 60, 0.09);
  }
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f6f7f9;
  --bg-raised: #ffffff;
  --panel: #ffffff;
  --panel-2: #eef1f6;
  --header-bg: rgba(246, 247, 249, 0.90);
  --line: #e2e6ee;
  --line-strong: #c8d0de;
  --text: #0e1015;
  --text-2: #4b5160;
  --text-3: #5c6372;
  --titanium: #1f2937;
  --btn-hover: #e5e9f0;
  --btn-primary-bg: #15171d;
  --btn-primary-fg: #ffffff;
  --btn-primary-hover: #000000;
  --accent: #025e91;
  --accent-soft: rgba(2, 94, 145, 0.09);
  --ok: #047857;
  --ok-soft: rgba(4, 120, 87, 0.09);
  --warn: #92400e;
  --warn-soft: rgba(146, 64, 14, 0.10);
  --danger: #be123c;
  --danger-soft: rgba(190, 18, 60, 0.09);
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased; overflow-x: clip; }
body { background: radial-gradient(1200px 500px at 10% -10%, var(--accent-soft), transparent 60%), var(--bg); min-height: 100vh; }
a { color: var(--accent); }
button, input, select, textarea { font: inherit; color: inherit; }
.wrap { max-width: 1240px; margin: 0 auto; padding: 0 16px 64px; }
header.top { position: sticky; top: 0; z-index: 5; backdrop-filter: blur(10px); background: var(--header-bg); border-bottom: 1px solid var(--line); }
header.top .wrap { display: flex; align-items: center; gap: 16px; padding-top: 12px; padding-bottom: 12px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; min-height: 32px; font-weight: 600; letter-spacing: 0.01em; background: none; border: 0; padding: 2px 0; color: inherit; cursor: pointer; }
.brand-mark { width: 26px; height: 26px; border-radius: 8px; background: linear-gradient(135deg, #dfe3ea, #6d7584); box-shadow: inset 0 1px 0 rgba(255,255,255,0.5), 0 0 0 1px var(--line-strong); flex-shrink: 0; }
.brand-pic { width: 26px; height: 26px; border-radius: 8px; object-fit: cover; border: 1px solid var(--line-strong); flex-shrink: 0; }
.brand-emoji { width: 26px; height: 26px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; background: var(--panel-2); border: 1px solid var(--line-strong); font-size: 15px; flex-shrink: 0; }
.brand small { color: var(--text-3); font-weight: 500; }
.spacer { flex: 1; }
.who { color: var(--text-2); font-size: 13px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
nav.tabs { display: flex; gap: 4px; align-items: center; flex-wrap: wrap; padding: 14px 0 8px; position: relative; }
nav.tabs > button, nav.tabs .more-btn { background: none; border: 1px solid transparent; color: var(--text-2); padding: 7px 12px; border-radius: 999px; cursor: pointer; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; }
nav.tabs > button:hover, nav.tabs .more-btn:hover { color: var(--text); }
nav.tabs > button.on, nav.tabs .more-btn.on { color: var(--text); background: var(--panel-2); border-color: var(--line-strong); font-weight: 500; }
.more-wrap { position: relative; display: inline-flex; }
.more-menu { position: absolute; top: calc(100% + 6px); right: 0; min-width: 210px; background: var(--panel); border: 1px solid var(--line-strong); border-radius: 12px; padding: 6px; box-shadow: 0 12px 32px rgba(0,0,0,0.34); z-index: 25; display: grid; gap: 2px; }
.more-menu button { text-align: left; width: 100%; background: none; border: 0; border-radius: 8px; padding: 8px 10px; color: var(--text-2); cursor: pointer; font-size: 13px; display: flex; align-items: center; justify-content: space-between; }
.more-menu button:hover { background: var(--panel-2); color: var(--text); }
.more-menu button.on { background: var(--accent-soft); color: var(--text); font-weight: 600; }
.guide-head { display: flex; gap: 12px; align-items: flex-start; flex-wrap: wrap; margin-bottom: 14px; }
.guide-head h2 { margin: 0 0 3px; font-size: 19px; font-weight: 600; }
.guide-head p { margin: 0; color: var(--text-2); font-size: 13.5px; }
.guide-list { display: grid; gap: 10px; }
.guide-step { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px; display: grid; gap: 10px; }
.guide-step.open { border-color: var(--accent); }
.guide-step.compact { padding: 10px 14px; gap: 0; }
.guide-step.done { border-color: var(--line); }
.guide-step-summary { font-size: 13px; color: var(--text-2); }
.guide-step-top { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.guide-num { width: 24px; height: 24px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 600; background: var(--panel-2); border: 1px solid var(--line-strong); color: var(--text-2); flex-shrink: 0; }
.guide-step.done .guide-num { background: var(--ok-soft); border-color: var(--ok); color: var(--ok); }
.guide-step-title { font-weight: 600; font-size: 14px; color: var(--text); }
.guide-step-desc { font-size: 13px; color: var(--text-2); margin-left: 34px; }
.co-editor { margin-left: 34px; display: grid; gap: 8px; padding: 10px 12px; background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; }
.need-grid { display: grid; gap: 12px; }
.need-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid var(--line); font-size: 13px; }
.need-row:last-child { border-bottom: 0; }
.usage-line { margin-top: 14px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 12px 16px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 13px; color: var(--text-2); }
.usage-line strong { color: var(--text); }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 32px; background: var(--panel-2); border: 1px solid var(--line-strong); color: var(--text); padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; line-height: 1.2; }
.btn:hover { border-color: var(--accent); background: var(--btn-hover); }
.btn.primary { background: var(--btn-primary-bg); color: var(--btn-primary-fg); border-color: var(--btn-primary-bg); font-weight: 600; }
.btn.primary:hover { background: var(--btn-primary-hover); }
.btn.ghost { background: transparent; }
.btn.small { min-height: 28px; padding: 4px 10px; font-size: 12px; border-radius: 7px; }
.theme-btn { min-width: 28px; padding: 4px 7px; }
.btn.danger { color: var(--danger); }
.btn:disabled { opacity: 0.5; cursor: default; }
input.field, select.field, textarea.field { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 9px; padding: 7px 10px; outline: none; min-width: 0; }
select.field { padding-right: 26px; }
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
details summary { display: inline-flex; align-items: center; min-height: 28px; cursor: pointer; color: var(--text-2); font-size: 12px; margin-top: 4px; }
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
.toast { position: fixed; bottom: 18px; right: 20px; background: var(--panel-2); border: 1px solid var(--line-strong); padding: 8px 14px; border-radius: 10px; font-size: 13px; opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 20; box-shadow: 0 8px 24px rgba(0,0,0,0.28); }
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
.usr-keys-list { display: grid; gap: 6px; margin-bottom: 6px; min-width: 165px; }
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
  .who .who-email { display: none; }
  .brand, .btn, .btn.small, nav.tabs > button, nav.tabs .more-btn, .st-pill, input.field, select.field, details summary { min-height: 44px; }
  .btn.small { padding: 8px 12px; font-size: 13px; }
  .theme-btn { min-width: 44px; min-height: 44px; padding: 8px; }
}
`;

const SCRIPT = `
(function () {
  "use strict";
  var KEY_STORE = "helm-hub-key";
  var state = { key: null, session: null, tab: "overview", issueFilter: "open", reveal: null, webhookSecret: null, webhookDeleted: null, moreOpen: false, companyEditOpen: false, companyIconDraft: null };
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
  // Resolved human names by userId so runs and issues never display raw ULIDs.
  var userNames = {};
  // Company setup tab state.
  var setup = { loading: false, error: "", offline: false, release: 0, at: null, author: null, words: "", saved: [], draft: [], peopleCounts: { everybody: 0, byRole: {} }, canEdit: false, canLock: false, releases: [], releasesLoading: false, candidates: [], candidatesLoading: false, candidatesError: "", pickerOpen: false, pickerTab: "mine", pickerSearch: "", pickerKind: "all", newItemKind: "site", reviewOpen: false, confirmRemovals: false, releaseWords: "", releaseError: "", releasing: false, previewOpen: false, previewRole: "person", search: "", groupFilter: "all", whoFilter: "all", editOpen: {}, expandedGroups: {}, rollbackConfirm: null, step2Visited: false, notice: "", loaded: false };
  // Company apps & approvals tab state.
  var appsSt = { loading: false, error: "", offline: false, apps: [], approvals: [], shotData: {}, isAdmin: false, canEdit: false, search: "", stateFilter: "all", audienceFilter: "all", showAll: false, openDrawer: {}, turnOffMode: {}, releasesByApp: {}, rollbackConfirm: null, actionReason: {}, decisionDraft: {}, possibleOwners: [], lightbox: null };
  // People tab state (filter, offboarding panel, cached users/people/apps).
  var peopleSt = { search: "", role: "all", status: "all", showAll: false, offboardOpen: {}, users: [], people: [], apps: [], error: "", offline: false };
  var root = document.getElementById("app");

  function isEditorSession() { return !!(state.session && (state.session.isAdmin || state.session.role === "editor")); }
  function rememberUserName(id, name) { if (id && name) userNames[id] = name; }
  function userLabel(id) { return (id && userNames[id]) ? userNames[id] : (id ? "Teammate" : "\u2014"); }
  function currentTheme() {
    try {
      var saved = localStorage.getItem("helm-hub-theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch (e) {}
    return "auto";
  }
  function applyTheme(mode) {
    try {
      if (mode === "light" || mode === "dark") {
        document.documentElement.setAttribute("data-theme", mode);
        localStorage.setItem("helm-hub-theme", mode);
      } else {
        document.documentElement.removeAttribute("data-theme");
        localStorage.removeItem("helm-hub-theme");
      }
    } catch (e) {}
  }
  applyTheme(currentTheme());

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
    var res;
    try {
      res = await fetch(path, {
        method: method,
        headers: { authorization: "Bearer " + state.key, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (netErr) {
      var offlineErr = new Error("Could not reach Helm Hub. Check your connection and try again.");
      offlineErr.offline = true;
      throw offlineErr;
    }
    var json = {};
    try { json = await res.json(); } catch (e) {}
    if (!res.ok) {
      var err = new Error(json.error || "HTTP " + res.status);
      err.status = res.status;
      err.issues = json.issues || null;
      err.canForget = json.canForget === true;
      err.data = json;
      throw err;
    }
    return json;
  }

  var STATUS_RE = {
    bad: new RegExp(${JSON.stringify(STATUS_TONE_PATTERNS.bad)}),
    warn: new RegExp(${JSON.stringify(STATUS_TONE_PATTERNS.warn)}),
    ok: new RegExp(${JSON.stringify(STATUS_TONE_PATTERNS.ok)}),
    info: new RegExp(${JSON.stringify(STATUS_TONE_PATTERNS.info)})
  };
  function sharedStatusTone(val) {
    var s = String(val == null ? "" : val).trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
    if (!s) return "";
    if (STATUS_RE.bad.test(s)) return "danger";
    if (STATUS_RE.warn.test(s)) return "warn";
    if (STATUS_RE.ok.test(s)) return "ok";
    if (STATUS_RE.info.test(s)) return "accent";
    return "";
  }
  function statusBadge(s) {
    var tone = sharedStatusTone(s);
    return '<span class="badge ' + tone + '">' + esc(s) + "</span>";
  }
  function sevBadge(s) {
    var tone = sharedStatusTone(s);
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
      [{ label: "Automation" }, { label: "Status" }, { label: "Trigger" }, { label: "Person / device" }, { label: "MCP calls", num: true }, { label: "SQL", num: true }, { label: "Duration", num: true }, { label: "Started" }],
      runs.map(function (r) {
        var who = r.userName || userLabel(r.userId);
        var dev = r.deviceName || (r.deviceId && r.deviceId.indexOf("dev_") === 0 ? "device" : (r.deviceId || ""));
        return "<tr><td><div>" + esc(r.automationName || r.automationId) + ' ' + n1Badge((r.nPlusOneWarnings || []).length) + '</div><div class="mono muted">' + esc(r.automationId) + "</div>" +
          (r.error ? '<div class="dim" style="color:var(--danger)">' + esc(r.error) + "</div>" : "") +
          ((r.nPlusOneWarnings || []).map(function (w) { return '<div class="muted mono">' + esc(w.serverId + "/" + w.tool + " ×" + w.count + " — " + w.message) + "</div>"; }).join("")) +
          "</td><td>" + statusBadge(r.status) + '</td><td class="dim">' + esc(r.triggerKind) +
          '</td><td class="dim">' + esc(who + (dev ? " · " + dev : "")) + '</td><td class="num">' + num(r.mcpCalls) +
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

  /** What is shown once: an invite link (with ready-to-send message), or a key the person made for a device of their own. */
  function revealBannerHtml() {
    var r = state.reveal;
    if (!r) return "";
    var msgHtml = r.readyMessage
      ? '<div style="margin-top:10px"><div class="form-row" style="justify-content:space-between;margin-bottom:4px"><span class="dim" style="font-size:12px">Ready-to-send message</span><button type="button" class="btn small" data-copy="' + esc(r.readyMessage) + '">Copy message</button></div><textarea class="pp-invite-msg" rows="2" readonly aria-label="Ready-to-send invite message">' + esc(r.readyMessage) + "</textarea></div>"
      : "";
    return '<div class="reveal" id="reveal"><h4>' + esc(r.title) + "</h4>" + (r.text ? '<div class="muted" style="margin-bottom:6px">' + esc(r.text) + "</div>" : "") +
      copyLine(r.invite ? "Invite link" : "API key", r.invite ? r.invite.url : r.key) +
      msgHtml +
      '<div style="margin-top:8px"><button type="button" class="btn small" data-act="dismiss-reveal">Done</button></div></div>';
  }
  function until(iso) { return new Date(iso).toLocaleString(); }
  function companyDisplayName() {
    var co = state.session && state.session.company;
    return (co && co.configured && co.name) ? co.name : "our company";
  }
  function revealInvite(email, res, before, personName) {
    var who = (personName || (res.user && res.user.name) || "").trim();
    var greeting = who ? "Hi " + who + ", " : "Hi, ";
    var readyMessage = greeting + "join " + companyDisplayName() + " on Helm using your personal invite link (works once): " + res.invite.url;
    state.reveal = {
      invite: res.invite, title: "Send this link to " + email,
      text: (before ? before + " " : "") + "It works once, until " + until(res.invite.expiresAt) + ", and signs in whoever opens it. Send it to that person only." +
        (res.containerError ? " Their cloud computer has not stopped yet, the Hub keeps trying: " + res.containerError : ""),
      readyMessage: readyMessage,
    };
  }
  function scrollRevealIntoView() {
    setTimeout(function () {
      var el = document.getElementById("reveal");
      if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    }, 20);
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
        (k.kind === "cloud" ? ' <span class="badge">cloud container</span>' : k.deviceKind === "phone" ? ' <span class="badge">phone</span>' : k.deviceKind === "computer" ? ' <span class="badge">computer</span>' : "") + (k.current ? ' <span class="badge ok">this one</span>' : "") + (k.createdByLabel ? ' <span class="muted">· made by ' + esc(k.createdByLabel) + "</span>" : "") + "</span>" +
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
      card("What was done to your account", null, auditTable(res[1].entries, false));
  }

  async function viewAudit() {
    return card("Audit log", null, auditTable((await api("GET", "/api/admin/audit?limit=500")).entries, true));
  }

  function companyProfileEditorHtml(company) {
    var curName = company && company.configured ? company.name : "";
    var curIcon = state.companyIconDraft !== null ? state.companyIconDraft : (company && company.icon ? company.icon : "");
    var safeIconImg = curIcon ? HelmApps.safeImgSrc(curIcon) : "";
    var isImg = !!safeIconImg;
    var preview = isImg
      ? '<img class="brand-pic" alt="Company picture" src="' + esc(safeIconImg) + '">'
      : (curIcon ? '<span class="brand-emoji">' + esc(curIcon) + "</span>" : '<span class="brand-mark"></span>');
    return '<form id="company-profile-form" class="co-editor">' +
      '<div class="form-row">' +
        preview +
        '<input class="field" name="companyName" value="' + esc(curName) + '" placeholder="Company name (e.g. FreshFold Laundry)" maxlength="120" required>' +
        '<input class="field" name="companyIconText" style="flex:0 1 130px" value="' + esc(isImg ? "" : curIcon) + '" placeholder="Icon (optional)" maxlength="8">' +
        '<label class="btn small" style="cursor:pointer">Upload picture<input type="file" accept="image/png,image/jpeg,image/webp" data-company-pic="1" style="display:none"></label>' +
        (curIcon ? '<button type="button" class="btn small ghost" data-act="company-clear-icon">Remove picture</button>' : "") +
        '<button type="submit" class="btn primary small">Save</button>' +
      "</div>" +
      '<div class="muted" style="font-size:12px">Shown on invite links, in Helm Settings, Apps, and on phones.</div>' +
    "</form>";
  }

  async function viewOverview() {
    if (state.session.isAdmin) {
      var o = await api("GET", "/api/admin/overview");
      (o.usage && o.usage.byUser || []).forEach(function (r) { rememberUserName(r.userId, r.userName); });
      var company = o.company || (state.session && state.session.company) || { name: "Helm Hub", icon: "", configured: false };
      if (state.session) state.session.company = company;
      var setupInfo = o.setup || { release: 0, itemCount: 0, hasCompanyTool: false };
      var approvals = Array.isArray(o.pendingApprovals) ? o.pendingApprovals : [];
      var openIssues = Array.isArray(o.openIssueItems) ? o.openIssueItems : [];
      var notJoined = Array.isArray(o.peopleNotJoined) ? o.peopleNotJoined : [];
      var startupIssues = Array.isArray(o.startupIssues) ? o.startupIssues : [];
      var step1Done = !!company.configured;
      var step2Done = !!setupInfo.hasCompanyTool;
      var step3Done = !!(setupInfo.release > 0 && setupInfo.itemCount > 0);
      var step4Done = !!(o.users && o.users.active > 0);
      var doneCount = (step1Done ? 1 : 0) + (step2Done ? 1 : 0) + (step3Done ? 1 : 0) + (step4Done ? 1 : 0);
      var allDone = doneCount === 4;
      var html = "";

      if (startupIssues.length > 0) {
        html += '<div class="card" style="margin-bottom:14px;border-color:rgba(255,138,138,0.55);background:var(--danger-soft)" role="alert">' +
          '<div class="head"><span class="badge danger">Startup check needs attention</span><span class="spacer"></span><span class="muted" style="font-size:12px">Other Hub features are still running</span></div>' +
          '<div class="body" style="display:grid;gap:8px">' +
            startupIssues.map(function (it) {
              return '<div><strong>' + esc(it.summary || "Startup check failed.") + '</strong>' +
                (it.detail ? '<div class="mono muted" style="font-size:12px;margin-top:2px;overflow-wrap:anywhere">' + esc(it.detail) + "</div>" : "") +
              "</div>";
            }).join("") +
            '<div class="dim" style="font-size:12.5px">Check the server log and restart the Hub once the underlying problem is fixed.</div>' +
          "</div></div>";
      }

      if (!allDone) {
        var nextStep = !step1Done ? 1 : !step2Done ? 2 : !step3Done ? 3 : 4;
        html += '<div class="guide-head">' +
          '<div style="flex:1 1 280px">' +
            '<h2>' + (step1Done ? "Finish setting up " + esc(company.name) : "Set up your company on Helm") + "</h2>" +
            '<p>Four quick steps to get your team started.</p>' +
          "</div>" +
          '<span class="badge accent">' + doneCount + " of 4 done</span>" +
        "</div>";

        var renderGuideStep = function (n, title, done, doneSummary, openDesc, actionHtml, extraHtml) {
          var isNext = !done && nextStep === n;
          if (done) {
            return '<div class="guide-step done compact">' +
              '<div class="guide-step-top">' +
                '<span class="guide-num">\u2713</span>' +
                '<span class="guide-step-title">' + esc(title) + "</span>" +
                '<span class="guide-step-summary">' + doneSummary + "</span>" +
                '<span class="spacer"></span>' +
                actionHtml +
              "</div>" +
              (extraHtml || "") +
            "</div>";
          }
          if (!isNext) {
            return '<div class="guide-step compact">' +
              '<div class="guide-step-top">' +
                '<span class="guide-num">' + n + "</span>" +
                '<span class="guide-step-title" style="color:var(--text-2);font-weight:500">' + esc(title) + "</span>" +
                '<span class="spacer"></span>' +
                actionHtml +
              "</div>" +
            "</div>";
          }
          return '<div class="guide-step open">' +
            '<div class="guide-step-top">' +
              '<span class="guide-num" style="background:var(--accent-soft);border-color:var(--accent);color:var(--accent)">' + n + "</span>" +
              '<span class="guide-step-title">' + esc(title) + "</span>" +
              '<span class="badge accent">Next</span>' +
              '<span class="spacer"></span>' +
              actionHtml +
            "</div>" +
            '<div class="guide-step-desc">' + openDesc + "</div>" +
            (extraHtml || "") +
          "</div>";
        };

        html += '<div class="guide-list">';
        html += renderGuideStep(
          1,
          "Name your company",
          step1Done,
          esc(company.name),
          "Give your company a name (and an optional small picture) so people recognize invites and company apps.",
          step1Done ? '<button type="button" class="btn small ghost" data-act="toggle-company-edit">' + (state.companyEditOpen ? "Close" : "Change") + "</button>" : "",
          !step1Done || state.companyEditOpen ? companyProfileEditorHtml(company) : ""
        );
        html += renderGuideStep(
          2,
          "Connect a company tool",
          step2Done,
          "Connected",
          "Add a shared tool in Company setup so apps work with each person\u2019s own sign-in.",
          '<button type="button" class="btn small ' + (nextStep === 2 ? "primary" : "ghost") + '" data-act="guide-connect-tool">' + (step2Done ? "Manage" : "Add a company tool") + "</button>",
          ""
        );
        html += renderGuideStep(
          3,
          "Pick what everybody gets",
          step3Done,
          setupInfo.itemCount + (setupInfo.itemCount === 1 ? " item live" : " items live"),
          "Choose the apps, tools, sites, and habits everyone gets on day one, then release it.",
          '<button type="button" class="btn small ' + (nextStep === 3 ? "primary" : "ghost") + '" data-tab="setup">' + (step3Done ? "Open setup" : "Set up day one") + "</button>",
          ""
        );
        html += renderGuideStep(
          4,
          "Invite people",
          step4Done,
          num(o.users.active) + (o.users.active === 1 ? " person" : " people"),
          "Make a one-time invite link for each teammate so they can join in a minute.",
          '<button type="button" class="btn small ' + (nextStep === 4 ? "primary" : "ghost") + '" data-tab="users">' + (step4Done ? "Manage" : "Invite people") + "</button>",
          ""
        );
        html += "</div>";
      } else {
        html += '<div class="guide-head">' +
          '<div style="flex:1 1 280px">' +
            '<h2>' + esc(company.name) + "</h2>" +
            '<p>What needs attention right now.</p>' +
          "</div>" +
          '<button type="button" class="btn small ghost" data-act="toggle-company-edit">' + (state.companyEditOpen ? "Close" : "Company name &amp; picture") + "</button>" +
        "</div>";
        if (state.companyEditOpen) {
          html += '<div style="margin-bottom:14px">' + companyProfileEditorHtml(company) + "</div>";
        }

        var needsAnything = approvals.length > 0 || (o.openIssues || 0) > 0 || notJoined.length > 0 || startupIssues.length > 0;
        if (!needsAnything) {
          html += '<div class="card"><div class="body" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">' +
            '<span class="badge ok">All clear</span>' +
            '<span>No approvals waiting, no open issues, and everyone invited has joined Helm.</span>' +
          "</div></div>";
        } else {
          html += '<div class="need-grid">';
          if (approvals.length > 0) {
            html += card("Waiting for approval", approvals.length,
              approvals.map(function (a) {
                return '<div class="need-row"><strong>' + esc(a.name) + '</strong><span class="dim">shared by ' + esc(a.authorName) + "</span>" +
                  '<span class="spacer"></span><span class="muted">' + ago(a.submittedAt) + '</span>' +
                  '<button type="button" class="btn small primary" data-tab="apps">Review</button></div>';
              }).join(""));
          }
          if ((o.openIssues || 0) > 0) {
            var issueRows = openIssues.length
              ? openIssues.map(function (i) {
                  return '<div class="need-row">' + sevBadge(i.severity) + '<strong>' + esc(i.title) + '</strong>' +
                    '<span class="spacer"></span><span class="muted">' + ago(i.createdAt) + '</span>' +
                    '<button type="button" class="btn small" data-tab="issues">Open</button></div>';
                }).join("")
              : '<div class="need-row"><span>' + num(o.openIssues) + ' open issue(s) reported.</span><span class="spacer"></span><button type="button" class="btn small" data-tab="issues">Open Issues</button></div>';
            html += card("Broken things", o.openIssues, issueRows);
          }
          if (notJoined.length > 0) {
            html += card("People without Helm yet", notJoined.length,
              notJoined.slice(0, 8).map(function (p) {
                return '<div class="need-row"><strong>' + esc(p.name) + '</strong><span class="muted">' + esc(p.email) + '</span>' +
                  '<span class="spacer"></span><button type="button" class="btn small" data-tab="users">Open People</button></div>';
              }).join(""));
          }
          html += "</div>";
        }
      }

      var tot = (o.usage && o.usage.totals) || { estimatedCostUsd: 0, inputTokens: 0, outputTokens: 0, requests: 0 };
      if (allDone || tot.requests > 0) {
        html += '<div class="usage-line">' +
          '<span>Usage this month:</span>' +
          '<strong>' + usd(tot.estimatedCostUsd) + "</strong>" +
          '<span>\u00b7 ' + num(tot.requests) + (tot.requests === 1 ? " request" : " requests") + "</span>" +
          '<span>\u00b7 ' + num((tot.inputTokens || 0) + (tot.outputTokens || 0)) + " tokens</span>" +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn small ghost" data-tab="usage">Open Usage</button>' +
        "</div>";
      }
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

  function renderUsersHtml(users, people, companyApps) {
    var ui = { esc: esc, usd: usd, ago: ago, num: num, kpi: kpi };
    var activity = {};
    (people || []).forEach(function (p) { activity[p.userId] = p; rememberUserName(p.userId, p.name); });
    (users || []).forEach(function (u) { rememberUserName(u.id, u.name); });
    var appsList = Array.isArray(companyApps) ? companyApps : [];
    var editorsAndAdmins = (users || []).filter(function (u) { return !u.disabled && (u.role === "admin" || u.role === "editor"); });
    var filtered = HelmPeople.filterUsers(users || [], activity, appsList, peopleSt);
    var limit = peopleSt.showAll ? filtered.length : 25;
    var shown = filtered.slice(0, limit);

    var html = "";
    if (peopleSt.offline) {
      html += '<div class="st-offline" role="status"><strong>You\u2019re offline.</strong> Showing the last loaded people list.<span class="spacer"></span><button type="button" class="btn small" data-act="refresh">Try again</button></div>';
    }
    if (peopleSt.error) {
      html += '<div class="st-err-card" role="alert"><div><strong>Could not load People.</strong> ' + esc(peopleSt.error) + '</div><span class="spacer"></span><button type="button" class="btn small" data-act="refresh">Try again</button></div>';
    }
    html += card("Invite someone", null, '<div class="body"><form id="create-user" class="usr-create-grid">' +
      '<div class="form-row">' +
        '<input class="field" name="email" type="email" placeholder="Work email" aria-label="Work email" required>' +
        '<input class="field" name="name" placeholder="Name" aria-label="Name" maxlength="120">' +
        '<select class="field" name="role" aria-label="Role" style="flex:0 1 320px">' + HelmPeople.roleOptionsDetailed("person") + "</select>" +
        '<button class="btn primary" type="submit">Make invite link</button>' +
      "</div>" +
      '<details class="pp-invite-limits"><summary>Limits</summary>' +
        '<div class="usr-create-grid">' +
          '<div class="form-row">' +
            '<input class="field" name="providers" placeholder="Allowed providers (comma, blank = all)">' +
            '<select class="field" name="accountAccess" aria-label="Accounts this person may use" style="flex:0 1 240px">' + accessOptions() + "</select>" +
          "</div>" +
          '<div class="form-row">' +
            '<input class="field" name="limit5hUsd" type="number" min="0" step="0.01" placeholder="5h USD Limit ($)">' +
            '<input class="field" name="limitWeeklyUsd" type="number" min="0" step="0.01" placeholder="Weekly (7d) USD Limit ($)">' +
            '<input class="field" name="limitMonthlyUsd" type="number" min="0" step="0.01" placeholder="Monthly USD Limit ($)">' +
            '<input class="field" name="limit" type="number" min="0" placeholder="Monthly token limit">' +
          "</div>" +
        "</div>" +
      "</details></form>" + (state.reveal ? '<div style="margin-top:12px">' + revealBannerHtml() + "</div>" : "") + "</div>");
    html += '<div style="height:14px"></div>';
    html += '<div class="st-bar">' +
      '<input class="field" data-people-search="1" value="' + esc(peopleSt.search || "") + '" placeholder="Search people by name, email, role, or app\u2026">' +
      '<select class="field" style="flex:0 1 150px" data-people-role-filter="1">' +
        '<option value="all"' + (peopleSt.role === "all" ? " selected" : "") + '>All roles</option>' +
        '<option value="person"' + (peopleSt.role === "person" ? " selected" : "") + '>Person</option>' +
        '<option value="editor"' + (peopleSt.role === "editor" ? " selected" : "") + '>Editor</option>' +
        '<option value="admin"' + (peopleSt.role === "admin" ? " selected" : "") + '>Admin</option>' +
      "</select>" +
      '<select class="field" style="flex:0 1 170px" data-people-status-filter="1">' +
        '<option value="all"' + (peopleSt.status === "all" ? " selected" : "") + '>Active &amp; left</option>' +
        '<option value="active"' + (peopleSt.status === "active" ? " selected" : "") + '>Active only</option>' +
        '<option value="left"' + (peopleSt.status === "left" ? " selected" : "") + '>Left the company</option>' +
      "</select></div>";

    var rows = shown.map(function (u) {
      var tokens = (u.usage ? u.usage.inputTokens + u.usage.outputTokens : 0);
      var summary = formatUserLimitsSummary(u);
      var person = activity[u.id];
      var owned = Array.isArray(person && person.ownedApps)
        ? person.ownedApps
        : appsList.filter(function (a) { return a.ownerId === u.id; });
      var keyList = (u.keys || []).length
        ? '<div class="usr-keys-list">' + u.keys.map(function (k) { return renderKeyRow(k, "admin"); }).join("") + "</div>"
        : u.disabled ? "" : '<div class="muted">Nobody is signed in' + (u.invite && !u.invite.usedAt ? ". Invited until " + esc(until(u.invite.expiresAt)) : "") + "</div>";
      var btn = function (act, label, tone) { return '<button type="button" class="btn small ' + (tone || "") + '" data-act="' + act + '" data-user="' + esc(u.id) + '" data-email="' + esc(u.email) + '">' + label + "</button>"; };
      var gone = !u.disabled ? "" : '<div class="muted">' + (u.deleteAt ? "Everything is deleted on " + esc(until(u.deleteAt)) : "The data stays until you delete the account") + "</div>";
      var offboardHtml = !u.disabled && peopleSt.offboardOpen[u.id] ? HelmPeople.offboardPanel(u, owned, editorsAndAdmins, ui) : "";
      var roleVal = HelmPeople.normalizeRole(u.role);
      return '<tr><td><div><strong>' + esc(u.name) + "</strong> " + (u.disabled ? '<span class="badge danger">Left the company</span>' : "") + '</div><div class="muted">' + esc(u.email) + "</div>" + gone + (person ? HelmPeople.activity(person, ui) : "") +
        (u.allowedProviders && u.allowedProviders.length ? '<div class="muted">providers: ' + esc(u.allowedProviders.join(", ")) + "</div>" : "") + "</td>" +
        '<td><div class="pp-role-box">' +
          (!u.disabled
            ? '<select class="field" aria-label="Role for ' + esc(u.name) + '" data-role-for="' + esc(u.id) + '">' + HelmPeople.roleOptions(roleVal) + "</select>"
            : '<span class="badge ' + HelmPeople.roleBadgeTone(roleVal) + '">' + esc(HelmPeople.roleLabel(roleVal)) + "</span>") +
        "</div></td>" +
        "<td>" + HelmPeople.appsCell(u, person, appsList, ui) + "</td>" +
        "<td>" + keyList + "</td>" +
        '<td><div class="usr-limits-summary">' + esc(summary) + "</div>" +
          '<details class="pp-limits-details"><summary>Edit budgets &amp; limits</summary>' +
          '<div class="usr-limits-grid" style="margin-top:6px">' +
            '<label class="usr-lim-field"><span>5h USD ($)</span><input class="field" type="number" min="0" step="0.01" data-limit-5h-for="' + esc(u.id) + '" value="' + esc(u.limit5hUsd == null ? "" : u.limit5hUsd) + '" placeholder="\u221e"></label>' +
            '<label class="usr-lim-field"><span>7d USD ($)</span><input class="field" type="number" min="0" step="0.01" data-limit-weekly-for="' + esc(u.id) + '" value="' + esc(u.limitWeeklyUsd == null ? "" : u.limitWeeklyUsd) + '" placeholder="\u221e"></label>' +
            '<label class="usr-lim-field"><span>Mo USD ($)</span><input class="field" type="number" min="0" step="0.01" data-limit-monthly-for="' + esc(u.id) + '" value="' + esc(u.limitMonthlyUsd == null ? "" : u.limitMonthlyUsd) + '" placeholder="\u221e"></label>' +
            '<label class="usr-lim-field"><span>Mo Tokens</span><input class="field" type="number" min="0" data-limit-for="' + esc(u.id) + '" value="' + esc(u.monthlyTokenLimit == null ? "" : u.monthlyTokenLimit) + '" placeholder="\u221e"></label>' +
          "</div>" +
          '<label class="usr-lim-field" style="margin-top:5px"><span>Allowed providers</span><input class="field" data-providers-for="' + esc(u.id) + '" value="' + esc((u.allowedProviders || []).join(", ")) + '" placeholder="all (comma-separated slugs)"></label>' +
          '<label class="usr-lim-field" style="margin-top:5px"><span>Accounts</span><select class="field" data-access-for="' + esc(u.id) + '">' + accessOptions(u.accountAccess) + "</select></label>" +
          '<div class="usr-limits-foot"><button type="button" class="btn small" data-act="save-limit" data-user="' + esc(u.id) + '">Save limits</button></div></details></td>' +
        '<td class="num"><div>' + usd(u.usage ? u.usage.estimatedCostUsd : 0) + '</div><div class="muted" style="font-size:11.5px">' + num(tokens) + " tok</div></td>" +
        '<td><div class="usr-key-actions" style="flex-wrap:wrap">' + (u.disabled
          ? btn("user-enable", "Enable") + btn("user-delete", "Delete now", "danger")
          : btn("user-reset", (u.keys || []).length ? "Reset" : "New invite") + btn("user-offboard", "Left the company", "danger")) + "</div></td></tr>" +
        (offboardHtml ? '<tr class="pp-offboard-row"><td colspan="7">' + offboardHtml + "</td></tr>" : "");
    });

    var emptyMsg = (users || []).length ? "No people match that search or filter." : "Nobody yet. Invite the first person above.";
    var moreHtml = filtered.length > limit ? '<div class="st-more"><button type="button" class="btn small" data-act="people-show-more">Show all ' + filtered.length + " people</button></div>" : "";
    html += card("People", filtered.length + (filtered.length !== (users || []).length ? " of " + (users || []).length : ""), table(
      [{ label: "Person & last seen" }, { label: "Role" }, { label: "Apps" }, { label: "Devices" }, { label: "Budgets & limits" }, { label: "Month usage", num: true }, { label: "" }],
      rows,
      emptyMsg
    ) + moreHtml) + '<p class="muted">The Hub shows you when and how much, never what someone wrote.</p>';
    return html;
  }

  function paintPeople() {
    var host = document.getElementById("people-root");
    if (host) host.innerHTML = renderUsersHtml(peopleSt.users, peopleSt.people, peopleSt.apps);
  }

  async function viewUsers() {
    peopleSt.error = "";
    peopleSt.offline = typeof navigator !== "undefined" && navigator.onLine === false;
    try {
      var res = await Promise.all([
        api("GET", "/api/admin/users"),
        api("GET", "/api/admin/people"),
        api("GET", "/api/apps").catch(function () { return { items: [] }; }),
      ]);
      peopleSt.users = res[0].users || [];
      peopleSt.people = res[1].people || [];
      peopleSt.apps = res[2].items || [];
      peopleSt.offline = false;
    } catch (e) {
      if (e && e.offline) peopleSt.offline = true;
      else peopleSt.error = e.message || "Could not load people";
    }
    return '<div id="people-root">' + renderUsersHtml(peopleSt.users, peopleSt.people, peopleSt.apps) + "</div>";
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
        '<span class="spacer"></span><span class="muted">' + esc(i.userName || (i.userId ? userLabel(i.userId) : "Admin")) + " · " + ago(i.createdAt) + "</span></div>" +
        "<h4>" + esc(i.title) + '</h4><div class="desc">' + esc(i.description) + "</div>" +
        (i.attachments || []).map(attachmentView).join("") +
        '<div class="actions">' + ["open", "acknowledged", "resolved"].map(function (s) {
          return '<button class="btn small ' + (i.status === s ? "primary" : "") + '" data-act="issue-status" data-issue="' + esc(i.id) + '" data-status="' + s + '"' + (i.status === s ? " disabled" : "") + ">" + s + "</button>";
        }).join("") + "</div></div>";
    }).join("") : '<div class="empty">No issues here</div>';
    return '<div class="filters">' + filters + "</div>" + card("Issue & feedback reports", data.issues.length, list);
  }

  // ---- Company Setup & Company Apps views ---------------------------------

  function setupHelpers() { return { card: card, kpi: kpi, num: num, ago: ago, esc: esc }; }

  function paintSetup() {
    var host = document.getElementById("setup-root");
    if (host) host.innerHTML = HelmSetup.render(setup, setupHelpers());
  }

  async function loadSetupCandidates() {
    setup.candidatesLoading = true;
    setup.candidatesError = "";
    paintSetup();
    try {
      var res = await api("GET", "/api/setup/candidates");
      setup.candidates = (res.items || []).map(function (c) {
        var norm = HelmSetup.normalizeItem(c);
        norm.hasSecrets = !!c.hasSecrets;
        return norm;
      });
    } catch (e) {
      if (e && e.status === 404) {
        setup.candidates = [];
      } else {
        setup.candidatesError = e.message || "Could not load your items.";
      }
    } finally {
      setup.candidatesLoading = false;
      paintSetup();
    }
  }

  async function loadSetupData() {
    setup.loading = !setup.loaded;
    setup.error = "";
    setup.offline = typeof navigator !== "undefined" && navigator.onLine === false;
    setup.canEdit = isEditorSession();
    setup.canLock = !!(state.session && state.session.isAdmin);
    try {
      var res = await api("GET", "/api/setup");
      var rawItems = (res.doc && Array.isArray(res.doc.items)) ? res.doc.items : (res.items || []);
      var items = rawItems.map(HelmSetup.normalizeItem);
      setup.release = Number(res.release || 0);
      setup.at = res.at || null;
      setup.author = res.author || null;
      setup.words = res.words || "";
      setup.saved = items;
      setup.draft = JSON.parse(JSON.stringify(items));
      if (res.peopleCounts) {
        setup.peopleCounts = res.peopleCounts;
      } else if (state.session && state.session.isAdmin) {
        var uRes = await api("GET", "/api/admin/users").catch(function () { return { users: [] }; });
        var activeU = (uRes.users || []).filter(function (u) { return !u.disabled; });
        var byRole = { person: 0, editor: 0, admin: 0 };
        activeU.forEach(function (u) {
          var r = HelmPeople.normalizeRole(u.role);
          byRole[r] = (byRole[r] || 0) + 1;
        });
        setup.peopleCounts = { everybody: activeU.length, byRole: byRole };
      }
      setup.offline = false;
      setup.loaded = true;
      setup.releasesLoading = true;
      api("GET", "/api/setup/releases?limit=25").then(function (rData) {
        setup.releases = rData.releases || [];
        setup.releasesLoading = false;
        paintSetup();
      }).catch(function () {
        setup.releases = [];
        setup.releasesLoading = false;
        paintSetup();
      });
    } catch (e) {
      if (e && e.offline) setup.offline = true;
      else setup.error = e.message || "Could not load Company setup.";
    } finally {
      setup.loading = false;
    }
  }

  async function viewSetup() {
    await loadSetupData();
    return '<div id="setup-root">' + HelmSetup.render(setup, setupHelpers()) + "</div>";
  }

  function paintApps() {
    var host = document.getElementById("apps-root");
    if (host) host.innerHTML = HelmApps.render(appsSt, setupHelpers());
    var badge = document.querySelector('[data-tab="apps"] .tab-badge');
    if (badge) {
      var n = (appsSt.approvals || []).length;
      badge.textContent = n ? String(n) : "";
      badge.classList.toggle("hidden", !n);
    }
  }

  function hydrateApprovalShots(approvals) {
    if (!state.key || typeof fetch !== "function" || typeof FileReader !== "function") return;
    var keyAtStart = state.key;
    (approvals || []).forEach(function (appr) {
      (appr.screenshots || []).forEach(function (src) {
        if (!/^\\/api\\/images\\/[0-9a-f]{64}$/.test(String(src || "")) || appsSt.shotData[src]) return;
        appsSt.shotData[src] = "";
        fetch(src, { headers: { Authorization: "Bearer " + keyAtStart } })
          .then(function (r) { return r.ok ? r.blob() : null; })
          .then(function (blob) {
            if (!blob || state.key !== keyAtStart) return;
            var reader = new FileReader();
            reader.onload = function () {
              if (state.key !== keyAtStart) return;
              var safe = HelmApps.safeImgSrc(reader.result);
              if (safe) {
                appsSt.shotData[src] = safe;
                paintApps();
              }
            };
            reader.readAsDataURL(blob);
          })
          .catch(function () {});
      });
    });
  }

  async function loadAppsData() {
    appsSt.loading = true;
    appsSt.error = "";
    appsSt.offline = typeof navigator !== "undefined" && navigator.onLine === false;
    appsSt.isAdmin = !!(state.session && state.session.isAdmin);
    appsSt.canEdit = isEditorSession();
    try {
      var reqs = [
        api("GET", "/api/apps").catch(function (e) { if (e && e.status === 404) return { items: [] }; throw e; }),
        api("GET", "/api/approvals").catch(function (e) { if (e && (e.status === 404 || e.status === 403)) return { items: [] }; throw e; }),
      ];
      if (appsSt.isAdmin) {
        reqs.push(api("GET", "/api/admin/users").catch(function () { return { users: [] }; }));
      }
      var res = await Promise.all(reqs);
      appsSt.apps = res[0].items || [];
      appsSt.approvals = res[1].items || [];
      hydrateApprovalShots(appsSt.approvals);
      if (res[2] && res[2].users) {
        appsSt.possibleOwners = res[2].users
          .filter(function (u) { return !u.disabled && (u.role === "admin" || u.role === "editor"); })
          .map(function (u) { return { id: u.id, name: u.name, role: HelmPeople.roleLabel(u.role) }; });
      }
      appsSt.offline = false;
    } catch (e) {
      if (e && e.offline) appsSt.offline = true;
      else appsSt.error = e.message || "Could not load Company apps.";
    } finally {
      appsSt.loading = false;
    }
  }

  async function viewApps() {
    await loadAppsData();
    return '<div id="apps-root">' + HelmApps.render(appsSt, setupHelpers()) + "</div>";
  }

  async function loadAppReleases(hubAppId) {
    appsSt.releasesByApp[hubAppId] = { loading: true, items: [], error: "" };
    paintApps();
    try {
      var res = await api("GET", "/api/apps/" + encodeURIComponent(hubAppId) + "/releases");
      appsSt.releasesByApp[hubAppId] = { loading: false, items: res.releases || [], error: "" };
    } catch (e) {
      appsSt.releasesByApp[hubAppId] = { loading: false, items: [], error: e.message || "Could not load releases" };
    }
    paintApps();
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
      var factsLine = p && p.facts && p.facts.summary ? '<div class="dim" style="margin:6px 0 10px;font-size:12.5px">' + esc(p.facts.summary) + "</div>" : "";
      var body = p
        ? '<div class="body"><div class="grid kpis">' +
            kpi("Status", statusBadge(p.status === "running" ? "ok" : p.status === "error" ? "error" : p.status), "Container " + esc(p.containerName)) +
            kpi("Region", esc(p.region), "Where it runs") +
            storageKpi +
          "</div>" +
          factsLine +
          copyLine("Cloud computer URL", p.proxyUrl) +
          xferHtml +
          '<div class="form-row" style="margin-top:12px"><button class="btn" data-act="cloud-my-restart">Restart my cloud computer</button></div>' +
          (p.lastError ? '<div class="err">' + esc(p.lastError) + "</div>" : "") +
          "</div>"
        : '<div class="body"><p class="dim" style="margin-top:0">No cloud computer started yet. Pick a region (or leave Auto for nearest) and start one now.</p>' +
          '<form id="cloud-my-ensure" class="form-row">' +
          '<select class="field" name="region"><option value="">Auto (nearest region)</option>' + regionOpts + "</select>" +
          '<button class="btn primary" type="submit">Start my cloud computer</button></form>' + xferHtml + "</div>";
      return card("My cloud computer", null, body);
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
      kpi("Hosts", num(hosts.length), hosts.filter(function (h) { return h.enabled; }).length + " enabled") +
      kpi("Cloud computers", num(pods.length), runningCount + " running") +
      kpi("Total capacity", num(totalCap), Math.max(0, totalCap - pods.length) + " free slots") +
      "</div>";

    var addHostCard = card("Register a cloud computer host", null,
      '<div class="body"><form id="create-cloud-host" class="form-row">' +
      '<input class="field" name="region" placeholder="Region (e.g. office, us-east-1)" required>' +
      '<input class="field" name="label" placeholder="Label (e.g. Office PC, Mumbai #1)" required>' +
      '<input class="field" name="endpointUrl" placeholder="Agent URL (e.g. http://100.101.102.103:4444)" required>' +
      '<input class="field" name="agentToken" type="password" placeholder="Agent shared secret token" required>' +
      '<button class="btn primary" type="submit">Add host</button></form></div>');

    var hostsTable = table(
      [{ label: "Region" }, { label: "Label" }, { label: "Endpoint" }, { label: "Pods", num: true }, { label: "Health" }, { label: "Actions" }],
      hosts.map(function (h) {
        var health = h.lastHealthError ? '<span class="badge danger">problem</span><div class="dim" style="color:var(--danger);font-size:12px">' + esc(h.lastHealthError) + "</div>"
          : h.lastHealthAt ? '<span class="badge ok">ok · ' + ago(h.lastHealthAt) + "</span>" : '<span class="muted">not checked</span>';
        return '<tr><td class="mono">' + esc(h.region) + "</td><td>" + esc(h.label) + (h.enabled ? "" : ' <span class="badge warn">disabled</span>') +
          '</td><td class="mono dim">' + esc(h.endpointUrl) + '</td><td class="num">' + num(h.activePods) + " / " + num(h.maxPods) +
          "</td><td>" + health + '</td><td><div class="form-row" style="gap:4px">' +
          '<button class="btn small" data-act="cloud-host-health" data-host="' + esc(h.id) + '">Check</button>' +
          '<button class="btn small" data-act="cloud-host-toggle" data-host="' + esc(h.id) + '" data-enabled="' + (h.enabled ? "1" : "0") + '">' + (h.enabled ? "Disable" : "Enable") + "</button>" +
          '<button class="btn small danger" data-act="cloud-host-delete" data-host="' + esc(h.id) + '">Remove</button>' +
          "</div></td></tr>";
      }),
      "No hosts registered yet. Set a machine up as in deploy/cloud-pods/README.md and register it above."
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
          '</td><td><div class="mono dim">' + esc(p.containerName) + "</div>" + (p.facts && p.facts.summary ? '<div class="dim" style="font-size:12px">' + esc(p.facts.summary) + "</div>" : "") + '</td><td><div class="form-row" style="gap:4px">' +
          '<button class="btn small" data-act="cloud-pod-restart" data-user="' + esc(u.id) + '">Restart</button>' +
          '<button class="btn small" data-act="cloud-pod-stop" data-user="' + esc(u.id) + '">Stop</button>' +
          '<button class="btn small danger" data-act="cloud-pod-delete" data-user="' + esc(u.id) + '">Delete</button>' +
          "</div></td></tr>";
      }),
      "No users yet"
    );

    return summary + addHostCard + '<div style="height:14px"></div>' + card("Cloud computer hosts", hosts.length, hostsTable) +
      '<div style="height:14px"></div>' + card("Team cloud computers", pods.length, podsTable);
  }

  var VIEWS = { overview: viewOverview, account: viewAccount, providers: viewProviders, users: viewUsers, setup: viewSetup, apps: viewApps, cloud: viewCloud, usage: viewUsage, automations: viewAutomations, events: viewEvents, issues: viewIssues, audit: viewAudit };
  var PRIMARY_TABS = ["overview", "setup", "apps", "users", "usage", "issues"];
  var MORE_TABS = ["providers", "cloud", "automations", "events", "audit", "account"];
  var LABELS = { overview: "Overview", setup: "Company setup", apps: "Apps", account: "Your account", providers: "Providers", users: "People", cloud: "Cloud computers", usage: "Usage", automations: "Automations & runs", events: "Events", issues: "Issues", audit: "Audit log" };
  var ADMIN_TABS = { providers: true, users: true, audit: true };
  function hasTab(t) { return ADMIN_TABS[t] ? state.session.isAdmin : t === "account" ? !!state.session.user : true; }

  function brandHtml(s) {
    var co = s && s.company;
    var hasCo = !!(co && co.configured && co.name);
    var icon = co && co.icon ? String(co.icon).trim() : "";
    var safeIconImg = icon ? HelmApps.safeImgSrc(icon) : "";
    var mark = safeIconImg
      ? '<img class="brand-pic" alt="" src="' + esc(safeIconImg) + '">'
      : icon
        ? '<span class="brand-emoji" aria-hidden="true">' + esc(icon) + "</span>"
        : '<div class="brand-mark"></div>';
    var title = hasCo ? esc(co.name) + ' <small>Helm Hub</small>' : 'Helm Hub <small>' + esc(s.hubVersion) + "</small>";
    return '<button type="button" class="brand" data-tab="overview">' + mark + "<span>" + title + "</span></button>";
  }

  function shell() {
    var s = state.session;
    var primary = PRIMARY_TABS.filter(hasTab);
    var more = MORE_TABS.filter(hasTab);
    var activeTab = state.tab;
    var activeInMore = more.indexOf(activeTab) >= 0;
    var pendingApprovals = (appsSt.approvals || []).length;
    var roleText = s.isAdmin ? "admin" : (s.role === "editor" ? "editor" : "");
    var themeMode = currentTheme();
    var isLight = themeMode === "light";
    var themeTitle = isLight ? "Switch to dark theme" : "Switch to light theme";
    var themeIcon = isLight
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>';
    var moreHtml = more.length
      ? '<div class="more-wrap">' +
          '<button type="button" class="more-btn ' + (activeInMore ? "on" : "") + '" data-act="toggle-more" aria-expanded="' + (state.moreOpen ? "true" : "false") + '">' +
            (activeInMore ? "More \u00b7 " + esc(LABELS[activeTab]) : "More") + ' <span aria-hidden="true">\u25be</span>' +
          "</button>" +
          (state.moreOpen
            ? '<div class="more-menu" role="menu">' + more.map(function (t) {
                return '<button type="button" role="menuitem" data-tab="' + t + '" class="' + (activeTab === t ? "on" : "") + '">' + esc(LABELS[t]) + "</button>";
              }).join("") + "</div>"
            : "") +
        "</div>"
      : "";
    root.innerHTML = '<header class="top"><div class="wrap">' + brandHtml(s) +
      '<div class="spacer"></div><div class="who">' + (s.user ? esc(s.user.name) + ' <span class="muted who-email">' + esc(s.user.email) + "</span>" : "Admin") +
      (roleText ? ' <span class="badge accent">' + esc(roleText) + "</span>" : "") +
      '<button class="btn small ghost theme-btn" data-act="toggle-theme" aria-label="' + themeTitle + '" title="' + themeTitle + '">' + themeIcon + "</button>" +
      '<button class="btn small" data-act="refresh">Refresh</button><button class="btn small ghost" data-act="logout">Sign out</button></div></div></header>' +
      '<div class="wrap"><nav class="tabs" aria-label="Hub sections">' + primary.map(function (t) {
        var extra = t === "apps" ? ' <span class="badge warn tab-badge' + (pendingApprovals ? "" : " hidden") + '">' + (pendingApprovals || "") + "</span>" : "";
        return '<button data-tab="' + t + '" class="' + (activeTab === t ? "on" : "") + '">' + LABELS[t] + extra + "</button>";
      }).join("") + moreHtml +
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
      if (state.session && state.session.user) rememberUserName(state.session.user.id, state.session.user.name);
      saveKey(key);
      if (state.session && state.session.isAdmin) {
        api("GET", "/api/approvals").then(function (r) { appsSt.approvals = r.items || []; paintApps(); }).catch(function () {});
      }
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
        var res;
        try {
          res = await api("POST", "/api/admin/users", body);
        } catch (errRole) {
          if (body.role === "person" && errRole && errRole.status === 400) {
            body.role = "member";
            res = await api("POST", "/api/admin/users", body);
          } else {
            throw errRole;
          }
        }
        revealInvite(res.user.email, res, "", res.user.name);
        toast("Invite link made");
        await render();
        scrollRevealIntoView();
      } catch (e) { toast(e.message); }
    } else if (form.id === "company-profile-form") {
      ev.preventDefault();
      var cname = form.companyName ? form.companyName.value.trim() : "";
      if (!cname) return;
      var iconTxt = form.companyIconText ? form.companyIconText.value.trim() : "";
      var nextIcon = state.companyIconDraft !== null ? state.companyIconDraft : (iconTxt || undefined);
      try {
        var savedCo = await api("PUT", "/api/company", nextIcon !== undefined ? { name: cname, icon: nextIcon } : { name: cname });
        if (state.session) state.session.company = savedCo;
        state.companyEditOpen = false;
        state.companyIconDraft = null;
        toast("Company saved");
        render();
      } catch (e) { toast(e.message); }
    } else if (form.id === "setup-create-item") {
      ev.preventDefault();
      var kindVal = form.kind ? form.kind.value : "site";
      var lblVal = form.label ? form.label.value.trim() : "";
      if (!lblVal) return;
      var whoRaw = form.who ? form.who.value : "everybody";
      var who = whoRaw.indexOf("role:") === 0 ? "role" : "everybody";
      var role = who === "role" ? whoRaw.slice(5) : undefined;
      var urlVal = form.url ? form.url.value.trim() : "";
      var descVal = form.description ? form.description.value.trim() : "";
      var slug = lblVal.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "item";
      var newItem = HelmSetup.normalizeItem({
        id: slug + "-" + Math.random().toString(36).slice(2, 6),
        kind: kindVal,
        label: lblVal,
        description: descVal || urlVal,
        who: who,
        role: role,
        must: !!(form.must && form.must.checked),
        locked: [],
        data: urlVal ? { url: urlVal } : {},
      });
      setup.draft.push(newItem);
      setup.pickerOpen = false;
      setup.notice = 'Added "' + newItem.label + '" to the setup. Review & release when ready.';
      paintSetup();
      toast("Added to setup");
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
        var added = await api("POST", "/api/admin/cloud/hosts", {
          region: form.region.value.trim().toLowerCase(),
          label: form.label.value.trim(),
          endpointUrl: form.endpointUrl.value.trim(),
          agentToken: form.agentToken.value.trim(),
          enabled: true,
        });
        toast(added.host.lastHealthError || "Cloud host registered");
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
    if (t.dataset && t.dataset.setupSearch) { setup.search = t.value; return paintSetup(); }
    if (t.dataset && t.dataset.setupPickerSearch) { setup.pickerSearch = t.value; return paintSetup(); }
    if (t.dataset && t.dataset.setupReleaseWords) { setup.releaseWords = t.value; return; }
    if (t.dataset && t.dataset.setupField && t.dataset.itemKey) {
      var fld = t.dataset.setupField, ik = t.dataset.itemKey;
      if (fld === "label" || fld === "description") {
        setup.draft.forEach(function (it) { if (HelmSetup.itemKey(it) === ik) it[fld] = t.value; });
      }
      return;
    }
    if (t.dataset && t.dataset.appsSearch) { appsSt.search = t.value; return paintApps(); }
    if (t.dataset && t.dataset.appsWord) {
      var aid = t.dataset.appsWord;
      appsSt.decisionDraft[aid] = Object.assign({ word: "", trustAuthor: false, busy: false, error: "" }, appsSt.decisionDraft[aid], { word: t.value });
      return;
    }
    if (t.dataset && t.dataset.appsReason) { appsSt.actionReason[t.dataset.appsReason] = t.value; return; }
    if (t.dataset && t.dataset.peopleSearch) { peopleSt.search = t.value; return paintPeople(); }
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
    if (t.dataset && t.dataset.setupWhoFilter) { setup.whoFilter = t.value; return paintSetup(); }
    if (t.dataset && t.dataset.setupPickerKind) { setup.pickerKind = t.value; return paintSetup(); }
    if (t.dataset && t.dataset.setupNewKind) { setup.newItemKind = t.value; return paintSetup(); }
    if (t.dataset && t.dataset.setupConfirmRemovals) { setup.confirmRemovals = !!t.checked; return paintSetup(); }
    if (t.dataset && t.dataset.setupField && t.dataset.itemKey) {
      var sFld = t.dataset.setupField, sIk = t.dataset.itemKey;
      setup.step2Visited = true;
      setup.draft.forEach(function (it) {
        if (HelmSetup.itemKey(it) !== sIk) return;
        if (sFld === "who") {
          if (t.value.indexOf("role:") === 0) { it.who = "role"; it.role = t.value.slice(5); }
          else { it.who = "everybody"; delete it.role; }
        } else if (sFld === "must") {
          it.must = !!t.checked;
        }
      });
      return paintSetup();
    }
    if (t.dataset && t.dataset.setupLock && t.dataset.lockId) {
      var lIk = t.dataset.setupLock, lId = t.dataset.lockId;
      setup.step2Visited = true;
      setup.draft.forEach(function (it) {
        if (HelmSetup.itemKey(it) !== lIk) return;
        var cur = Array.isArray(it.locked) ? it.locked.slice() : [];
        if (t.checked) {
          if (lId === "*") cur = ["*"];
          else { cur = cur.filter(function (x) { return x !== "*"; }); if (cur.indexOf(lId) < 0) cur.push(lId); }
        } else {
          cur = cur.filter(function (x) { return x !== lId; });
        }
        it.locked = cur;
      });
      return paintSetup();
    }
    if (t.dataset && t.dataset.appsAud) { appsSt.audienceFilter = t.value; return paintApps(); }
    if (t.dataset && t.dataset.appsTurnoffMode) {
      appsSt.turnOffMode[t.dataset.appsTurnoffMode] = t.value;
      return paintApps();
    }
    if (t.dataset && t.dataset.appsTrust) {
      var tAid = t.dataset.appsTrust;
      appsSt.decisionDraft[tAid] = Object.assign({ word: "", trustAuthor: false, busy: false, error: "" }, appsSt.decisionDraft[tAid], { trustAuthor: !!t.checked });
      return;
    }
    if (t.dataset && t.dataset.companyPic && t.files && t.files[0]) {
      var file = t.files[0];
      if (file.size > 65536) { toast("Picture must be under 64 KB."); return; }
      var reader = new FileReader();
      reader.onload = function () {
        if (typeof reader.result === "string") {
          state.companyIconDraft = reader.result;
          render();
        }
      };
      reader.readAsDataURL(file);
      return;
    }
    if (t.dataset && t.dataset.roleFor) {
      var chUid = t.dataset.roleFor;
      var chVal = t.value || "person";
      api("PATCH", "/api/admin/users/" + encodeURIComponent(chUid), { role: chVal }).catch(function (errRolePatch) {
        if (chVal === "person" && errRolePatch && errRolePatch.status === 400) {
          return api("PATCH", "/api/admin/users/" + encodeURIComponent(chUid), { role: "member" });
        }
        throw errRolePatch;
      }).then(function () {
        toast("Role saved");
        peopleSt.users.forEach(function (u) { if (u.id === chUid) u.role = chVal; });
      }, function (err) {
        toast(err.message);
        render();
      });
      return;
    }
    if (t.dataset && t.dataset.peopleRoleFilter) { peopleSt.role = t.value; return paintPeople(); }
    if (t.dataset && t.dataset.peopleStatusFilter) { peopleSt.status = t.value; return paintPeople(); }
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      if (state.moreOpen) { state.moreOpen = false; shell(); return; }
      if (appsSt.lightbox) { appsSt.lightbox = null; paintApps(); return; }
      if (setup.pickerOpen || setup.reviewOpen || setup.previewOpen) {
        setup.pickerOpen = false; setup.reviewOpen = false; setup.previewOpen = false; paintSetup(); return;
      }
    }
  });

  // Company Setup actions.
  document.addEventListener("click", async function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-setup-act]") : null;
    if (!el || el.disabled) return;
    var act = el.dataset.setupAct;
    try {
      if (act === "retry") { await loadSetupData(); return paintSetup(); }
      if (act === "open-picker") {
        setup.pickerOpen = true; setup.reviewOpen = false; setup.previewOpen = false;
        paintSetup();
        if (!setup.candidates.length && !setup.candidatesLoading) await loadSetupCandidates();
        return;
      }
      if (act === "close-picker") { setup.pickerOpen = false; return paintSetup(); }
      if (act === "picker-tab") { setup.pickerTab = el.dataset.tabId || "mine"; return paintSetup(); }
      if (act === "reload-candidates") { return loadSetupCandidates(); }
      if (act === "add-candidate") {
        var cKey = el.dataset.itemKey;
        var found = setup.candidates.find(function (c) { return HelmSetup.itemKey(c) === cKey; });
        if (found && !setup.draft.some(function (it) { return HelmSetup.itemKey(it) === cKey; })) {
          setup.draft.push(HelmSetup.normalizeItem(found));
          setup.notice = 'Added "' + found.label + '" to the setup.';
          toast("Added to setup");
        }
        return paintSetup();
      }
      if (act === "load-starter") {
        HelmSetup.STARTER_ITEMS.forEach(function (st) {
          var norm = HelmSetup.normalizeItem(st);
          if (!setup.draft.some(function (it) { return HelmSetup.itemKey(it) === HelmSetup.itemKey(norm); })) {
            setup.draft.push(norm);
          }
        });
        setup.notice = "Starter items added. Review their rules, preview a new person's first minute, then release.";
        toast("Starter items added");
        return paintSetup();
      }
      if (act === "edit-first") {
        if (setup.draft.length) {
          var fk = HelmSetup.itemKey(setup.draft[0]);
          setup.editOpen[fk] = true;
          setup.step2Visited = true;
          paintSetup();
        }
        return;
      }
      if (act === "toggle-edit") {
        var ek = el.dataset.itemKey;
        setup.step2Visited = true;
        if (setup.editOpen[ek]) delete setup.editOpen[ek]; else setup.editOpen[ek] = true;
        return paintSetup();
      }
      if (act === "remove-item") {
        var rk = el.dataset.itemKey;
        setup.draft = setup.draft.filter(function (it) { return HelmSetup.itemKey(it) !== rk; });
        delete setup.editOpen[rk];
        setup.confirmRemovals = false;
        return paintSetup();
      }
      if (act === "undo-remove") {
        var uk = el.dataset.itemKey;
        var orig = setup.saved.find(function (it) { return HelmSetup.itemKey(it) === uk; });
        if (orig && !setup.draft.some(function (it) { return HelmSetup.itemKey(it) === uk; })) {
          setup.draft.push(JSON.parse(JSON.stringify(orig)));
        }
        return paintSetup();
      }
      if (act === "discard-draft") {
        setup.draft = JSON.parse(JSON.stringify(setup.saved));
        setup.editOpen = {};
        setup.reviewOpen = false;
        setup.confirmRemovals = false;
        setup.notice = "Discarded unsaved changes.";
        return paintSetup();
      }
      if (act === "open-review") {
        var diff = HelmSetup.computeDiff(setup.saved, setup.draft, setup.peopleCounts);
        setup.reviewOpen = true; setup.pickerOpen = false; setup.previewOpen = false;
        setup.confirmRemovals = false; setup.releaseError = ""; setup.clashes = [];
        setup.releaseWords = diff.autoSummary;
        return paintSetup();
      }
      if (act === "close-review") { setup.reviewOpen = false; setup.clashes = []; return paintSetup(); }
      if (act === "resolve-clash-theirs") {
        var curItems = (setup.conflictCurrentItems || []).map(HelmSetup.normalizeItem);
        var mergedItems = (setup.conflictMergedItems || curItems).map(HelmSetup.normalizeItem);
        setup.release = Number(setup.conflictCurrentRelease || setup.release);
        setup.saved = curItems;
        setup.draft = JSON.parse(JSON.stringify(mergedItems));
        setup.clashes = []; setup.releaseError = ""; setup.pendingRequestId = null; setup.pendingRequestFp = null;
        setup.notice = "Loaded Release " + setup.release + " and kept your other edits. Review and release when ready.";
        return paintSetup();
      }
      if (act === "resolve-clash-mine") {
        var curItemsM = (setup.conflictCurrentItems || []).map(HelmSetup.normalizeItem);
        var clashKeys = {};
        (setup.clashes || []).forEach(function (c) { clashKeys[c.key] = true; });
        var draftByKey = {};
        setup.draft.forEach(function (it) { draftByKey[HelmSetup.itemKey(it)] = it; });
        var baseMerged = (setup.conflictMergedItems || curItemsM).map(HelmSetup.normalizeItem);
        var nextDraft = baseMerged.filter(function (it) { return !clashKeys[HelmSetup.itemKey(it)]; });
        Object.keys(clashKeys).forEach(function (k) {
          if (draftByKey[k]) nextDraft.push(JSON.parse(JSON.stringify(draftByKey[k])));
        });
        setup.release = Number(setup.conflictCurrentRelease || setup.release);
        setup.saved = curItemsM;
        setup.draft = nextDraft;
        setup.clashes = []; setup.releaseError = ""; setup.pendingRequestId = null; setup.pendingRequestFp = null;
        setup.notice = "Updated base to Release " + setup.release + " keeping your choices. Click Release to save.";
        return paintSetup();
      }
      if (act === "release-now") {
        var curDiff = HelmSetup.computeDiff(setup.saved, setup.draft, setup.peopleCounts);
        if (curDiff.removed.length && !setup.confirmRemovals) return;
        setup.releasing = true; setup.releaseError = ""; setup.clashes = []; paintSetup();
        try {
          var words = (setup.releaseWords || curDiff.autoSummary || "Updated company setup").trim();
          var wireItems = setup.draft.map(HelmSetup.toWireItem);
          var fp = JSON.stringify({ baseRelease: setup.release, items: wireItems, words: words });
          if (setup.pendingRequestFp !== fp || !setup.pendingRequestId) {
            setup.pendingRequestFp = fp;
            setup.pendingRequestId = "setup_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
          }
          var savedRes = await api("PUT", "/api/setup", {
            baseRelease: setup.release,
            requestId: setup.pendingRequestId,
            items: wireItems,
            words: words,
            confirmRemovals: !!setup.confirmRemovals,
          });
          setup.release = Number(savedRes.release || (setup.release + 1));
          setup.at = savedRes.at || new Date().toISOString();
          setup.words = savedRes.words || words;
          setup.saved = (savedRes.items || setup.draft).map(HelmSetup.normalizeItem);
          setup.draft = JSON.parse(JSON.stringify(setup.saved));
          setup.reviewOpen = false; setup.confirmRemovals = false; setup.editOpen = {};
          setup.clashes = []; setup.pendingRequestId = null; setup.pendingRequestFp = null;
          setup.notice = savedRes.merged
            ? "Released Release " + setup.release + " to the company (combined with changes made meanwhile)."
            : "Released Release " + setup.release + " to the company.";
          toast("Company setup released");
          api("GET", "/api/setup/releases?limit=25").then(function (r) { setup.releases = r.releases || []; paintSetup(); }).catch(function () {});
        } catch (err) {
          if (err && err.status === 409 && err.data && err.data.conflict) {
            setup.clashes = err.data.clashes || [];
            setup.conflictCurrentRelease = Number(err.data.currentRelease || setup.release);
            setup.conflictCurrentItems = err.data.currentItems || [];
            setup.conflictMergedItems = err.data.mergedNonConflictingItems || err.data.currentItems || [];
            setup.releaseError = err.message || "Someone else changed the same items while you were editing.";
          } else {
            setup.releaseError = err.message || "Could not release setup.";
          }
        } finally {
          setup.releasing = false;
          paintSetup();
        }
        return;
      }
      if (act === "toggle-preview") {
        setup.previewOpen = !setup.previewOpen;
        if (setup.previewOpen) { setup.pickerOpen = false; setup.reviewOpen = false; }
        return paintSetup();
      }
      if (act === "close-preview") { setup.previewOpen = false; return paintSetup(); }
      if (act === "preview-role") { setup.previewRole = el.dataset.role || "person"; return paintSetup(); }
      if (act === "filter-group") { setup.groupFilter = el.dataset.group || "all"; return paintSetup(); }
      if (act === "clear-filters") { setup.search = ""; setup.groupFilter = "all"; setup.whoFilter = "all"; return paintSetup(); }
      if (act === "toggle-group-more") {
        var gid = el.dataset.group;
        setup.expandedGroups[gid] = !setup.expandedGroups[gid];
        return paintSetup();
      }
      if (act === "rollback-ask") { setup.rollbackConfirm = Number(el.dataset.release); return paintSetup(); }
      if (act === "rollback-cancel") { setup.rollbackConfirm = null; return paintSetup(); }
      if (act === "rollback-confirm") {
        var targetRel = Number(el.dataset.release);
        setup.releasing = true; paintSetup();
        try {
          var rbKey = "rb_" + setup.release + "_" + targetRel;
          if (setup.pendingRollbackKey !== rbKey || !setup.pendingRollbackId) {
            setup.pendingRollbackKey = rbKey;
            setup.pendingRollbackId = "rb_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
          }
          var rb = await api("POST", "/api/setup/rollback", { release: targetRel, requestId: setup.pendingRollbackId });
          setup.release = Number(rb.release || (setup.release + 1));
          setup.at = rb.at || new Date().toISOString();
          setup.saved = (rb.items || []).map(HelmSetup.normalizeItem);
          setup.draft = JSON.parse(JSON.stringify(setup.saved));
          setup.rollbackConfirm = null; setup.pendingRollbackId = null; setup.pendingRollbackKey = null;
          setup.notice = "Went back to Release " + targetRel + " (now Release " + setup.release + ").";
          toast("Restored Release " + targetRel);
          api("GET", "/api/setup/releases?limit=25").then(function (r) { setup.releases = r.releases || []; paintSetup(); }).catch(function () {});
        } catch (err) {
          toast(err.message || "Could not go back to that release.");
        } finally {
          setup.releasing = false;
          paintSetup();
        }
        return;
      }
    } catch (e) { toast(e.message); }
  });

  // Company Apps & Approvals actions.
  document.addEventListener("click", async function (ev) {
    if (ev.target && ev.target.closest && ev.target.closest("[data-apps-stop]") && !ev.target.closest("[data-apps-act]")) return;
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-apps-act]") : null;
    if (!el || el.disabled) return;
    var act = el.dataset.appsAct;
    try {
      if (act === "retry") { await loadAppsData(); return paintApps(); }
      if (act === "filter-state") { appsSt.stateFilter = el.dataset.state || "all"; return paintApps(); }
      if (act === "clear-filters") { appsSt.search = ""; appsSt.stateFilter = "all"; appsSt.audienceFilter = "all"; return paintApps(); }
      if (act === "show-more") { appsSt.showAll = true; return paintApps(); }
      if (act === "zoom-shot") {
        var appr = appsSt.approvals.find(function (a) { return a.id === el.dataset.approval; });
        var idx = Number(el.dataset.shotIdx || 0);
        if (appr && appr.screenshots && appr.screenshots[idx]) {
          var rawShot = appr.screenshots[idx];
          var resolvedShot = (appsSt.shotData && appsSt.shotData[rawShot]) ? appsSt.shotData[rawShot] : rawShot;
          appsSt.lightbox = { title: appr.name + " \u2014 Picture from the author (" + (idx + 1) + ")", src: HelmApps.safeImgSrc(resolvedShot) };
          paintApps();
        }
        return;
      }
      if (act === "close-lightbox") { appsSt.lightbox = null; return paintApps(); }
      if (act === "approve" || act === "decline") {
        var id = el.dataset.approval;
        var draft = Object.assign({ word: "", trustAuthor: false, busy: false, error: "" }, appsSt.decisionDraft[id]);
        draft.busy = true; draft.error = "";
        appsSt.decisionDraft[id] = draft;
        paintApps();
        try {
          var decFp = act + "|" + (draft.word || "").trim() + "|" + (act === "approve" ? !!draft.trustAuthor : false);
          if (draft.requestFp !== decFp || !draft.requestId) {
            draft.requestFp = decFp;
            draft.requestId = "dec_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
          }
          await api("POST", "/api/approvals/" + encodeURIComponent(id) + "/decide", {
            approve: act === "approve",
            requestId: draft.requestId,
            word: (draft.word || "").trim() || undefined,
            trustAuthor: act === "approve" ? !!draft.trustAuthor : false,
          });
          delete appsSt.decisionDraft[id];
          toast(act === "approve" ? "Approved and made live" : "Declined");
          await loadAppsData();
          paintApps();
        } catch (err) {
          draft.busy = false; draft.error = err.message || "Could not save decision.";
          appsSt.decisionDraft[id] = draft;
          paintApps();
        }
        return;
      }
      if (act === "toggle-drawer") {
        var appId = el.dataset.app, drawer = el.dataset.drawer;
        if (appsSt.openDrawer[appId] === drawer) delete appsSt.openDrawer[appId];
        else {
          appsSt.openDrawer[appId] = drawer;
          if (drawer === "releases") await loadAppReleases(appId);
        }
        return paintApps();
      }
      if (act === "close-drawer") { delete appsSt.openDrawer[el.dataset.app]; appsSt.rollbackConfirm = null; return paintApps(); }
      if (act === "load-releases") { return loadAppReleases(el.dataset.app); }
      if (act === "app-rollback-ask") { appsSt.rollbackConfirm = el.dataset.app + ":" + el.dataset.release; return paintApps(); }
      if (act === "app-rollback-cancel") { appsSt.rollbackConfirm = null; return paintApps(); }
      if (act === "app-rollback-confirm") {
        await api("POST", "/api/apps/" + encodeURIComponent(el.dataset.app) + "/rollback", { release: Number(el.dataset.release) });
        appsSt.rollbackConfirm = null;
        toast("Went back to Release " + el.dataset.release);
        await loadAppsData();
        await loadAppReleases(el.dataset.app);
        return paintApps();
      }
      if (act === "withdraw-confirm") {
        var wId = el.dataset.app;
        await api("POST", "/api/apps/" + encodeURIComponent(wId) + "/withdraw", { reason: (appsSt.actionReason[wId] || "").trim() || undefined });
        delete appsSt.openDrawer[wId]; delete appsSt.actionReason[wId];
        toast("App withdrawn");
        await loadAppsData();
        return paintApps();
      }
      if (act === "recall-confirm") {
        var rcId = el.dataset.app;
        var reason = (appsSt.actionReason[rcId] || "").trim();
        if (!reason) return toast("Please enter a short reason for recalling this app.");
        await api("POST", "/api/apps/" + encodeURIComponent(rcId) + "/recall", { reason: reason });
        delete appsSt.openDrawer[rcId]; delete appsSt.actionReason[rcId];
        toast("App recalled from everybody");
        await loadAppsData();
        return paintApps();
      }
      if (act === "restore-confirm") {
        var rsId = el.dataset.app;
        var rsReason = (appsSt.actionReason[rsId] || "").trim();
        await api("POST", "/api/apps/" + encodeURIComponent(rsId) + "/restore", rsReason ? { reason: rsReason } : {});
        delete appsSt.openDrawer[rsId]; delete appsSt.actionReason[rsId];
        toast("App brought back");
        await loadAppsData();
        return paintApps();
      }
      if (act === "takeover-confirm") {
        var tkId = el.dataset.app;
        var sel = document.querySelector('[data-apps-owner="' + tkId + '"]');
        await api("POST", "/api/apps/" + encodeURIComponent(tkId) + "/takeover", sel && sel.value ? { newOwnerId: sel.value } : {});
        delete appsSt.openDrawer[tkId];
        toast("Ownership transferred");
        await loadAppsData();
        return paintApps();
      }
    } catch (e) { toast(e.message); }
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
    if (state.moreOpen && !(ev.target && ev.target.closest && ev.target.closest(".more-wrap"))) {
      state.moreOpen = false;
      var m = document.querySelector(".more-menu");
      if (m) m.remove();
      var mb = document.querySelector('[data-act="toggle-more"]');
      if (mb) mb.setAttribute("aria-expanded", "false");
    }
    var el = ev.target.closest("[data-tab],[data-act],[data-copy]");
    if (!el) return;
    if (el.dataset.copy !== undefined) return copy(el.dataset.copy);
    if (el.dataset.tab) {
      state.moreOpen = false;
      state.tab = el.dataset.tab;
      try { history.replaceState(null, "", state.tab === "usage" ? HU.stateToHash(usage.range, usage.filters) : "#" + state.tab); } catch (e) {}
      return render();
    }
    var act = el.dataset.act;
    try {
      if (act === "toggle-more") {
        state.moreOpen = !state.moreOpen;
        var curViewHtml = document.getElementById("view") ? document.getElementById("view").innerHTML : "";
        shell();
        var vEl = document.getElementById("view");
        if (vEl && curViewHtml) vEl.innerHTML = curViewHtml;
        return;
      }
      if (act === "toggle-company-edit") {
        state.companyEditOpen = !state.companyEditOpen;
        state.companyIconDraft = null;
        return render();
      }
      if (act === "company-clear-icon") {
        state.companyIconDraft = "";
        return render();
      }
      if (act === "guide-connect-tool") {
        state.tab = "setup";
        setup.pickerOpen = true;
        setup.pickerTab = "new";
        setup.newItemKind = "connection";
        try { history.replaceState(null, "", "#setup"); } catch (e) {}
        return render();
      }
      if (act === "logout") {
        if (!mayDropSecret()) return;
        saveKey(null); state.key = null; state.session = null; state.reveal = null; state.webhookSecret = null; state.webhookDeleted = null;
        prov.items = null; prov.statsById = {}; prov.oauth = {}; prov.editOpen = {}; prov.loadingStats = {}; prov.loadingAllStats = false;
        state.reveal = null; devices = { list: null, renameOpen: {}, addOpen: false, addErr: "" };
        wh = { kind: "github", name: "" }; webhooks = [];
        usage.data = null; usage.logs = null; usage.overview = null; usage.providerStats = null; usage.me = null; usage.offset = 0;
        userNames = {};
        setup.saved = []; setup.draft = []; setup.releases = []; setup.candidates = []; setup.loaded = false; setup.pickerOpen = false; setup.reviewOpen = false; setup.previewOpen = false; setup.notice = "";
        appsSt.apps = []; appsSt.approvals = []; appsSt.shotData = {}; appsSt.openDrawer = {}; appsSt.releasesByApp = {}; appsSt.decisionDraft = {}; appsSt.lightbox = null;
        peopleSt.users = []; peopleSt.people = []; peopleSt.apps = []; peopleSt.offboardOpen = {};
        return renderLogin();
      }
      if (act === "refresh") { prov.statsById = {}; return render(); }
      if (act === "toggle-theme") {
        var curT = currentTheme();
        var nextT = curT === "light" ? "dark" : "light";
        applyTheme(nextT);
        shell();
        return render();
      }
      if (act === "people-show-more") { peopleSt.showAll = true; return paintPeople(); }
      if (act === "user-offboard") {
        peopleSt.offboardOpen[el.dataset.user] = !peopleSt.offboardOpen[el.dataset.user];
        return paintPeople();
      }
      if (act === "user-offboard-cancel") {
        delete peopleSt.offboardOpen[el.dataset.user];
        return paintPeople();
      }
      if (act === "save-role") {
        var rUid = el.dataset.user;
        var rSel = document.querySelector('[data-role-for="' + rUid + '"]');
        var rVal = rSel ? rSel.value : "person";
        try {
          await api("PATCH", "/api/admin/users/" + encodeURIComponent(rUid), { role: rVal });
        } catch (errRolePatch) {
          if (rVal === "person" && errRolePatch && errRolePatch.status === 400) {
            await api("PATCH", "/api/admin/users/" + encodeURIComponent(rUid), { role: "member" });
          } else {
            throw errRolePatch;
          }
        }
        toast("Role saved");
        return render();
      }
      if (act === "people-takeover-app") {
        await api("POST", "/api/apps/" + encodeURIComponent(el.dataset.app) + "/takeover", {});
        toast("App taken over");
        return render();
      }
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
        state.reveal = { invite: link.invite, title: "Open this on your other device", text: "Or paste it in Helm there, under Settings › Company. To show a phone a code it can scan, use Helm on your computer: Settings › Company, Add a device. It works once, until " + until(link.invite.expiresAt) + ", and signs in whoever opens it." };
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
        var fromPanel = el.dataset.offboardConfirm === "1";
        if (!fromPanel && !confirm("Disable " + el.dataset.email + "? Their devices are signed out now and their cloud container stops. Their data is deleted after 30 days.")) return;
        var transferSel = document.querySelector('[data-offboard-owner="' + el.dataset.user + '"]');
        var transferTo = transferSel && transferSel.value ? transferSel.value : "";
        if (transferTo) {
          var ownedByUser = (peopleSt.apps || []).filter(function (a) { return a.ownerId === el.dataset.user; });
          for (var oi = 0; oi < ownedByUser.length; oi++) {
            await api("POST", "/api/apps/" + encodeURIComponent(ownedByUser[oi].hubAppId) + "/takeover", { newOwnerId: transferTo }).catch(function () {});
          }
        }
        var off = await api("POST", "/api/admin/users/" + encodeURIComponent(el.dataset.user) + "/disable", {});
        delete peopleSt.offboardOpen[el.dataset.user];
        toast(off.containerError ? "Access stopped. The cloud computer has not stopped yet, the Hub keeps trying." : "Access stopped");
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
        toast(hRes.host.lastHealthError || "Host healthy");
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

  // Deep links: /dashboard#setup opens Company setup;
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

  window.addEventListener("offline", function () {
    setup.offline = true; appsSt.offline = true; peopleSt.offline = true;
    if (state.tab === "setup") paintSetup();
    else if (state.tab === "apps") paintApps();
    else if (state.tab === "users") paintPeople();
  });
  window.addEventListener("online", function () {
    setup.offline = false; appsSt.offline = false; peopleSt.offline = false;
    if (state.session && (state.tab === "setup" || state.tab === "apps" || state.tab === "users")) render();
  });
  var saved = loadKey();
  if (saved) connect(saved); else renderLogin();
})();
`;

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Helm Hub</title>
<style>${STYLE}${USAGE_DASHBOARD_STYLE}${SETUP_DASHBOARD_STYLE}${APPS_DASHBOARD_STYLE}${PEOPLE_DASHBOARD_STYLE}</style>
</head>
<body>
<div id="app"></div>
<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script>${USAGE_DASHBOARD_SCRIPT}
${PEOPLE_DASHBOARD_SCRIPT}
${SETUP_DASHBOARD_SCRIPT}
${APPS_DASHBOARD_SCRIPT}
${SCRIPT}</script>
</body>
</html>`;
}
