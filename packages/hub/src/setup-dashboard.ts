/**
 * Company Setup view for the Hub dashboard (`/dashboard#setup`, also `#template`).
 *
 * Self-contained plain browser JS + CSS (zero build step, zero external assets).
 * Answers without a manual: what everybody gets (grouped in plain words by kind),
 * who gets each item, whether people can remove or change it, adding from what
 * the admin already has, "What will change for whom" before releasing (with counts
 * and red removal confirmation), past releases with "Go back to this", and a live
 * preview of "What a new person sees in the first minute".
 *
 * Written with `String.raw`: keep ASCII-only (`\uXXXX` escapes), no backticks, no dollar-brace.
 */

import vm from "node:vm";
import { LOCK_OPTIONS_BY_KIND } from "@helm/protocol";

export const SETUP_DASHBOARD_STYLE = `
.st-head { display: flex; gap: 12px; align-items: flex-start; flex-wrap: wrap; margin-bottom: 14px; }
.st-head-main { flex: 1 1 280px; min-width: 0; }
.st-head-title { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 0 0 4px; font-size: 18px; font-weight: 600; }
.st-head-sub { margin: 0; color: var(--text-2); font-size: 13px; }
.st-head-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.st-offline { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; background: var(--warn-soft); border: 1px solid rgba(242,196,109,0.4); border-radius: var(--radius); padding: 10px 14px; margin-bottom: 14px; font-size: 13px; color: var(--text); }
.st-err-card { background: var(--danger-soft); border: 1px solid rgba(255,138,138,0.35); border-radius: var(--radius); padding: 16px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 14px; }
.st-err-card strong { color: var(--danger); }
.st-skeleton { display: grid; gap: 12px; }
.st-skel-row { height: 68px; border-radius: var(--radius); background: linear-gradient(90deg, var(--panel) 25%, var(--panel-2) 50%, var(--panel) 75%); border: 1px solid var(--line); }
.st-steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 12px; margin-bottom: 16px; }
.st-step { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
.st-step.active { border-color: var(--accent); background: linear-gradient(180deg, var(--panel-2), var(--panel)); }
.st-step.done { border-color: rgba(111,211,165,0.4); }
.st-step-num { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--panel-2); border: 1px solid var(--line-strong); color: var(--text-2); flex-shrink: 0; }
.st-step.active .st-step-num { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
.st-step.done .st-step-num { background: var(--ok-soft); border-color: var(--ok); color: var(--ok); }
.st-step-top { display: flex; gap: 8px; align-items: center; font-weight: 600; font-size: 13.5px; }
.st-step p { margin: 0; color: var(--text-2); font-size: 12.5px; flex: 1; }
.st-step-acts { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
.st-bar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
.st-bar .field { flex: 1 1 220px; min-width: 0; }
.st-pills { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 14px; }
.st-pill { min-height: 28px; background: var(--panel); border: 1px solid var(--line-strong); color: var(--text-2); padding: 4px 12px; border-radius: 999px; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
@media (max-width: 640px) { .st-pill { min-height: 44px; padding: 8px 14px; font-size: 13px; } }
.st-pill:hover { color: var(--text); border-color: var(--accent); }
.st-pill.on { background: var(--accent-soft); border-color: var(--accent); color: var(--text); font-weight: 600; }
.st-pill .ct { font-variant-numeric: tabular-nums; opacity: 0.8; font-size: 11px; }
.st-groups { display: grid; gap: 14px; }
.st-group-desc { font-size: 12px; color: var(--text-3); font-weight: 400; margin-left: 4px; }
.st-list { display: grid; }
.st-row { padding: 12px 16px; border-bottom: 1px solid var(--line); display: grid; gap: 8px; }
.st-row:last-child { border-bottom: 0; }
.st-row.is-added { border-left: 3px solid var(--ok); }
.st-row.is-updated { border-left: 3px solid var(--accent); }
.st-row.is-removed { border-left: 3px solid var(--danger); background: var(--danger-soft); }
.st-row-top { display: flex; gap: 10px; align-items: flex-start; flex-wrap: wrap; }
.st-row-info { flex: 1 1 240px; min-width: 0; }
.st-row-name { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-weight: 600; font-size: 13.5px; }
.st-row-title { overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.st-row-desc { color: var(--text-2); font-size: 12.5px; margin-top: 2px; overflow-wrap: anywhere; }
.st-row-rules { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; margin-top: 5px; font-size: 12px; color: var(--text-3); }
.st-rule-locked { color: var(--warn); font-weight: 500; }
.st-row-acts { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-left: auto; }
.st-edit-box { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 10px; padding: 12px; display: grid; gap: 10px; margin-top: 4px; }
.st-edit-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 10px; }
.st-field-lbl { display: grid; gap: 4px; font-size: 12px; color: var(--text-2); }
.st-check { display: flex; gap: 8px; align-items: flex-start; font-size: 12.5px; color: var(--text); cursor: pointer; }
.st-check input { margin-top: 3px; flex-shrink: 0; }
.st-locks { display: flex; gap: 8px; flex-wrap: wrap; }
.st-panel { background: var(--panel); border: 1px solid var(--accent); border-radius: var(--radius); margin-bottom: 16px; overflow: hidden; box-shadow: 0 12px 32px rgba(0,0,0,0.22); }
.st-panel-head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); background: var(--panel-2); }
.st-panel-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
.st-panel-body { padding: 14px 16px; display: grid; gap: 12px; }
.st-subtabs { display: flex; gap: 6px; flex-wrap: wrap; }
.st-cand-list { display: grid; gap: 8px; max-height: 360px; overflow-y: auto; }
.st-cand { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 10px 12px; background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; }
.st-cand-info { flex: 1 1 200px; min-width: 0; }
.st-note { font-size: 12px; color: var(--text-2); background: var(--bg-raised); border: 1px solid var(--line); border-radius: 9px; padding: 8px 11px; }
.st-diff-group { display: grid; gap: 6px; }
.st-diff-group h4 { margin: 0; font-size: 12.5px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-2); }
.st-diff-item { display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; padding: 8px 11px; border-radius: 9px; background: var(--bg-raised); border: 1px solid var(--line); font-size: 13px; }
.st-diff-item.add { border-color: rgba(111,211,165,0.35); }
.st-diff-item.chg { border-color: rgba(143,179,255,0.35); }
.st-diff-item.rem { border-color: rgba(255,138,138,0.55); background: var(--danger-soft); }
.st-danger-box { background: var(--danger-soft); border: 1px solid rgba(255,138,138,0.55); border-radius: 10px; padding: 12px 14px; display: grid; gap: 8px; }
.st-danger-box h4 { margin: 0; color: var(--danger); font-size: 13.5px; }
.st-preview-shell { background: var(--bg-raised); border: 1px solid var(--line-strong); border-radius: 12px; padding: 16px; display: grid; gap: 14px; }
.st-preview-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 12px; }
.st-preview-box { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px; display: grid; gap: 8px; align-content: start; }
.st-preview-box h4 { margin: 0; font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 6px; }
.st-preview-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.st-preview-list li { display: flex; gap: 8px; align-items: flex-start; font-size: 12.5px; color: var(--text-2); }
.st-preview-list li strong { color: var(--text); }
.st-rel-row { display: flex; gap: 10px; align-items: flex-start; flex-wrap: wrap; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.st-rel-row:last-child { border-bottom: 0; }
.st-rel-main { flex: 1 1 240px; min-width: 0; }
.st-rel-confirm { margin-top: 8px; padding: 10px 12px; border-radius: 9px; background: var(--warn-soft); border: 1px solid rgba(242,196,109,0.4); display: grid; gap: 8px; font-size: 12.5px; }
.st-more { padding: 10px 16px; border-top: 1px solid var(--line); text-align: center; }
.st-ai-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 10px; padding: 12px 16px; }
.st-ai-item { background: var(--bg-raised); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.st-ai-item strong { font-size: 13.5px; color: var(--text); }
.st-ai-foot { padding: 0 16px 12px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12.5px; color: var(--text-2); }
@media (max-width: 640px) {
  .st-row { padding: 10px 12px; }
  .st-row-acts { margin-left: 0; width: 100%; }
  .st-head-actions { width: 100%; }
  .st-panel-body { padding: 12px; }
}
`;

export const SETUP_DASHBOARD_SCRIPT = String.raw`
var HelmSetup = (function () {
  "use strict";

  var DOT = " \u00b7 ";
  var PAGE_LIMIT = 12;

  var GROUPS = [
    { id: "apps", label: "Apps", desc: "Company pages and tools people open in Helm.", kinds: ["app"] },
    { id: "connections", label: "Connections", desc: "Services Helm connects to. Each person signs in as themselves.", kinds: ["connection"] },
    { id: "sites", label: "Sites", desc: "Everyday web links pinned in the sidebar.", kinds: ["site"] },
    { id: "skills", label: "Skills", desc: "Step-by-step guides Helm follows.", kinds: ["skill"] },
    { id: "knowledge", label: "Facts & habits", desc: "What Helm remembers and how the company works.", kinds: ["fact", "habit"] },
    { id: "voice", label: "Voice & words", desc: "Names, spellings, and voice shortcuts.", kinds: ["dictation_word", "dictation_snippet", "dictation_config"] },
    { id: "routines", label: "Schedules & automations", desc: "Background routines that run on their own.", kinds: ["schedule", "automation"] },
    { id: "onboarding", label: "Tools & first steps", desc: "Helpful tools and the checklist for a new person.", kinds: ["harness", "first_step"] }
  ];

  var KIND_LABEL = {
    app: "App",
    connection: "Connection",
    site: "Site",
    skill: "Skill",
    fact: "Fact",
    habit: "Habit",
    dictation_word: "Word",
    dictation_snippet: "Voice shortcut",
    dictation_config: "Voice setting",
    schedule: "Schedule",
    automation: "Automation",
    harness: "Tool",
    first_step: "First step"
  };

  var LOCK_OPTIONS = ` + JSON.stringify(LOCK_OPTIONS_BY_KIND) + String.raw`;

  var STARTER_ITEMS = [
    { id: "team-chat", kind: "site", label: "Team Chat", description: "Company chat pinned in the sidebar.", who: "everybody", must: true, locked: ["url"], data: { url: "https://chat.example.com" } },
    { id: "handbook", kind: "site", label: "Company Handbook", description: "Guides, policies, and how we work.", who: "everybody", must: false, locked: [], data: { url: "https://docs.example.com" } },
    { id: "plain-language", kind: "habit", label: "Write to customers in plain language", description: "Keep replies short, friendly, and free of internal jargon.", who: "everybody", must: false, locked: [], data: { text: "Write to customers in plain language, without internal jargon." } },
    { id: "sign-in-chat", kind: "first_step", label: "Sign in to Team Chat", description: "Open Team Chat from the sidebar and sign in with your work email.", who: "everybody", must: false, locked: [], data: { stepKind: "signin" } },
    { id: "mic-check", kind: "first_step", label: "Allow microphone for voice dictation", description: "Turn on microphone access so you can speak instead of typing.", who: "everybody", must: false, locked: [], data: { stepKind: "signin" } }
  ];

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function itemKey(it) { return String(it.kind || "item") + ":" + String(it.id || ""); }

  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  function normalizeItem(raw) {
    var it = raw && typeof raw === "object" ? raw : {};
    var whoObj = it.who && typeof it.who === "object" ? it.who : null;
    var who = (it.who === "role" || (whoObj && typeof whoObj.role === "string")) ? "role" : "everybody";
    var role = who === "role" ? String((whoObj && whoObj.role) || it.role || "editor") : undefined;
    var locked = Array.isArray(it.locked) ? it.locked.map(String).filter(Boolean) : [];
    var data = it.data && typeof it.data === "object" ? clone(it.data) : {};
    var desc = String(it.description || it.about || (typeof data.description === "string" ? data.description : "") || "");
    return {
      id: String(it.id || ("item-" + Math.random().toString(36).slice(2, 8))),
      kind: String(it.kind || "fact"),
      label: String(it.label || it.name || it.title || it.id || "Untitled"),
      description: desc,
      who: who,
      role: role,
      must: !!it.must,
      locked: locked,
      data: data
    };
  }

  /** Serialize a UI SetupItem into the Hub API wire shape (SetupItemSchema). */
  function toWireItem(raw) {
    var it = normalizeItem(raw);
    var data = clone(it.data || {});
    if (it.description && !data.description) data.description = it.description;
    return {
      id: it.id,
      kind: it.kind,
      label: it.label,
      who: it.who === "role" ? { role: it.role || "editor" } : "everybody",
      must: !!it.must,
      locked: it.locked.slice(),
      data: data
    };
  }

  /** Convert a legacy Master Template object into plain SetupItem rows (for fallback before A2a merges). */
  function fromLegacyTemplate(tpl) {
    if (!tpl || typeof tpl !== "object") return [];
    var out = [];
    (tpl.webApps || []).forEach(function (w) {
      out.push(normalizeItem({ id: w.id, kind: "site", label: w.name, description: w.url || "", who: "everybody", must: false, locked: [], data: { url: w.url || "" } }));
    });
    (tpl.mcpServers || []).forEach(function (m) {
      var auth = m.oauth && m.oauth.enabled !== false ? "Each person signs in" : (m.requiredSecrets && m.requiredSecrets.length ? "Each person adds their own key" : "Ready to use");
      out.push(normalizeItem({ id: m.id, kind: "connection", label: m.name, description: (m.url || m.command || "") + (auth ? DOT + auth : ""), who: "everybody", must: false, locked: [], data: { url: m.url || "", command: m.command || "", needsSignIn: !!(m.oauth && m.oauth.enabled !== false), requiredSecrets: m.requiredSecrets || [] } }));
    });
    (tpl.recommendedHarnesses || []).forEach(function (h) {
      out.push(normalizeItem({ id: h.id, kind: "harness", label: h.name, description: h.installHint || h.command || "", who: "everybody", must: !!h.required, locked: [], data: { command: h.command, installHint: h.installHint } }));
    });
    var mem = tpl.memory || {};
    (mem.facts || []).forEach(function (f) {
      out.push(normalizeItem({ id: f.id, kind: "fact", label: String(f.content || "").slice(0, 72), description: f.content || "", who: "everybody", must: false, locked: [], data: { content: f.content } }));
    });
    (mem.workingBlocks || []).forEach(function (b) {
      var isSkill = String(b.title || "").indexOf("guide:") === 0;
      out.push(normalizeItem({ id: b.id, kind: isSkill ? "skill" : "fact", label: isSkill ? String(b.title).slice(6).trim() : b.title, description: String(b.content || "").slice(0, 160), who: "everybody", must: false, locked: [], data: { content: b.content } }));
    });
    (tpl.habits || []).forEach(function (h) {
      out.push(normalizeItem({ id: h.id, kind: "habit", label: String(h.text || "").slice(0, 72), description: h.text || "", who: "everybody", must: false, locked: [], data: { text: h.text } }));
    });
    var dic = tpl.dictation || {};
    (dic.dictionaryWords || []).forEach(function (w, idx) {
      out.push(normalizeItem({ id: "word-" + idx + "-" + w.toLowerCase().replace(/[^a-z0-9]+/g, "-"), kind: "dictation_word", label: w, description: "Spelled this way when speaking.", who: "everybody", must: false, locked: [], data: { word: w } }));
    });
    (dic.snippets || []).forEach(function (s, idx) {
      out.push(normalizeItem({ id: "snip-" + idx, kind: "dictation_snippet", label: s.trigger, description: s.expansion, who: "everybody", must: false, locked: [], data: { trigger: s.trigger, expansion: s.expansion } }));
    });
    (tpl.onboardingSteps || []).forEach(function (s) {
      out.push(normalizeItem({ id: s.id, kind: "first_step", label: s.title, description: s.description || "", who: "everybody", must: false, locked: [], data: { stepKind: s.kind, refId: s.refId } }));
    });
    return out;
  }

  function whoLabel(item) {
    if (item.who !== "role") return "Everybody";
    var r = String(item.role || "editor");
    if (r === "admin") return "Admins only";
    if (r === "editor") return "Editors & admins";
    if (r === "person") return "People only";
    return "Role: " + r;
  }

  function lockOptionLabel(kind, lockId) {
    if (lockId === "*" || lockId === "all") return "Everything";
    var opts = LOCK_OPTIONS[kind] || [];
    for (var i = 0; i < opts.length; i++) {
      if (opts[i].id === lockId) return opts[i].label;
    }
    return lockId;
  }

  function describeRules(item) {
    var who = whoLabel(item);
    var whoQuiet = item.who !== "role" ? "Everybody gets it" : (who + " get it");
    var remove = item.must ? "stays" : "can be removed";
    var locks = Array.isArray(item.locked) ? item.locked : [];
    var edit;
    var editHtml;
    var editTone;
    if (locks.indexOf("*") >= 0 || locks.indexOf("all") >= 0) {
      edit = "cannot be changed";
      editHtml = '<span class="st-rule-locked">cannot be changed</span>';
      editTone = "locked";
    } else if (locks.length > 0) {
      var lockNames = locks.map(function (l) {
        var lbl = lockOptionLabel(item.kind, l).toLowerCase();
        return locks.length === 1 && (l === "url" || l === "auth") ? "its " + lbl : lbl;
      }).join(", ");
      edit = "can be changed, except " + lockNames;
      editHtml = 'can be changed, except <span class="st-rule-locked">' + esc(lockNames) + "</span>";
      editTone = "locked";
    } else {
      edit = "can be changed";
      editHtml = "can be changed";
      editTone = "open";
    }
    return {
      who: who,
      whoQuiet: whoQuiet,
      remove: remove,
      edit: edit,
      editTone: editTone,
      lineText: whoQuiet + DOT + remove + DOT + edit,
      lineHtml: esc(whoQuiet + DOT + remove + DOT) + editHtml
    };
  }

  function itemAudienceCount(item, counts) {
    var c = counts || {};
    var total = Number(c.everybody || 0);
    if (item.who !== "role") return total;
    var byRole = c.byRole || {};
    if (item.role === "admin") return Number(byRole.admin || 0);
    if (item.role === "editor") return Number(byRole.editor || 0) + Number(byRole.admin || 0);
    return Number(byRole[item.role] || 0);
  }

  function itemMatchesRole(item, role) {
    if (item.who !== "role") return true;
    if (item.role === "admin") return role === "admin";
    if (item.role === "editor") return role === "editor" || role === "admin";
    return item.role === role;
  }

  function diffItemDetails(before, after) {
    var notes = [];
    if (before.label !== after.label) notes.push("Renamed to \"" + after.label + "\"");
    if ((before.description || "") !== (after.description || "")) notes.push("Updated description");
    if (before.who !== after.who || before.role !== after.role) notes.push("Who gets it: " + whoLabel(before) + " \u2192 " + whoLabel(after));
    if (!!before.must !== !!after.must) notes.push(after.must ? "Now always stays (cannot be removed)" : "People can now remove it");
    var bLock = (before.locked || []).slice().sort().join(",");
    var aLock = (after.locked || []).slice().sort().join(",");
    if (bLock !== aLock) notes.push(describeRules(after).edit);
    if (JSON.stringify(before.data || {}) !== JSON.stringify(after.data || {})) notes.push("Updated details");
    return notes;
  }

  function computeDiff(savedItems, draftItems, peopleCounts) {
    var savedMap = {};
    var draftMap = {};
    (savedItems || []).forEach(function (it) { savedMap[itemKey(it)] = it; });
    (draftItems || []).forEach(function (it) { draftMap[itemKey(it)] = it; });

    var added = [];
    var updated = [];
    var removed = [];
    var unchanged = 0;

    (draftItems || []).forEach(function (it) {
      var k = itemKey(it);
      var prev = savedMap[k];
      if (!prev) {
        added.push({ item: it, count: itemAudienceCount(it, peopleCounts) });
      } else {
        var notes = diffItemDetails(prev, it);
        if (notes.length) updated.push({ item: it, before: prev, notes: notes, count: itemAudienceCount(it, peopleCounts) });
        else unchanged++;
      }
    });

    (savedItems || []).forEach(function (it) {
      var k = itemKey(it);
      if (!draftMap[k]) {
        removed.push({ item: it, count: itemAudienceCount(it, peopleCounts) });
      }
    });

    var maxAffected = 0;
    added.concat(updated).concat(removed).forEach(function (e) {
      if (e.count > maxAffected) maxAffected = e.count;
    });

    var summaryParts = [];
    if (added.length) summaryParts.push("Added " + added.length + " " + (added.length === 1 ? "item" : "items") + " (" + added.slice(0, 2).map(function (x) { return x.item.label; }).join(", ") + (added.length > 2 ? ", \u2026" : "") + ")");
    if (updated.length) summaryParts.push("Updated " + updated.length + " " + (updated.length === 1 ? "item" : "items"));
    if (removed.length) summaryParts.push("Removed " + removed.length + " " + (removed.length === 1 ? "item" : "items") + " (" + removed.slice(0, 2).map(function (x) { return x.item.label; }).join(", ") + (removed.length > 2 ? ", \u2026" : "") + ")");

    return {
      added: added,
      updated: updated,
      removed: removed,
      unchanged: unchanged,
      totalChanges: added.length + updated.length + removed.length,
      affectedPeople: maxAffected,
      autoSummary: summaryParts.join("; ") || "No changes yet"
    };
  }

  function kindOfGroup(groupId) {
    for (var i = 0; i < GROUPS.length; i++) if (GROUPS[i].id === groupId) return GROUPS[i];
    return null;
  }

  function groupForKind(kind) {
    for (var i = 0; i < GROUPS.length; i++) {
      if (GROUPS[i].kinds.indexOf(kind) >= 0) return GROUPS[i];
    }
    return GROUPS[GROUPS.length - 1];
  }

  function renderOnboardingSteps(state, diff) {
    var hasItems = state.draft.length > 0;
    var hasCustomized = state.draft.some(function (it) { return it.must || (it.locked && it.locked.length > 0) || it.who === "role"; }) || state.step2Visited;
    var step1Done = hasItems;
    var step2Done = hasItems && hasCustomized;
    var step3Done = state.release > 0 && diff.totalChanges === 0;
    var active = !step1Done ? 1 : !step2Done ? 2 : 3;

    var card1 = '<div class="st-step ' + (step1Done ? "done" : active === 1 ? "active" : "") + '">' +
      '<div class="st-step-top"><span class="st-step-num">' + (step1Done ? "\u2713" : "1") + '</span>Pick what people get on day one</div>' +
      '<p>Add apps, connections, sites, or facts from your own Helm \u2014 or start with a few starter items.</p>' +
      '<div class="st-step-acts">' +
        (state.canEdit ? '<button type="button" class="btn small primary" data-setup-act="open-picker">Add from what you have</button>' +
        '<button type="button" class="btn small" data-setup-act="load-starter">Start with starter items</button>' : '<span class="muted">Ask an editor or admin to add the first items.</span>') +
      "</div></div>";

    var card2 = '<div class="st-step ' + (step2Done ? "done" : active === 2 ? "active" : "") + '">' +
      '<div class="st-step-top"><span class="st-step-num">' + (step2Done ? "\u2713" : "2") + '</span>Decide what stays fixed</div>' +
      '<p>On each item, choose who gets it, whether people can remove it, and which parts stay locked.</p>' +
      '<div class="st-step-acts">' +
        (hasItems && state.canEdit ? '<button type="button" class="btn small" data-setup-act="edit-first">Review rules on first item</button>' : '<span class="muted">' + (hasItems ? "Each item below shows its rules." : "Available once you add an item.") + "</span>") +
      "</div></div>";

    var card3 = '<div class="st-step ' + (step3Done ? "done" : active === 3 ? "active" : "") + '">' +
      '<div class="st-step-top"><span class="st-step-num">' + (step3Done ? "\u2713" : "3") + '</span>Preview and release</div>' +
      '<p>See exactly what a new person gets in their first minute, check who is affected, and release it.</p>' +
      '<div class="st-step-acts">' +
        '<button type="button" class="btn small" data-setup-act="toggle-preview"' + (!hasItems ? " disabled" : "") + '>What a new person sees</button>' +
        (state.canEdit ? '<button type="button" class="btn small primary" data-setup-act="open-review"' + (!hasItems || diff.totalChanges === 0 ? " disabled" : "") + '>Review &amp; release</button>' : "") +
      "</div></div>";

    return '<div class="st-steps" data-setup-onboarding="1">' + card1 + card2 + card3 + "</div>";
  }

  function renderItemEditBox(item, state) {
    var lockOpts = LOCK_OPTIONS[item.kind] || [{ id: "*", label: "Whole item" }];
    var locks = item.locked || [];
    var k = itemKey(item);
    var lockHtml = lockOpts.map(function (opt) {
      var checked = locks.indexOf(opt.id) >= 0;
      var disabled = !state.canLock;
      return '<label class="st-check" title="' + esc(disabled ? "Only admins can change locks" : "") + '">' +
        '<input type="checkbox" data-setup-lock="' + esc(k) + '" data-lock-id="' + esc(opt.id) + '"' + (checked ? " checked" : "") + (disabled ? " disabled" : "") + ">" +
        "<span>" + esc(opt.label) + "</span></label>";
    }).join("");

    return '<div class="st-edit-box" data-setup-edit-box="' + esc(k) + '">' +
      '<div class="st-edit-grid">' +
        '<label class="st-field-lbl"><span>Name</span><input class="field" data-setup-field="label" data-item-key="' + esc(k) + '" value="' + esc(item.label) + '"></label>' +
        '<label class="st-field-lbl"><span>Who gets it</span><select class="field" data-setup-field="who" data-item-key="' + esc(k) + '">' +
          '<option value="everybody"' + (item.who !== "role" ? " selected" : "") + '>Everybody</option>' +
          '<option value="role:editor"' + (item.who === "role" && item.role === "editor" ? " selected" : "") + '>Editors &amp; admins</option>' +
          (state.canLock || (item.who === "role" && item.role === "admin")
            ? '<option value="role:admin"' + (item.who === "role" && item.role === "admin" ? " selected" : "") + (!state.canLock ? " disabled" : "") + '>Admins only</option>'
            : "") +
        "</select></label>" +
      "</div>" +
      '<label class="st-field-lbl"><span>Plain-English note shown to teammates</span><input class="field" data-setup-field="description" data-item-key="' + esc(k) + '" value="' + esc(item.description || "") + '" placeholder="What this is for"></label>' +
      '<label class="st-check" title="' + esc(state.canLock ? "" : "Only admins can change required items") + '"><input type="checkbox" data-setup-field="must" data-item-key="' + esc(k) + '"' + (item.must ? " checked" : "") + (state.canLock ? "" : " disabled") + '>' +
        '<span><strong>Always stays</strong> \u2014 people cannot remove this from their Helm' + (state.canLock ? "" : ' <span class="muted">(admins only)</span>') + "</span></label>" +
      '<div class="st-field-lbl"><span>Locked parts' + (state.canLock ? "" : ' <span class="muted">(admins only)</span>') + '</span><div class="st-locks">' + lockHtml + "</div></div>" +
      '<div class="form-row"><button type="button" class="btn small" data-setup-act="toggle-edit" data-item-key="' + esc(k) + '">Done</button></div>' +
    "</div>";
  }

  function renderItemRow(item, status, state) {
    var k = itemKey(item);
    var rules = describeRules(item);
    var editing = !!state.editOpen[k];
    var statusBadge = status === "added"
      ? '<span class="badge ok">New</span>'
      : status === "updated"
        ? '<span class="badge accent">Changed</span>'
        : status === "removed"
          ? '<span class="badge danger">Will be removed</span>'
          : "";

    return '<div class="st-row' + (status ? " is-" + status : "") + '" data-setup-item="' + esc(k) + '">' +
      '<div class="st-row-top">' +
        '<div class="st-row-info">' +
          '<div class="st-row-name">' +
            '<span class="st-row-title" title="' + esc(item.label) + '">' + esc(item.label) + "</span>" +
            '<span class="badge">' + esc(KIND_LABEL[item.kind] || item.kind) + "</span>" +
            statusBadge +
          "</div>" +
          (item.description ? '<div class="st-row-desc">' + esc(item.description) + "</div>" : "") +
          '<div class="st-row-rules">' + rules.lineHtml + "</div>" +
        "</div>" +
        (state.canEdit ? '<div class="st-row-acts">' +
          (status === "removed"
            ? '<button type="button" class="btn small" data-setup-act="undo-remove" data-item-key="' + esc(k) + '">Keep item</button>'
            : '<button type="button" class="btn small" data-setup-act="toggle-edit" data-item-key="' + esc(k) + '">' + (editing ? "Close" : "Rules &amp; edit") + "</button>" +
              '<button type="button" class="btn small danger ghost" data-setup-act="remove-item" data-item-key="' + esc(k) + '">Remove</button>') +
        "</div>" : "") +
      "</div>" +
      (editing && state.canEdit && status !== "removed" ? renderItemEditBox(item, state) : "") +
    "</div>";
  }

  function renderPickerPanel(state) {
    if (!state.pickerOpen) return "";
    var tab = state.pickerTab || "mine";
    var draftKeys = {};
    state.draft.forEach(function (it) { draftKeys[itemKey(it)] = true; });
    var q = String(state.pickerSearch || "").trim().toLowerCase();
    var kindFilter = state.pickerKind || "all";

    var body = '<div class="st-subtabs">' +
      '<button type="button" class="st-pill ' + (tab === "mine" ? "on" : "") + '" data-setup-act="picker-tab" data-tab-id="mine">From what you have</button>' +
      '<button type="button" class="st-pill ' + (tab === "new" ? "on" : "") + '" data-setup-act="picker-tab" data-tab-id="new">Create a new item</button>' +
    "</div>";

    if (tab === "mine") {
      body += '<div class="st-note">Pick anything from your own Helm to give to the company. <strong>Your personal passwords, tokens, and sign-ins are never copied</strong> \u2014 each person signs in as themselves.</div>';
      if (state.candidatesLoading) {
        body += '<div class="empty">Looking at what is on your Helm\u2026</div>';
      } else if (state.candidatesError) {
        body += '<div class="st-err-card"><div><strong>Could not load your items.</strong> ' + esc(state.candidatesError) + '</div><span class="spacer"></span><button type="button" class="btn small" data-setup-act="reload-candidates">Try again</button></div>';
      } else {
        var cands = (state.candidates || []).filter(function (c) {
          if (kindFilter !== "all" && c.kind !== kindFilter) return false;
          if (!q) return true;
          return (c.label + " " + (c.description || "") + " " + (KIND_LABEL[c.kind] || c.kind)).toLowerCase().indexOf(q) >= 0;
        });
        body += '<div class="st-bar">' +
          '<input class="field" data-setup-picker-search="1" value="' + esc(state.pickerSearch || "") + '" placeholder="Search your apps, connections, sites, skills, facts\u2026">' +
          '<select class="field" style="flex:0 1 180px" data-setup-picker-kind="1">' +
            '<option value="all"' + (kindFilter === "all" ? " selected" : "") + '>All kinds</option>' +
            Object.keys(KIND_LABEL).map(function (k) { return '<option value="' + k + '"' + (kindFilter === k ? " selected" : "") + ">" + esc(KIND_LABEL[k]) + "</option>"; }).join("") +
          "</select></div>";
        if (!cands.length) {
          body += '<div class="empty">' + (state.candidates && state.candidates.length ? "Nothing matches that search." : "No items found from your Helm yet. You can create one in \"Create a new item\" or share an app from Helm first.") + "</div>";
        } else {
          body += '<div class="st-cand-list">' + cands.slice(0, 60).map(function (c, idx) {
            var k = itemKey(c);
            var inSetup = !!draftKeys[k];
            return '<div class="st-cand">' +
              '<div class="st-cand-info">' +
                '<div><strong>' + esc(c.label) + '</strong> <span class="badge">' + esc(KIND_LABEL[c.kind] || c.kind) + "</span>" +
                (c.hasSecrets ? ' <span class="badge ok">Sign-in stripped</span>' : "") + "</div>" +
                (c.description ? '<div class="muted" style="font-size:12px">' + esc(c.description) + "</div>" : "") +
              "</div>" +
              (inSetup
                ? '<span class="badge accent">In setup</span>'
                : '<button type="button" class="btn small primary" data-setup-act="add-candidate" data-cand-idx="' + idx + '" data-item-key="' + esc(k) + '">+ Add to setup</button>') +
            "</div>";
          }).join("") + "</div>";
        }
      }
    } else {
      var nKind = state.newItemKind || "site";
      body += '<form id="setup-create-item" class="st-edit-grid">' +
        '<label class="st-field-lbl"><span>Kind</span><select class="field" name="kind" data-setup-new-kind="1">' +
          ["site", "connection", "skill", "fact", "habit", "dictation_word", "dictation_snippet", "harness", "first_step"].map(function (k) {
            return '<option value="' + k + '"' + (nKind === k ? " selected" : "") + ">" + esc(KIND_LABEL[k]) + "</option>";
          }).join("") +
        "</select></label>" +
        '<label class="st-field-lbl"><span>Name</span><input class="field" name="label" required placeholder="e.g. Company Handbook or Orders Service"></label>' +
        '<label class="st-field-lbl"><span>Who gets it</span><select class="field" name="who"><option value="everybody">Everybody</option><option value="role:editor">Editors &amp; admins</option>' + (state.canLock ? '<option value="role:admin">Admins only</option>' : "") + '</select></label>' +
        (nKind === "site" || nKind === "connection" ? '<label class="st-field-lbl"><span>Address (URL)</span><input class="field" name="url" type="url" placeholder="https://\u2026"></label>' : "") +
        '<label class="st-field-lbl" style="grid-column:1 / -1"><span>Short plain-English note</span><input class="field" name="description" placeholder="What teammates get or what they should do"></label>' +
        (state.canLock ? '<label class="st-check" style="grid-column:1 / -1"><input type="checkbox" name="must"><span>Always stays (people cannot remove it)</span></label>' : "") +
        '<div class="form-row" style="grid-column:1 / -1"><button type="submit" class="btn primary small">Add to setup</button><button type="button" class="btn small ghost" data-setup-act="close-picker">Cancel</button></div>' +
      "</form>";
    }

    return '<div class="st-panel" id="setup-picker">' +
      '<div class="st-panel-head"><h3>Add to company setup</h3><span class="spacer"></span><button type="button" class="btn small ghost" data-setup-act="close-picker">Close</button></div>' +
      '<div class="st-panel-body">' + body + "</div></div>";
  }

  function renderReviewPanel(state, diff) {
    if (!state.reviewOpen) return "";
    var counts = state.peopleCounts || { everybody: 0, byRole: {} };
    var hasRemovals = diff.removed.length > 0;
    var releaseDisabled = state.releasing || diff.totalChanges === 0 || (hasRemovals && !state.confirmRemovals);

    var body = '<div class="grid kpis" style="margin:0">' +
      '<div class="kpi"><div class="label">People affected</div><div class="value">' + Number(diff.affectedPeople || 0).toLocaleString() + '</div><div class="sub">of ' + Number(counts.everybody || 0).toLocaleString() + ' active ' + (counts.everybody === 1 ? "person" : "people") + '</div></div>' +
      '<div class="kpi"><div class="label">Added</div><div class="value" style="color:var(--ok)">' + (diff.added.length ? "+" + diff.added.length : "0") + '</div><div class="sub">new items</div></div>' +
      '<div class="kpi"><div class="label">Updated</div><div class="value" style="color:var(--accent)">' + diff.updated.length + '</div><div class="sub">changed items</div></div>' +
      '<div class="kpi ' + (hasRemovals ? "danger" : "") + '"><div class="label">Removed</div><div class="value">' + (hasRemovals ? "-" + diff.removed.length : "0") + '</div><div class="sub">' + (hasRemovals ? "confirmation required" : "no removals") + '</div></div>' +
    "</div>";

    if (diff.totalChanges === 0) {
      body += '<div class="empty">Your current setup matches Release ' + esc(state.release) + ". Make a change first, then come back to release.</div>";
    } else {
      if (diff.added.length) {
        body += '<div class="st-diff-group"><h4>Added (' + diff.added.length + ")</h4>" + diff.added.map(function (entry) {
          var rules = describeRules(entry.item);
          return '<div class="st-diff-item add"><span class="badge ok">Added</span><div><strong>' + esc(entry.item.label) + '</strong> <span class="muted">(' + esc(KIND_LABEL[entry.item.kind] || entry.item.kind) + ')</span><div class="muted" style="font-size:12px">' +
            esc(rules.who) + " (" + entry.count + " " + (entry.count === 1 ? "person" : "people") + ")" + DOT + esc(rules.remove) + DOT + esc(rules.edit) + "</div></div></div>";
        }).join("") + "</div>";
      }
      if (diff.updated.length) {
        body += '<div class="st-diff-group"><h4>Updated (' + diff.updated.length + ")</h4>" + diff.updated.map(function (entry) {
          return '<div class="st-diff-item chg"><span class="badge accent">Updated</span><div><strong>' + esc(entry.item.label) + '</strong> <span class="muted">(' + entry.count + " " + (entry.count === 1 ? "person" : "people") + ')</span><div class="muted" style="font-size:12px">' +
            esc(entry.notes.join(DOT)) + "</div></div></div>";
        }).join("") + "</div>";
      }
      if (hasRemovals) {
        body += '<div class="st-danger-box"><h4>Removals (' + diff.removed.length + ') \u2014 please check carefully</h4>' +
          '<div class="dim" style="font-size:12.5px">Removing an item takes it off the setup for teammates who have not changed it. Teammates who made their own changes keep their copy without future updates.</div>' +
          diff.removed.map(function (entry) {
            return '<div class="st-diff-item rem"><span class="badge danger">Removed</span><div><strong>' + esc(entry.item.label) + '</strong> <span class="muted">(' + esc(KIND_LABEL[entry.item.kind] || entry.item.kind) + ')</span><div style="font-size:12px;color:var(--danger)">Affects ' +
              entry.count + " " + (entry.count === 1 ? "person" : "people") + " (" + esc(whoLabel(entry.item)) + ")</div></div></div>";
          }).join("") +
          '<label class="st-check"><input type="checkbox" data-setup-confirm-removals="1"' + (state.confirmRemovals ? " checked" : "") + '>' +
          '<span><strong>Yes, remove ' + diff.removed.length + " " + (diff.removed.length === 1 ? "item" : "items") + "</strong> from the company setup for affected teammates.</span></label>" +
        "</div>";
      }

      body += '<label class="st-field-lbl"><span>Plain-English note for teammates (shown in "What\u2019s new")</span>' +
        '<input class="field" data-setup-release-words="1" value="' + esc(state.releaseWords || diff.autoSummary) + '" placeholder="Describe what changed in one sentence"></label>';
      if (state.clashes && state.clashes.length) {
        body += '<div class="st-danger-box" data-setup-clashes="1"><h4>Someone else saved changes while you were editing (Release ' + esc(state.conflictCurrentRelease || "") + ')</h4>' +
          '<div class="dim" style="font-size:12.5px">Changes to other items were combined automatically, but these items were changed by both of you:</div>' +
          state.clashes.map(function (c) {
            return '<div class="st-diff-item rem"><span class="badge danger">Clash</span><div><strong>' + esc(c.label || c.key) + '</strong>' +
              ' <span class="muted">(' + esc(c.changedBy || "Another admin") + ' \u00b7 Release ' + esc(c.changedInRelease || "") + ')</span>' +
              '<div style="font-size:12px">' + esc(c.summary || "") + '</div></div></div>';
          }).join("") +
          '<div class="form-row">' +
            '<button type="button" class="btn small primary" data-setup-act="resolve-clash-theirs">Use their changes &amp; keep my others</button>' +
            '<button type="button" class="btn small" data-setup-act="resolve-clash-mine">Keep mine &amp; update to Release ' + esc(state.conflictCurrentRelease || "") + '</button>' +
          '</div></div>';
      }
      if (state.releaseError) {
        body += '<div class="err" style="margin:0">' + esc(state.releaseError) + "</div>";
      }
      body += '<div class="form-row"><button type="button" class="btn primary" data-setup-act="release-now"' + (releaseDisabled ? " disabled" : "") + ">" +
        (state.releasing ? "Releasing\u2026" : "Release to company") + "</button>" +
        '<button type="button" class="btn ghost" data-setup-act="close-review">Back to editing</button></div>';
    }

    return '<div class="st-panel" id="setup-review">' +
      '<div class="st-panel-head"><h3>What will change for whom</h3><span class="spacer"></span><button type="button" class="btn small ghost" data-setup-act="close-review">Close</button></div>' +
      '<div class="st-panel-body">' + body + "</div></div>";
  }

  var AI_POOLED = [
    { type: "claude", name: "Claude" },
    { type: "codex", name: "Codex" },
    { type: "antigravity", name: "Antigravity" }
  ];

  function summarizeProviders(providers) {
    if (!Array.isArray(providers)) return [];
    var byType = {};
    var others = [];
    providers.forEach(function (p) {
      if (!p) return;
      if (p.type === "claude" || p.type === "codex" || p.type === "antigravity") {
        if (!byType[p.type] || p.slug === p.type) byType[p.type] = p;
      } else {
        others.push(p);
      }
    });
    var rows = AI_POOLED.map(function (b) {
      var p = byType[b.type];
      if (!p) return { name: b.name, ready: false, paused: false, tone: "", status: "No account yet" };
      var accts = Array.isArray(p.accounts) ? p.accounts : [];
      var active = accts.length
        ? accts.filter(function (a) {
            if (a.disabled) return false;
            if (a.lastError && /401|expired|invalid_grant|revoked|refresh failed|refused|sign in|unauthorized/i.test(String(a.lastError))) return false;
            return true;
          }).length
        : (p.activeAccountCount != null ? Number(p.activeAccountCount) : 0);
      if (!p.enabled) return { name: b.name, ready: false, paused: true, tone: "warn", status: "Paused" };
      if (active <= 0) return { name: b.name, ready: false, paused: false, tone: "", status: "No account yet" };
      return { name: b.name, ready: true, paused: false, tone: "ok", status: active === 1 ? "1 account ready" : active + " accounts ready" };
    });
    others.forEach(function (p) {
      rows.push({
        name: p.name || p.slug || "Server",
        ready: !!p.enabled,
        paused: !p.enabled,
        tone: p.enabled ? "ok" : "warn",
        status: p.enabled ? "Ready" : "Paused"
      });
    });
    return rows;
  }

  function renderSharedAiCard(state, h) {
    if (!Array.isArray(state.providers)) return "";
    var rows = summarizeProviders(state.providers);
    var readyCount = rows.filter(function (r) { return r.ready; }).length;
    var body = '<div class="st-ai-list">' + rows.map(function (r) {
      return '<div class="st-ai-item"><strong>' + esc(r.name) + '</strong><span class="spacer"></span><span class="badge ' + r.tone + '">' + esc(r.status) + "</span></div>";
    }).join("") + '</div><div class="st-ai-foot"><span>Everyone who joins uses these shared AI accounts right away. New chats go to the account with the most room.</span><span class="spacer"></span>' +
      (state.canLock ? '<button type="button" class="btn small" data-tab="providers">Manage AI accounts</button>' : "") + "</div>";
    return h.card("Shared AI", readyCount + " ready", body);
  }

  function renderPreviewPanel(state) {
    if (!state.previewOpen) return "";
    var role = state.previewRole || "person";
    var matching = state.draft.filter(function (it) { return itemMatchesRole(it, role); });
    var apps = matching.filter(function (it) { return it.kind === "app"; });
    var sites = matching.filter(function (it) { return it.kind === "site"; });
    var conns = matching.filter(function (it) { return it.kind === "connection"; });
    var knowledge = matching.filter(function (it) { return it.kind === "skill" || it.kind === "fact" || it.kind === "habit" || it.kind === "dictation_word" || it.kind === "dictation_snippet" || it.kind === "dictation_config"; });
    var explicitSteps = matching.filter(function (it) { return it.kind === "first_step" || it.kind === "harness"; });
    var explicitLabels = {};
    explicitSteps.forEach(function (s) { explicitLabels[String(s.label || "").toLowerCase()] = true; });
    var autoSteps = conns.filter(function (c) {
      return c.data && (c.data.needsSignIn || (c.data.requiredSecrets && c.data.requiredSecrets.length)) && !explicitLabels[("sign in to " + c.label).toLowerCase()];
    }).map(function (c) {
      return { label: "Sign in to " + c.label, description: "Uses your own account." };
    });
    var allSteps = explicitSteps.concat(autoSteps);
    var canChange = matching.filter(function (it) { return !it.must && (!it.locked || !it.locked.length); });
    var fixedItems = matching.filter(function (it) { return it.must || (it.locked && it.locked.length > 0); });

    var roleTabs = [["person", "As a person"], ["editor", "As an editor"], ["admin", "As an admin"]].map(function (r) {
      return '<button type="button" class="st-pill ' + (role === r[0] ? "on" : "") + '" data-setup-act="preview-role" data-role="' + r[0] + '">' + r[1] + "</button>";
    }).join("");

    var readyAi = summarizeProviders(state.providers).filter(function (r) { return r.ready; });
    var aiBox = readyAi.length
      ? '<div class="st-preview-box"><h4>AI they can use <span class="badge ok">' + readyAi.length + '</span></h4>' +
          '<ul class="st-preview-list">' + readyAi.map(function (r) {
            return '<li><span>\u2713</span><div><strong>' + esc(r.name) + '</strong> <span class="muted">\u00b7 ready right away</span></div></li>';
          }).join("") + "</ul></div>"
      : "";

    var body = '<div class="form-row"><span class="muted" style="font-size:12.5px">Preview as:</span><div class="st-subtabs">' + roleTabs + '</div><span class="spacer"></span><span class="badge accent">' + matching.length + " " + (matching.length === 1 ? "item" : "items") + " received</span></div>";

    if (!matching.length && !readyAi.length) {
      body += '<div class="empty">A new ' + esc(role) + " would start with a blank Helm. Add items to the setup to give them a head start.</div>";
    } else {
      body += '<div class="st-preview-shell">' +
        '<div><strong>Welcome to Helm \u2014 ready in your first minute</strong><div class="muted" style="font-size:12.5px">Everything below appears automatically after they open their invite link.</div></div>' +
        '<div class="st-preview-grid">' +
          aiBox +
          '<div class="st-preview-box"><h4>First steps <span class="badge">' + allSteps.length + "</span></h4>" +
            (allSteps.length ? '<ul class="st-preview-list">' + allSteps.slice(0, 8).map(function (s) {
              return '<li><span>\u2610</span><div><strong>' + esc(s.label) + "</strong>" + (s.description ? "<div>" + esc(s.description) + "</div>" : "") + "</div></li>";
            }).join("") + "</ul>" : '<div class="muted" style="font-size:12.5px">No extra sign-ins or steps required.</div>') +
          "</div>" +
          '<div class="st-preview-box"><h4>Apps they get <span class="badge">' + apps.length + "</span></h4>" +
            (apps.length ? '<ul class="st-preview-list">' + apps.slice(0, 8).map(function (a) {
              return '<li><span>\u25a3</span><div><strong>' + esc(a.label) + '</strong> <span class="muted">' + (a.must ? "\u00b7 always stays" : "\u00b7 can customize") + "</span>" + (a.description ? "<div>" + esc(a.description) + "</div>" : "") + "</div></li>";
            }).join("") + "</ul>" : '<div class="muted" style="font-size:12.5px">No company apps added yet.</div>') +
          "</div>" +
          '<div class="st-preview-box"><h4>Sidebar sites &amp; connections <span class="badge">' + (sites.length + conns.length) + "</span></h4>" +
            (sites.length + conns.length ? '<ul class="st-preview-list">' + sites.concat(conns).slice(0, 8).map(function (sc) {
              return '<li><span>' + (sc.kind === "connection" ? "\u21c4" : "\u2197") + '</span><div><strong>' + esc(sc.label) + '</strong> <span class="muted">' + (sc.kind === "connection" ? "\u00b7 signs in as themselves" : "\u00b7 sidebar site") + "</span></div></li>";
            }).join("") + "</ul>" : '<div class="muted" style="font-size:12.5px">No sites or connections yet.</div>') +
          "</div>" +
          '<div class="st-preview-box"><h4>What Helm already knows <span class="badge">' + knowledge.length + "</span></h4>" +
            (knowledge.length ? '<ul class="st-preview-list">' + knowledge.slice(0, 6).map(function (k) {
              return '<li><span>\u2022</span><div><strong>' + esc(k.label) + '</strong> <span class="muted">(' + esc(KIND_LABEL[k.kind] || k.kind) + ")</span></div></li>";
            }).join("") + (knowledge.length > 6 ? '<li class="muted">+ ' + (knowledge.length - 6) + " more</li>" : "") + "</ul>" : '<div class="muted" style="font-size:12.5px">No shared facts, skills, or voice words yet.</div>') +
          "</div>" +
        "</div>" +
        '<div class="st-preview-grid">' +
          '<div class="st-preview-box"><h4>What they can freely change or remove <span class="badge ok">' + canChange.length + "</span></h4>" +
            '<div class="muted" style="font-size:12.5px">' + (canChange.length ? canChange.slice(0, 6).map(function (x) { return esc(x.label); }).join(", ") + (canChange.length > 6 ? " and " + (canChange.length - 6) + " more." : ".") : (matching.length ? "Everything has a rule or lock on it." : "No setup items added yet.")) + "</div></div>" +
          '<div class="st-preview-box"><h4>What stays fixed or partly locked <span class="badge warn">' + fixedItems.length + "</span></h4>" +
            '<div class="muted" style="font-size:12.5px">' + (fixedItems.length ? fixedItems.slice(0, 6).map(function (x) { return esc(x.label) + " (" + esc(describeRules(x).remove === "stays" ? "stays" : describeRules(x).edit) + ")"; }).join("; ") + (fixedItems.length > 6 ? "; +" + (fixedItems.length - 6) + " more." : ".") : "Nothing is locked \u2014 teammates can change or remove anything.") + "</div></div>" +
        "</div>" +
      "</div>";
    }

    return '<div class="st-panel" id="setup-preview">' +
      '<div class="st-panel-head"><h3>What a new person sees in the first minute</h3><span class="spacer"></span><button type="button" class="btn small ghost" data-setup-act="close-preview">Close</button></div>' +
      '<div class="st-panel-body">' + body + "</div></div>";
  }

  function renderReleasesCard(state, h) {
    var rels = state.releases || [];
    if (state.releasesLoading) {
      return h.card("Past releases", null, '<div class="empty">Loading release history\u2026</div>');
    }
    if (!rels.length) {
      return h.card("Past releases", 0, '<div class="empty">No releases yet. Once you release your setup, every version appears here so you can always go back.</div>');
    }
    var rows = rels.map(function (r, idx) {
      var isCurrent = r.number === state.release;
      var confirmOpen = state.rollbackConfirm === r.number;
      return '<div class="st-rel-row">' +
        '<div class="st-rel-main">' +
          '<div class="st-row-name"><strong>Release ' + esc(r.number) + "</strong>" +
            (isCurrent ? '<span class="badge ok">Current</span>' : "") +
            '<span class="muted" style="font-size:12px">' + esc(r.itemCount) + " " + (r.itemCount === 1 ? "item" : "items") + "</span>" +
          "</div>" +
          '<div class="st-row-desc">' + esc(r.words || "Updated company setup") + "</div>" +
          '<div class="muted" style="font-size:12px;margin-top:3px">By ' + esc(r.author || "Admin") + DOT + '<span title="' + esc(r.at ? new Date(r.at).toLocaleString() : "") + '">' + (r.at ? h.ago(r.at) : "") + "</span></div>" +
          (confirmOpen ? '<div class="st-rel-confirm"><div><strong>Go back to Release ' + esc(r.number) + '?</strong> This creates a new release that restores the setup from Release ' + esc(r.number) + ' ("' + esc(r.words || "Updated company setup") + '"). Teammates\u2019 own changes stay safe.</div>' +
            '<div class="form-row"><button type="button" class="btn small primary" data-setup-act="rollback-confirm" data-release="' + esc(r.number) + '"' + (state.releasing ? " disabled" : "") + '>' + (state.releasing ? "Going back\u2026" : "Yes, go back to Release " + esc(r.number)) + "</button>" +
            '<button type="button" class="btn small ghost" data-setup-act="rollback-cancel">Cancel</button></div></div>' : "") +
        "</div>" +
        (state.canEdit && !isCurrent && !confirmOpen
          ? '<button type="button" class="btn small" data-setup-act="rollback-ask" data-release="' + esc(r.number) + '">Go back to this</button>'
          : "") +
      "</div>";
    }).join("");
    return h.card("Past releases", rels.length, rows);
  }

  function render(state, h) {
    if (state.loading) {
      return '<div class="st-skeleton">' +
        '<div class="st-skel-row"></div><div class="st-skel-row"></div><div class="st-skel-row"></div></div>';
    }
    var html = "";
    if (state.offline) {
      html += '<div class="st-offline" role="status"><strong>You\u2019re offline.</strong> Showing the last loaded setup. Reconnect to save or release changes.' +
        '<span class="spacer"></span><button type="button" class="btn small" data-setup-act="retry">Try again</button></div>';
    }
    if (state.error) {
      html += '<div class="st-err-card" role="alert"><div><strong>Could not load Company setup.</strong> ' + esc(state.error) + '</div><span class="spacer"></span>' +
        '<button type="button" class="btn small" data-setup-act="retry">Try again</button></div>';
      if (!state.draft.length && state.release === 0) return html;
    }

    var diff = computeDiff(state.saved, state.draft, state.peopleCounts);
    var savedMap = {};
    var draftMap = {};
    state.saved.forEach(function (it) { savedMap[itemKey(it)] = it; });
    state.draft.forEach(function (it) { draftMap[itemKey(it)] = it; });

    var mustCount = state.draft.filter(function (it) { return it.must; }).length;
    var editableCount = state.draft.filter(function (it) { return !it.locked || !it.locked.length; }).length;
    var totalPeople = Number((state.peopleCounts && state.peopleCounts.everybody) || 0);

    // Header
    html += '<div class="st-head">' +
      '<div class="st-head-main">' +
        '<div class="st-head-title">Company setup ' +
          (state.release > 0 ? '<span class="badge accent">Release ' + esc(state.release) + "</span>" : '<span class="badge">Not released yet</span>') +
          (diff.totalChanges > 0 ? '<span class="badge warn">' + diff.totalChanges + " unsaved " + (diff.totalChanges === 1 ? "change" : "changes") + "</span>" : "") +
        "</div>" +
        '<p class="st-head-sub">' + (state.release > 0
          ? "Everybody who joins gets this in their first minute. Last released " + (state.at ? h.ago(state.at) : "recently") + (state.author ? " by " + esc(state.author) : "") + "."
          : "Choose what every teammate starts with, who gets each item, and what they can change.") + "</p>" +
      "</div>" +
      '<div class="st-head-actions">' +
        '<button type="button" class="btn" data-setup-act="toggle-preview">' + (state.previewOpen ? "Hide first-minute preview" : "What a new person sees") + "</button>" +
        (state.canEdit ? '<button type="button" class="btn" data-setup-act="open-picker">+ Add to setup</button>' : "") +
        (state.canEdit && diff.totalChanges > 0 ? '<button type="button" class="btn ghost" data-setup-act="discard-draft">Discard</button>' : "") +
        (state.canEdit ? '<button type="button" class="btn primary" data-setup-act="open-review"' + (diff.totalChanges === 0 ? " disabled" : "") + '>Review &amp; release' + (diff.totalChanges > 0 ? " (" + diff.totalChanges + ")" : "") + "</button>" : "") +
      "</div>" +
    "</div>";

    if (state.notice) {
      html += '<div class="st-note" style="margin-bottom:14px;border-color:rgba(111,211,165,0.4);color:var(--ok)">' + esc(state.notice) + "</div>";
    }

    // Guided 3-step onboarding when empty or before first release
    if (state.release === 0 || state.draft.length === 0) {
      html += renderOnboardingSteps(state, diff);
    }

    // Active panels (Add picker, Review before release, First-minute preview)
    html += renderPickerPanel(state);
    html += renderReviewPanel(state, diff);
    html += renderPreviewPanel(state);

    // Search + filters when items exist (no loud number boxes)
    if (state.draft.length > 0 || diff.removed.length > 0) {
      var q = String(state.search || "").trim().toLowerCase();
      var gFilter = state.groupFilter || "all";
      var wFilter = state.whoFilter || "all";

      html += '<div class="st-bar">' +
        '<input class="field" data-setup-search="1" value="' + esc(state.search || "") + '" placeholder="Search company setup\u2026">' +
        '<select class="field" style="flex:0 1 180px" data-setup-who-filter="1">' +
          '<option value="all"' + (wFilter === "all" ? " selected" : "") + '>Everyone &amp; roles</option>' +
          '<option value="everybody"' + (wFilter === "everybody" ? " selected" : "") + '>Everybody only</option>' +
          '<option value="role"' + (wFilter === "role" ? " selected" : "") + '>Specific roles only</option>' +
        "</select></div>";

      var allVisibleItems = state.draft.concat(diff.removed.map(function (r) { return r.item; }));
      html += '<div class="st-pills">' +
        '<button type="button" class="st-pill ' + (gFilter === "all" ? "on" : "") + '" data-setup-act="filter-group" data-group="all">All <span class="ct">' + allVisibleItems.length + "</span></button>" +
        GROUPS.map(function (g) {
          var ct = allVisibleItems.filter(function (it) { return g.kinds.indexOf(it.kind) >= 0; }).length;
          if (!ct && gFilter !== g.id) return "";
          return '<button type="button" class="st-pill ' + (gFilter === g.id ? "on" : "") + '" data-setup-act="filter-group" data-group="' + g.id + '">' + esc(g.label) + ' <span class="ct">' + ct + "</span></button>";
        }).join("") +
      "</div>";

      var renderedGroups = [];
      GROUPS.forEach(function (g) {
        if (gFilter !== "all" && gFilter !== g.id) return;
        var entries = [];
        state.draft.forEach(function (it) {
          if (g.kinds.indexOf(it.kind) < 0) return;
          if (wFilter === "everybody" && it.who === "role") return;
          if (wFilter === "role" && it.who !== "role") return;
          if (q && (it.label + " " + (it.description || "") + " " + whoLabel(it)).toLowerCase().indexOf(q) < 0) return;
          var prev = savedMap[itemKey(it)];
          var st = !prev ? "added" : (diffItemDetails(prev, it).length ? "updated" : "");
          entries.push({ item: it, status: st });
        });
        diff.removed.forEach(function (rem) {
          var it = rem.item;
          if (g.kinds.indexOf(it.kind) < 0) return;
          if (wFilter === "everybody" && it.who === "role") return;
          if (wFilter === "role" && it.who !== "role") return;
          if (q && (it.label + " " + (it.description || "") + " " + whoLabel(it)).toLowerCase().indexOf(q) < 0) return;
          entries.push({ item: it, status: "removed" });
        });
        if (!entries.length) return;
        var expanded = !!state.expandedGroups[g.id];
        var shown = expanded ? entries : entries.slice(0, PAGE_LIMIT);
        var inner = '<div class="st-list">' + shown.map(function (e) { return renderItemRow(e.item, e.status, state); }).join("") + "</div>" +
          (entries.length > PAGE_LIMIT ? '<div class="st-more"><button type="button" class="btn small ghost" data-setup-act="toggle-group-more" data-group="' + g.id + '">' +
            (expanded ? "Show fewer" : "Show all " + entries.length + " " + esc(g.label.toLowerCase())) + "</button></div>" : "");
        renderedGroups.push('<div class="card"><h3>' + esc(g.label) + ' <span class="count">' + entries.length + '</span><span class="st-group-desc">' + esc(g.desc) + "</span></h3>" + inner + "</div>");
      });

      html += renderedGroups.length
        ? '<div class="st-groups">' + renderedGroups.join("") + "</div>"
        : '<div class="card"><div class="empty">Nothing matches your search or filter. <button type="button" class="btn small ghost" data-setup-act="clear-filters">Clear filters</button></div></div>';
    }

    var sharedAiHtml = renderSharedAiCard(state, h);
    if (sharedAiHtml) html += '<div style="height:16px"></div>' + sharedAiHtml;
    html += '<div style="height:16px"></div>' + renderReleasesCard(state, h);
    return html;
  }

  return {
    GROUPS: GROUPS,
    KIND_LABEL: KIND_LABEL,
    STARTER_ITEMS: STARTER_ITEMS,
    itemKey: itemKey,
    normalizeItem: normalizeItem,
    toWireItem: toWireItem,
    fromLegacyTemplate: fromLegacyTemplate,
    whoLabel: whoLabel,
    describeRules: describeRules,
    computeDiff: computeDiff,
    itemMatchesRole: itemMatchesRole,
    render: render
  };
})();
`;

export interface SetupDashboardApi {
  GROUPS: Array<{ id: string; label: string; desc: string; kinds: string[] }>;
  KIND_LABEL: Record<string, string>;
  STARTER_ITEMS: Array<Record<string, unknown>>;
  itemKey: (it: { kind: string; id: string }) => string;
  normalizeItem: (raw: unknown) => Record<string, unknown>;
  toWireItem: (raw: unknown) => Record<string, unknown>;
  fromLegacyTemplate: (tpl: unknown) => Array<Record<string, unknown>>;
  whoLabel: (item: Record<string, unknown>) => string;
  describeRules: (item: Record<string, unknown>) => { who: string; whoQuiet: string; remove: string; edit: string; editTone: string; lineText: string; lineHtml: string };
  computeDiff: (
    saved: Array<Record<string, unknown>>,
    draft: Array<Record<string, unknown>>,
    counts?: { everybody?: number; byRole?: Record<string, number> },
  ) => {
    added: Array<{ item: Record<string, unknown>; count: number }>;
    updated: Array<{ item: Record<string, unknown>; before: Record<string, unknown>; notes: string[]; count: number }>;
    removed: Array<{ item: Record<string, unknown>; count: number }>;
    unchanged: number;
    totalChanges: number;
    affectedPeople: number;
    autoSummary: string;
  };
  itemMatchesRole: (item: Record<string, unknown>, role: string) => boolean;
  render: (state: Record<string, unknown>, helpers: Record<string, unknown>) => string;
}

/** Evaluate `SETUP_DASHBOARD_SCRIPT` inside a clean VM context for unit tests. */
export function loadSetupDashboard(): SetupDashboardApi {
  const ctx = vm.createContext({});
  vm.runInContext(`${SETUP_DASHBOARD_SCRIPT}; this.__api = HelmSetup;`, ctx);
  return (ctx as { __api: SetupDashboardApi }).__api;
}
