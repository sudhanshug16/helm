/**
 * Company Apps & Approvals view for the Hub dashboard (`/dashboard#apps`).
 *
 * Self-contained plain browser JS + CSS (zero build step, zero external assets).
 * Shows the company apps catalogue (Live, Waiting, Withdrawn), pending approval
 * reviews (screenshots, what it reads & changes, where it connects, diff from last
 * release, yes/no with a word & trust-author option), release history with "Go back
 * to this", withdraw, recall ("must go"), and taking over apps when someone leaves.
 *
 * Written with `String.raw`: keep ASCII-only (`\uXXXX` escapes), no backticks, no dollar-brace.
 */

import vm from "node:vm";

export const APPS_DASHBOARD_STYLE = `
.ap-head { display: flex; gap: 12px; align-items: flex-start; flex-wrap: wrap; margin-bottom: 14px; }
.ap-head-main { flex: 1 1 280px; min-width: 0; }
.ap-head-title { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 0 0 4px; font-size: 18px; font-weight: 600; }
.ap-head-sub { margin: 0; color: var(--text-2); font-size: 13px; }
.ap-approvals { display: grid; gap: 14px; margin-bottom: 18px; }
.ap-appr-card { background: var(--panel); border: 1px solid rgba(242,196,109,0.45); border-radius: var(--radius); overflow: hidden; }
.ap-appr-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 12px 16px; background: var(--warn-soft); border-bottom: 1px solid var(--line); }
.ap-appr-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
.ap-appr-head .muted { color: var(--text-2); }
.ap-appr-body { padding: 14px 16px; display: grid; gap: 14px; }
.ap-appr-warn { background: var(--warn-soft); border: 1px solid rgba(242,196,109,0.45); border-radius: 9px; padding: 9px 12px; font-size: 13px; color: var(--text); }
.ap-shots { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 420px), 1fr)); gap: 12px; }
.ap-shot-btn { display: block; padding: 0; max-width: 560px; width: 100%; background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; overflow: hidden; cursor: pointer; text-align: left; }
.ap-shot-btn:hover { border-color: var(--accent); }
.ap-shot-btn img { display: block; width: 100%; max-height: 320px; height: auto; object-fit: cover; object-position: top; background: var(--bg); }
.ap-shot-cap { padding: 7px 10px; font-size: 12px; color: var(--text-2); }
.ap-tech { display: inline-block; margin-left: 6px; font-family: var(--mono); font-size: 11px; color: var(--text-3); }
.ap-shot-empty { padding: 14px; background: var(--bg-raised); border: 1px dashed var(--line-strong); border-radius: 10px; color: var(--text-3); font-size: 12.5px; text-align: center; }
.ap-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 10px; }
.ap-fact-box { background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; padding: 11px 13px; display: grid; gap: 6px; align-content: start; }
.ap-fact-box h4 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); }
.ap-fact-list { margin: 0; padding-left: 16px; display: grid; gap: 4px; font-size: 12.5px; color: var(--text-2); }
.ap-fact-list li { overflow-wrap: anywhere; }
.ap-fact-box.writes { border-color: rgba(242,196,109,0.4); }
.ap-fact-box.writes h4 { color: var(--warn); }
.ap-scripts { display: grid; gap: 10px; }
.ap-script-box { background: var(--bg-raised); border: 1px solid rgba(242,196,109,0.45); border-radius: 10px; padding: 11px 13px; display: grid; gap: 8px; }
.ap-script-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 12.5px; }
.ap-code-pre { margin: 0; padding: 10px 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; font-family: var(--mono); font-size: 11.5px; line-height: 1.45; overflow: auto; max-height: 320px; white-space: pre; color: var(--text); }
.ap-diff-add { display: block; background: rgba(70,196,126,0.14); color: var(--ok); }
.ap-diff-del { display: block; background: rgba(255,138,138,0.14); color: var(--danger); }
.ap-decide { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 12px; display: grid; gap: 10px; }
.ap-decide-acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.ap-grid { display: grid; gap: 10px; }
.ap-card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 13px 16px; display: grid; gap: 10px; }
.ap-card-top { display: flex; gap: 12px; align-items: flex-start; flex-wrap: wrap; }
.ap-icon { width: 38px; height: 38px; border-radius: 10px; background: var(--panel-2); border: 1px solid var(--line-strong); display: inline-flex; align-items: center; justify-content: center; font-size: 18px; flex-shrink: 0; }
.ap-card-info { flex: 1 1 240px; min-width: 0; }
.ap-card-title { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-weight: 600; font-size: 14px; }
.ap-card-name { overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.ap-card-about { color: var(--text-2); font-size: 13px; margin-top: 2px; overflow-wrap: anywhere; }
.ap-card-meta { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 6px; font-size: 12px; color: var(--text-3); }
.ap-card-acts { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-left: auto; }
.ap-drawer { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 12px; display: grid; gap: 10px; }
.ap-drawer.danger { border-color: rgba(255,138,138,0.55); background: var(--danger-soft); }
.ap-choice-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 8px; }
.ap-choice { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border-radius: 9px; border: 1px solid var(--line-strong); background: var(--panel); cursor: pointer; font-size: 12.5px; }
.ap-choice.on { border-color: var(--accent); background: var(--accent-soft); }
.ap-choice.danger.on { border-color: rgba(255,138,138,0.65); background: var(--danger-soft); }
.ap-choice input { margin-top: 3px; flex-shrink: 0; }
.ap-choice strong { display: block; color: var(--text); margin-bottom: 2px; }
.ap-choice span { color: var(--text-2); line-height: 1.4; }
.ap-rel-item { display: flex; gap: 10px; align-items: flex-start; flex-wrap: wrap; padding: 8px 0; border-bottom: 1px solid var(--line); }
.ap-rel-item:last-child { border-bottom: 0; padding-bottom: 0; }
.ap-lightbox { position: fixed; inset: 0; z-index: 40; background: rgba(0,0,0,0.82); display: flex; align-items: center; justify-content: center; padding: 20px; }
.ap-lightbox-box { max-width: 960px; max-height: 90vh; background: var(--panel); border: 1px solid var(--line-strong); border-radius: 14px; overflow: hidden; display: grid; grid-template-rows: auto 1fr; }
.ap-lightbox-head { display: flex; gap: 10px; align-items: center; padding: 10px 14px; border-bottom: 1px solid var(--line); }
.ap-lightbox-body { overflow: auto; padding: 12px; text-align: center; }
.ap-lightbox-body img { max-width: 100%; max-height: 75vh; border-radius: 8px; }
@media (max-width: 640px) {
  .ap-card { padding: 11px 12px; }
  .ap-card-acts { margin-left: 0; width: 100%; }
  .ap-appr-body { padding: 12px; }
}
`;

export const APPS_DASHBOARD_SCRIPT = String.raw`
var HelmApps = (function () {
  "use strict";

  var DOT = " \u00b7 ";
  var PAGE_SIZE = 20;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  function decodeBase64Prefix(b64, maxBytes) {
    var out = [];
    var buf = 0;
    var bits = 0;
    for (var i = 0; i < b64.length && out.length < maxBytes; i++) {
      var ch = b64.charAt(i);
      if (ch === "=") break;
      var idx = B64_CHARS.indexOf(ch);
      if (idx < 0) return null;
      buf = (buf << 6) | idx;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 255);
      }
    }
    return out;
  }

  function detectRasterMagic(bytes) {
    if (!bytes || bytes.length < 3) return null;
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
      return "image/png";
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return "image/webp";
    }
    return null;
  }

  function safeImgSrc(src) {
    var s = String(src || "").trim();
    if (!s) return "";
    if (/^\/api\/images\/[0-9a-f]{64}$/.test(s)) return s;
    if (/^\/api\/public\/company-icon\/[0-9a-f]{64}$/.test(s)) return s;
    var m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
    if (!m) return "";
    var claimed = m[1].toLowerCase() === "jpg" ? "image/jpeg" : "image/" + m[1].toLowerCase();
    var body = m[2].replace(/\s+/g, "");
    if (!body || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return "";
    var pad = body.slice(-2) === "==" ? 2 : (body.slice(-1) === "=" ? 1 : 0);
    var approxBytes = Math.floor((body.length * 3) / 4) - pad;
    if (approxBytes <= 0 || approxBytes > 524288) return "";
    var head = decodeBase64Prefix(body.slice(0, 16), 12);
    var detected = detectRasterMagic(head);
    if (!detected || detected !== claimed) return "";
    return "data:" + detected + ";base64," + body;
  }

  function appIcon(icon, name) {
    var t = String(icon || "").trim();
    if (t && t.length <= 4 && !/^[a-z0-9_-]+$/i.test(t)) return t;
    var first = String(name || "A").trim().charAt(0).toUpperCase();
    return first || "A";
  }

  function stateBadge(st) {
    if (st === "live") return '<span class="badge ok">Live</span>';
    if (st === "waiting") return '<span class="badge warn">Waiting for approval</span>';
    if (st === "withdrawn") return '<span class="badge">Withdrawn</span>';
    if (st === "recalled") return '<span class="badge danger">Recalled</span>';
    return '<span class="badge">' + esc(st || "unknown") + "</span>";
  }

  function audienceLabel(aud) {
    return aud === "everybody" ? "Everybody" : "Whoever wants it";
  }

  function formatFactLine(line) {
    var s = String(line || "").trim();
    var m = /^(.*?)\s*\(([a-z0-9_-]+\.[a-z0-9_.-]+)\)\s*$/i.exec(s);
    if (!m) return esc(s);
    return esc(m[1]) + '<span class="ap-tech">' + esc(m[2]) + "</span>";
  }

  function renderApprovalCard(item, state, h) {
    var shots = (item.screenshots || []).map(safeImgSrc).filter(Boolean);
    var shotData = state && state.shotData && typeof state.shotData === "object" ? state.shotData : null;
    var reads = Array.isArray(item.reads) ? item.reads : [];
    var writes = Array.isArray(item.writes) ? item.writes : [];
    var changes = Array.isArray(item.changes) ? item.changes : [];
    var conns = Array.isArray(item.connections) ? item.connections : [];
    var draft = state.decisionDraft[item.id] || { word: "", trustAuthor: false, busy: false, error: "" };

    var shotsHtml = shots.length
      ? '<div class="ap-shots">' + shots.map(function (src, idx) {
          var resolved = (shotData && /^\/api\/images\/[0-9a-f]{64}$/.test(src)) ? safeImgSrc(shotData[src] || "") : src;
          var mediaHtml = resolved
            ? '<img alt="Picture from the author ' + (idx + 1) + " of " + esc(item.name) + '" src="' + esc(resolved) + '">'
            : '<div class="ap-shot-empty" style="border:0;border-radius:0">Loading picture\u2026</div>';
          return '<button type="button" class="ap-shot-btn" data-apps-act="zoom-shot" data-approval="' + esc(item.id) + '" data-shot-idx="' + idx + '">' +
            mediaHtml +
            '<div class="ap-shot-cap"><strong>Picture from the author</strong>' + DOT + "sample data \u2014 click to enlarge</div></button>";
        }).join("") + "</div>"
      : '<div class="ap-shot-empty">No preview pictures attached with this submission.</div>';

    var connsHtml = conns.length
      ? '<ul class="ap-fact-list">' + conns.map(function (c) {
          var name = typeof c === "string" ? c : (c.name || c.url || "Tool");
          var url = typeof c === "object" && c && c.url ? c.url : "";
          var known = typeof c === "object" && c && c.inCompanySetup === false;
          return "<li><strong>" + esc(name) + "</strong>" +
            (known ? ' <span class="badge warn">New tool</span>' : ' <span class="badge ok">Company tool</span>') +
            (url ? '<div class="mono muted">' + esc(url) + "</div>" : "") + "</li>";
        }).join("") + "</ul>"
      : '<div class="muted" style="font-size:12.5px">Uses existing company tools.</div>';

    var readsHtml = reads.length
      ? '<ul class="ap-fact-list">' + reads.map(function (r) { return "<li>" + formatFactLine(r) + "</li>"; }).join("") + "</ul>"
      : '<div class="muted" style="font-size:12.5px">Does not read company records.</div>';

    var writesHtml = writes.length
      ? '<ul class="ap-fact-list">' + writes.map(function (w) { return "<li>" + formatFactLine(w) + "</li>"; }).join("") + "</ul>"
      : '<div style="font-size:12.5px;color:var(--ok)">Read-only \u2014 does not change any data.</div>';

    var diffTitle = item.release > 1 ? "What changed since Release " + (item.release - 1) : "First release of this app";
    var diffHtml = changes.length
      ? '<ul class="ap-fact-list">' + changes.map(function (ch) { return "<li>" + esc(ch) + "</li>"; }).join("") + "</ul>"
      : '<div class="muted" style="font-size:12.5px">' + esc(item.words || (item.release > 1 ? "No summary provided." : "Brand new app shared for the first time.")) + "</div>";

    var scripts = Array.isArray(item.scripts) ? item.scripts : [];
    var scriptsHtml = scripts.length
      ? '<div class="ap-scripts">' + scripts.map(function (sc) {
          var badge = sc.isNew
            ? '<span class="badge warn">New script</span>'
            : (sc.changed ? '<span class="badge warn">Changed script</span>' : '<span class="badge">Script</span>');
          var diffBlock = sc.diff
            ? '<div><div class="muted" style="font-size:12px;margin-bottom:4px">Change since live release</div><pre class="ap-code-pre">' +
              String(sc.diff).split("\n").map(function (line) {
                if (line.charAt(0) === "+") return '<span class="ap-diff-add">' + esc(line) + "</span>";
                if (line.charAt(0) === "-") return '<span class="ap-diff-del">' + esc(line) + "</span>";
                return esc(line) + "\n";
              }).join("") +
              "</pre></div>"
            : "";
          var fullCode = sc.code
            ? (sc.diff
                ? '<details><summary style="cursor:pointer;font-size:12px;color:var(--text-2)">Full script code (' + esc(sc.entryFile || "index.ts") + ')</summary><pre class="ap-code-pre" style="margin-top:6px">' + esc(sc.code) + "</pre></details>"
                : '<pre class="ap-code-pre">' + esc(sc.code) + "</pre>")
            : '<div class="muted" style="font-size:12px">No inline script source attached.</div>';
          return '<div class="ap-script-box">' +
            '<div class="ap-script-head"><strong>Script code: ' + esc(sc.automationId || sc.queryId || "script") + "</strong>" +
            '<span class="mono muted">' + esc(sc.entryFile || "index.ts") + "</span>" + badge + "</div>" +
            diffBlock +
            fullCode +
          "</div>";
        }).join("") + "</div>"
      : "";

    var decideHtml = state.isAdmin
      ? '<div class="ap-decide">' +
          '<label class="st-field-lbl"><span>A short word for ' + esc(item.authorName) + ' (optional when approving, helpful when declining)</span>' +
          '<input class="field" data-apps-word="' + esc(item.id) + '" value="' + esc(draft.word || "") + '" placeholder="e.g. Looks good, or please add a confirmation before messaging drivers"></label>' +
          '<label class="st-check"><input type="checkbox" data-apps-trust="' + esc(item.id) + '"' + (draft.trustAuthor ? " checked" : "") + '>' +
          '<span><strong>Trust ' + esc(item.authorName) + ' for future updates</strong> \u2014 their next updates go live right away, except when they add or change a connection, add or change a write action, weaken a confirmation, add scripts or local commands, or add a first code part.</span></label>' +
          (draft.error ? '<div class="err" style="margin:0">' + esc(draft.error) + "</div>" : "") +
          '<div class="ap-decide-acts">' +
            '<button type="button" class="btn primary" data-apps-act="approve" data-approval="' + esc(item.id) + '"' + (draft.busy ? " disabled" : "") + '>' + (draft.busy ? "Working\u2026" : "Approve &amp; make live") + "</button>" +
            '<button type="button" class="btn danger" data-apps-act="decline" data-approval="' + esc(item.id) + '"' + (draft.busy ? " disabled" : "") + '>Decline</button>' +
          "</div>" +
        "</div>"
      : '<div class="st-note">Waiting for an admin to review and approve this release.</div>';

    return '<div class="ap-appr-card" data-approval-id="' + esc(item.id) + '">' +
      '<div class="ap-appr-head">' +
        '<span class="badge warn">Waiting for approval</span>' +
        '<h3>' + esc(item.name) + '</h3>' +
        '<span class="badge accent">Release ' + esc(item.release) + "</span>" +
        (item.audience ? '<span class="badge">' + esc(audienceLabel(item.audience)) + "</span>" : "") +
        '<span class="spacer"></span>' +
        '<span class="muted" style="font-size:12px">Shared by <strong>' + esc(item.authorName) + "</strong>" + DOT + '<span title="' + esc(item.submittedAt ? new Date(item.submittedAt).toLocaleString() : "") + '">' + (item.submittedAt ? h.ago(item.submittedAt) : "") + "</span></span>" +
      "</div>" +
      '<div class="ap-appr-body">' +
        (item.about ? '<div class="dim" style="font-size:13.5px">' + esc(item.about) + "</div>" : "") +
        (item.words ? '<div class="st-note"><strong>Author\u2019s note:</strong> ' + esc(item.words) + "</div>" : "") +
        (item.requiresApprovalReason ? '<div class="ap-appr-warn"><strong>Needs admin review:</strong> ' + esc(item.requiresApprovalReason) + "</div>" : "") +
        shotsHtml +
        '<div class="ap-facts">' +
          '<div class="ap-fact-box"><h4>What it reads</h4>' + readsHtml + "</div>" +
          '<div class="ap-fact-box ' + (writes.length ? "writes" : "") + '"><h4>What it changes</h4>' + writesHtml + "</div>" +
          '<div class="ap-fact-box"><h4>Where it connects to</h4>' + connsHtml + "</div>" +
          '<div class="ap-fact-box"><h4>' + esc(diffTitle) + "</h4>" + diffHtml + "</div>" +
        "</div>" +
        scriptsHtml +
        decideHtml +
      "</div>" +
    "</div>";
  }

  function renderAppDrawer(app, state, h) {
    var mode = state.openDrawer[app.hubAppId];
    if (!mode) return "";

    if (mode === "releases") {
      var info = state.releasesByApp[app.hubAppId] || { loading: true, items: [] };
      if (info.loading) return '<div class="ap-drawer"><div class="muted">Loading past releases\u2026</div></div>';
      if (info.error) return '<div class="ap-drawer"><div class="err" style="margin:0">' + esc(info.error) + '</div><div><button type="button" class="btn small" data-apps-act="load-releases" data-app="' + esc(app.hubAppId) + '">Try again</button></div></div>';
      var rels = info.items || [];
      if (!rels.length) return '<div class="ap-drawer"><div class="muted">No release history yet.</div></div>';
      return '<div class="ap-drawer">' +
        '<div class="form-row"><strong>Past releases</strong><span class="spacer"></span><button type="button" class="btn small ghost" data-apps-act="close-drawer" data-app="' + esc(app.hubAppId) + '">Close</button></div>' +
        rels.map(function (r) {
          var current = r.number === app.release;
          var ask = state.rollbackConfirm === (app.hubAppId + ":" + r.number);
          return '<div class="ap-rel-item">' +
            '<div class="st-rel-main">' +
              '<div><strong>Release ' + esc(r.number) + "</strong> " + (current ? '<span class="badge ok">Current</span>' : "") + "</div>" +
              '<div class="dim" style="font-size:12.5px">' + esc(r.words || "Updated app") + "</div>" +
              '<div class="muted" style="font-size:12px">By ' + esc(r.authorName || r.author || app.ownerName) + (r.approvedBy ? " \u00b7 Approved by " + esc(r.approvedBy) : "") + DOT + (r.at ? h.ago(r.at) : "") + "</div>" +
              (ask ? '<div class="st-rel-confirm"><div>Go back to Release ' + esc(r.number) + ' for everybody? People\u2019s own changes stay safe.</div>' +
                '<div class="form-row"><button type="button" class="btn small primary" data-apps-act="app-rollback-confirm" data-app="' + esc(app.hubAppId) + '" data-release="' + esc(r.number) + '">Yes, go back to Release ' + esc(r.number) + '</button>' +
                '<button type="button" class="btn small ghost" data-apps-act="app-rollback-cancel">Cancel</button></div></div>' : "") +
            "</div>" +
            (state.canEdit && !current && !ask ? '<button type="button" class="btn small" data-apps-act="app-rollback-ask" data-app="' + esc(app.hubAppId) + '" data-release="' + esc(r.number) + '">Go back to this</button>' : "") +
          "</div>";
        }).join("") +
      "</div>";
    }

    if (mode === "turnoff" || mode === "withdraw" || mode === "recall") {
      if (app.recalled || app.state === "recalled") {
        return '<div class="ap-drawer">' +
          '<div><strong>Bring back ' + esc(app.name) + '?</strong><div class="dim" style="font-size:12.5px;margin-top:3px">Clears the recall so this app can be used and updated again.</div></div>' +
          '<input class="field" data-apps-reason="' + esc(app.hubAppId) + '" value="' + esc(state.actionReason[app.hubAppId] || "") + '" placeholder="Optional note for the audit log">' +
          '<div class="form-row"><button type="button" class="btn small primary" data-apps-act="restore-confirm" data-app="' + esc(app.hubAppId) + '">Bring back app</button>' +
          '<button type="button" class="btn small ghost" data-apps-act="close-drawer" data-app="' + esc(app.hubAppId) + '">Cancel</button></div>' +
        "</div>";
      }
      var canStop = state.canEdit && app.state === "live";
      var canRemove = state.isAdmin && (app.state === "live" || app.state === "withdrawn");
      var savedMode = (state.turnOffMode && state.turnOffMode[app.hubAppId]) || (mode === "recall" ? "remove" : canStop ? "stop" : "remove");
      var choice = savedMode === "remove" && canRemove ? "remove" : canStop ? "stop" : "remove";
      var isRemove = choice === "remove";
      return '<div class="ap-drawer ' + (isRemove ? "danger" : "") + '">' +
        '<div><strong>Turn off ' + esc(app.name) + '</strong>' +
          '<div class="dim" style="font-size:12.5px;margin-top:2px">Choose what happens to people who already have this app, and tell them why.</div></div>' +
        '<div class="ap-choice-grid">' +
          (canStop
            ? '<label class="ap-choice ' + (!isRemove ? "on" : "") + '">' +
                '<input type="radio" name="turnoff-' + esc(app.hubAppId) + '" value="stop" data-apps-turnoff-mode="' + esc(app.hubAppId) + '"' + (!isRemove ? " checked" : "") + '>' +
                '<div><strong>Stop offering it</strong><span>New people won\u2019t see it. Unchanged copies are removed with your reason below; people who made changes keep their copy.</span></div>' +
              '</label>'
            : "") +
          (canRemove
            ? '<label class="ap-choice danger ' + (isRemove ? "on" : "") + '">' +
                '<input type="radio" name="turnoff-' + esc(app.hubAppId) + '" value="remove" data-apps-turnoff-mode="' + esc(app.hubAppId) + '"' + (isRemove ? " checked" : "") + '>' +
                '<div><strong>Remove it from everyone now</strong><span>Takes this app out of everyone\u2019s Helm right away, even copies that were changed. Earlier versions stay in history.</span></div>' +
              '</label>'
            : "") +
        "</div>" +
        '<label class="st-field-lbl"><span>Reason (shown to people in Apps)</span>' +
          '<input class="field" data-apps-reason="' + esc(app.hubAppId) + '" value="' + esc(state.actionReason[app.hubAppId] || "") + '" placeholder="e.g. Replaced by the Drivers tab inside Orders Desk">' +
        "</label>" +
        '<div class="form-row">' +
          '<button type="button" class="btn small danger" data-apps-act="' + (isRemove ? "recall-confirm" : "withdraw-confirm") + '" data-app="' + esc(app.hubAppId) + '">' + (isRemove ? "Remove from everyone now" : "Stop offering app") + "</button>" +
          '<button type="button" class="btn small ghost" data-apps-act="close-drawer" data-app="' + esc(app.hubAppId) + '">Cancel</button>' +
        "</div>" +
      "</div>";
    }

    if (mode === "restore") {
      return '<div class="ap-drawer">' +
        '<div><strong>Bring back ' + esc(app.name) + '?</strong><div class="dim" style="font-size:12.5px;margin-top:3px">Clears the recall so this app can be used and updated again.</div></div>' +
        '<input class="field" data-apps-reason="' + esc(app.hubAppId) + '" value="' + esc(state.actionReason[app.hubAppId] || "") + '" placeholder="Optional note for the audit log">' +
        '<div class="form-row"><button type="button" class="btn small primary" data-apps-act="restore-confirm" data-app="' + esc(app.hubAppId) + '">Bring back app</button>' +
        '<button type="button" class="btn small ghost" data-apps-act="close-drawer" data-app="' + esc(app.hubAppId) + '">Cancel</button></div>' +
      "</div>";
    }

    if (mode === "takeover") {
      var owners = (state.possibleOwners || []);
      var opts = owners.map(function (o) {
        return '<option value="' + esc(o.id) + '">' + esc(o.name) + " (" + esc(o.role) + ")</option>";
      }).join("");
      return '<div class="ap-drawer">' +
        '<div><strong>Take over ' + esc(app.name) + '</strong><div class="dim" style="font-size:12.5px;margin-top:3px">Choose who maintains this shared company app from now on. Only shared company apps can be taken over \u2014 private apps are never touched.</div></div>' +
        (opts ? '<select class="field" data-apps-owner="' + esc(app.hubAppId) + '">' + opts + "</select>" : '<div class="muted" style="font-size:12.5px">You will become the new owner.</div>') +
        '<div class="form-row"><button type="button" class="btn small primary" data-apps-act="takeover-confirm" data-app="' + esc(app.hubAppId) + '">Transfer ownership</button>' +
        '<button type="button" class="btn small ghost" data-apps-act="close-drawer" data-app="' + esc(app.hubAppId) + '">Cancel</button></div>' +
      "</div>";
    }

    return "";
  }

  function renderAppCard(app, state, h) {
    var installs = Number(app.installCount || 0);
    return '<div class="ap-card" data-hub-app="' + esc(app.hubAppId) + '">' +
      '<div class="ap-card-top">' +
        '<div class="ap-icon" aria-hidden="true">' + esc(appIcon(app.icon, app.name)) + "</div>" +
        '<div class="ap-card-info">' +
          '<div class="ap-card-title">' +
            '<span class="ap-card-name" title="' + esc(app.name) + '">' + esc(app.name) + "</span>" +
            stateBadge(app.recalled ? "recalled" : app.state) +
            '<span class="badge">Release ' + esc(app.release || 1) + "</span>" +
            '<span class="badge accent">' + esc(audienceLabel(app.audience)) + "</span>" +
            (app.inSetup ? '<span class="badge ok">In company setup</span>' : "") +
          "</div>" +
          (app.about ? '<div class="ap-card-about">' + esc(app.about) + "</div>" : "") +
          (app.withdrawnReason ? '<div class="muted" style="font-size:12px;margin-top:4px">Reason: ' + esc(app.withdrawnReason) + "</div>" : "") +
          '<div class="ap-card-meta">' +
            '<span>Owner: <strong>' + esc(app.ownerName || "Company") + "</strong>" + (app.ownerDisabled ? ' <span class="badge danger">Left company</span>' : "") + "</span>" +
            '<span>' + installs + " " + (installs === 1 ? "person uses it" : "people use it") + "</span>" +
            (app.updatedAt ? '<span title="' + esc(new Date(app.updatedAt).toLocaleString()) + '">Updated ' + h.ago(app.updatedAt) + "</span>" : "") +
          "</div>" +
        "</div>" +
        '<div class="ap-card-acts">' +
          '<button type="button" class="btn small" data-apps-act="toggle-drawer" data-drawer="releases" data-app="' + esc(app.hubAppId) + '">Releases</button>' +
          (state.isAdmin && app.ownerDisabled ? '<button type="button" class="btn small primary" data-apps-act="toggle-drawer" data-drawer="takeover" data-app="' + esc(app.hubAppId) + '">Take over</button>' : "") +
          ((state.canEdit && !app.recalled && app.state === "live") || (state.isAdmin && app.state === "withdrawn" && !app.recalled)
            ? '<button type="button" class="btn small danger ghost" data-apps-act="toggle-drawer" data-drawer="turnoff" data-app="' + esc(app.hubAppId) + '">Turn off\u2026</button>'
            : "") +
          (state.isAdmin && (app.recalled || app.state === "recalled")
            ? '<button type="button" class="btn small primary" data-apps-act="toggle-drawer" data-drawer="restore" data-app="' + esc(app.hubAppId) + '">Bring back</button>'
            : "") +
        "</div>" +
      "</div>" +
      renderAppDrawer(app, state, h) +
    "</div>";
  }

  function renderLightbox(state) {
    var lb = state.lightbox;
    if (!lb || !lb.src) return "";
    return '<div class="ap-lightbox" role="dialog" aria-modal="true" aria-label="Picture from the author" data-apps-act="close-lightbox">' +
      '<div class="ap-lightbox-box" data-apps-stop="1">' +
        '<div class="ap-lightbox-head"><strong>' + esc(lb.title || "Picture from the author") + '</strong><span class="badge">Picture from the author</span><span class="spacer"></span><button type="button" class="btn small" data-apps-act="close-lightbox">Close</button></div>' +
        '<div class="ap-lightbox-body"><img alt="' + esc(lb.title || "Picture from the author") + '" src="' + esc(lb.src) + '"></div>' +
      "</div></div>";
  }

  function render(state, h) {
    if (state.loading) {
      return '<div class="st-skeleton"><div class="st-skel-row"></div><div class="st-skel-row"></div><div class="st-skel-row"></div></div>';
    }
    var html = "";
    if (state.offline) {
      html += '<div class="st-offline" role="status"><strong>You\u2019re offline.</strong> Showing the last loaded apps list. Reconnect to review or manage apps.' +
        '<span class="spacer"></span><button type="button" class="btn small" data-apps-act="retry">Try again</button></div>';
    }
    if (state.error) {
      html += '<div class="st-err-card" role="alert"><div><strong>Could not load Company apps.</strong> ' + esc(state.error) + '</div><span class="spacer"></span>' +
        '<button type="button" class="btn small" data-apps-act="retry">Try again</button></div>';
      if (!state.apps.length && !state.approvals.length) return html;
    }

    var apps = state.apps || [];
    var approvals = state.approvals || [];
    var liveCount = apps.filter(function (a) { return a.state === "live"; }).length;
    var waitingCount = approvals.length || apps.filter(function (a) { return a.state === "waiting"; }).length;
    var withdrawnCount = apps.filter(function (a) { return a.recalled || a.state === "withdrawn" || a.state === "recalled"; }).length;

    html += '<div class="ap-head">' +
      '<div class="ap-head-main">' +
        '<div class="ap-head-title">Company apps ' +
          (waitingCount > 0 ? '<span class="badge warn">' + waitingCount + " waiting for approval</span>" : "") +
        "</div>" +
        '<p class="ap-head-sub">Apps teammates share with the company appear here. Approved apps update automatically while keeping each person\u2019s own changes.</p>' +
      "</div>" +
    "</div>";

    if (approvals.length > 0) {
      html += '<div class="ap-approvals" id="apps-approvals">' +
        approvals.map(function (it) { return renderApprovalCard(it, state, h); }).join("") +
      "</div>";
    } else if (state.isAdmin) {
      html += '<div class="st-note" style="margin-bottom:14px">No apps are waiting for approval right now.</div>';
    }

    var q = String(state.search || "").trim().toLowerCase();
    var stFilter = state.stateFilter || "all";
    var audFilter = state.audienceFilter || "all";

    html += '<div class="st-bar">' +
      '<input class="field" data-apps-search="1" value="' + esc(state.search || "") + '" placeholder="Search apps by name, description, or owner\u2026">' +
      '<select class="field" style="flex:0 1 190px" data-apps-aud="1">' +
        '<option value="all"' + (audFilter === "all" ? " selected" : "") + '>All audiences</option>' +
        '<option value="everybody"' + (audFilter === "everybody" ? " selected" : "") + '>Everybody</option>' +
        '<option value="opt_in"' + (audFilter === "opt_in" ? " selected" : "") + '>Whoever wants it</option>' +
      "</select></div>";

    html += '<div class="st-pills">' +
      [["all", "All", apps.length], ["live", "Live", liveCount], ["waiting", "Waiting", apps.filter(function (a) { return a.state === "waiting"; }).length], ["withdrawn", "Withdrawn", withdrawnCount]].map(function (p) {
        return '<button type="button" class="st-pill ' + (stFilter === p[0] ? "on" : "") + '" data-apps-act="filter-state" data-state="' + p[0] + '">' + p[1] + ' <span class="ct">' + p[2] + "</span></button>";
      }).join("") +
    "</div>";

    var filtered = apps.filter(function (a) {
      if (stFilter === "withdrawn") {
        if (!a.recalled && a.state !== "withdrawn" && a.state !== "recalled") return false;
      } else if (stFilter !== "all" && (a.recalled ? "recalled" : a.state) !== stFilter) return false;
      if (audFilter !== "all" && a.audience !== audFilter) return false;
      if (!q) return true;
      return (a.name + " " + (a.about || "") + " " + (a.ownerName || "")).toLowerCase().indexOf(q) >= 0;
    });

    if (!apps.length) {
      html += '<div class="card"><div class="empty">No company apps yet. Build an app in Helm and click <strong>Share with the company</strong> \u2014 it will show up right here.</div></div>';
    } else if (!filtered.length) {
      html += '<div class="card"><div class="empty">No apps match that search or filter. <button type="button" class="btn small ghost" data-apps-act="clear-filters">Clear filters</button></div></div>';
    } else {
      var limit = state.showAll ? filtered.length : PAGE_SIZE;
      var shown = filtered.slice(0, limit);
      html += '<div class="ap-grid">' + shown.map(function (a) { return renderAppCard(a, state, h); }).join("") + "</div>";
      if (filtered.length > limit) {
        html += '<div class="st-more" style="border:0"><button type="button" class="btn small" data-apps-act="show-more">Show all ' + filtered.length + " apps</button></div>";
      }
    }

    html += renderLightbox(state);
    return html;
  }

  return {
    safeImgSrc: safeImgSrc,
    audienceLabel: audienceLabel,
    render: render
  };
})();
`;

export interface AppsDashboardApi {
  safeImgSrc: (src: string) => string;
  audienceLabel: (aud: string) => string;
  render: (state: Record<string, unknown>, helpers: Record<string, unknown>) => string;
}

/** Evaluate `APPS_DASHBOARD_SCRIPT` inside a clean VM context for unit tests. */
export function loadAppsDashboard(): AppsDashboardApi {
  const ctx = vm.createContext({});
  vm.runInContext(`${APPS_DASHBOARD_SCRIPT}; this.__api = HelmApps;`, ctx);
  return (ctx as { __api: AppsDashboardApi }).__api;
}
