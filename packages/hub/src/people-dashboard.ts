/**
 * People, Roles & Offboarding helpers for the Hub dashboard (`/dashboard#users`).
 *
 * Self-contained plain browser JS + CSS (zero build step, zero external assets).
 * Shows each person's role (`person`, `editor`, `admin`), which company apps they
 * use or own, when they were last seen, and the "Left the company" flow explaining
 * everything that happens and letting an admin take over their shared apps.
 *
 * Written with `String.raw`: keep ASCII-only (`\uXXXX` escapes), no backticks, no dollar-brace.
 */

import vm from "node:vm";

export const PEOPLE_DASHBOARD_STYLE = `
.pp-roles-legend { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 10px; margin-bottom: 14px; }
.pp-role-card { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 11px 14px; display: grid; gap: 3px; }
.pp-role-card strong { font-size: 13px; }
.pp-role-card span { font-size: 12px; color: var(--text-2); }
.pp-apps-list { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
.pp-app-pill { display: inline-block; vertical-align: middle; font-size: 11.5px; padding: 2px 8px; border-radius: 999px; background: var(--bg-raised); border: 1px solid var(--line-strong); color: var(--text-2); max-width: 168px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pp-app-pill.owned { border-color: rgba(143,179,255,0.45); color: var(--accent); background: var(--accent-soft); }
.pp-role-box { display: flex; align-items: center; gap: 6px; min-width: 110px; }
.pp-role-box select.field { padding: 5px 26px 5px 9px; font-size: 12.5px; }
.pp-invite-limits { margin-top: 8px; }
.pp-invite-limits summary { font-size: 12.5px; color: var(--text-2); cursor: pointer; user-select: none; }
.pp-invite-limits[open] summary { margin-bottom: 8px; color: var(--text); }
.pp-invite-msg { width: 100%; font-family: var(--sans); font-size: 12.5px; line-height: 1.45; background: var(--bg); border: 1px solid var(--line-strong); border-radius: 8px; padding: 8px 10px; color: var(--text); resize: none; }
.pp-offboard-row td { background: var(--bg-raised); padding: 0 14px 14px; }
.pp-offboard { margin-top: 4px; background: var(--danger-soft); border: 1px solid rgba(255,138,138,0.55); border-radius: 10px; padding: 14px 16px; display: grid; gap: 10px; font-size: 13px; }
.pp-offboard h4 { margin: 0; font-size: 13.5px; color: var(--danger); }
.pp-offboard ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; color: var(--text-2); }
.pp-offboard ul strong { color: var(--text); }
.pp-owned-takeover { background: var(--panel); border: 1px solid var(--line-strong); border-radius: 9px; padding: 9px 11px; display: grid; gap: 6px; }
.pp-person-meta { display: grid; gap: 2px; margin-top: 4px; font-size: 12px; color: var(--text-3); }
.pp-limits-details { margin-top: 4px; }
.pp-limits-details summary { font-size: 12px; color: var(--accent); cursor: pointer; }
.pp-prov-set { border: 1px solid var(--line); border-radius: 9px; padding: 8px 10px; margin: 6px 0 0; display: grid; gap: 6px; background: var(--bg-raised); }
.pp-prov-set legend { font-size: 11px; color: var(--text-3); text-transform: uppercase; letter-spacing: 0.04em; padding: 0 4px; }
.pp-prov-checks { display: flex; gap: 8px 14px; flex-wrap: wrap; align-items: center; }
.pp-prov-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text); cursor: pointer; user-select: none; min-height: 28px; }
.pp-prov-check input { margin: 0; accent-color: var(--accent); width: 15px; height: 15px; cursor: pointer; }
.pp-prov-joined-note { font-size: 12px; color: var(--warn, #e3b341); }
@media (max-width: 640px) {
  .pp-offboard { padding: 10px; }
  .pp-prov-check { min-height: 44px; font-size: 13.5px; }
  .pp-prov-check input { width: 18px; height: 18px; }
}
`;

export const PEOPLE_DASHBOARD_SCRIPT = String.raw`
var HelmPeople = (function () {
  "use strict";

  var ROLES = [
    { id: "person", label: "Person", desc: "Uses company apps and can share apps for admin approval." },
    { id: "editor", label: "Editor", desc: "Keeps the company setup and company apps up to date." },
    { id: "admin", label: "Admin", desc: "Approves apps, gives roles, locks setup items, recalls apps, and manages people." }
  ];

  function normalizeRole(role) {
    if (role === "admin") return "admin";
    if (role === "editor") return "editor";
    return "person";
  }

  function roleLabel(role) {
    var r = normalizeRole(role);
    if (r === "admin") return "Admin";
    if (r === "editor") return "Editor";
    return "Person";
  }

  function roleBadgeTone(role) {
    var r = normalizeRole(role);
    return r === "admin" ? "accent" : r === "editor" ? "ok" : "";
  }

  function roleOptions(selected) {
    var cur = normalizeRole(selected);
    return ROLES.map(function (r) {
      return '<option value="' + r.id + '"' + (cur === r.id ? " selected" : "") + ">" + r.label + "</option>";
    }).join("");
  }

  function roleOptionsDetailed(selected) {
    var cur = normalizeRole(selected);
    return ROLES.map(function (r) {
      var shortDesc = r.id === "admin"
        ? "approves apps & manages people"
        : r.id === "editor"
          ? "updates company setup & apps"
          : "uses apps, shares via approval";
      return '<option value="' + r.id + '"' + (cur === r.id ? " selected" : "") + ">" + r.label + " \u2014 " + shortDesc + "</option>";
    }).join("");
  }

  function rolesLegend(h) {
    return '<div class="pp-roles-legend">' + ROLES.map(function (r) {
      return '<div class="pp-role-card"><strong>' + h.esc(r.label) + "</strong><span>" + h.esc(r.desc) + "</span></div>";
    }).join("") + "</div>";
  }

  function kpis(people, h) {
    var list = people || [];
    var activePeople = list.filter(function (p) { return !p.disabled; });
    var joined = activePeople.filter(function (p) { return p.joinedAt; }).length;
    var active = list.filter(function (p) { return p.lastAgentUseAt; }).length;
    var left = list.filter(function (p) { return p.disabled; }).length;
    var spend = list.reduce(function (sum, p) { return sum + Number(p.spend30dUsd || 0); }, 0);
    return '<div class="grid kpis">' +
      h.kpi("Joined", h.num(joined), "of " + h.num(activePeople.length) + (activePeople.length === 1 ? " active person" : " active people")) +
      h.kpi("Used AI", h.num(active), "in 30 days") +
      h.kpi("Spend", h.usd(spend), "in 30 days, estimated") +
      h.kpi("Left the company", h.num(left), left ? "access stopped" : "nobody offboarded") +
    "</div>";
  }

  function activity(p, h) {
    var time = function (label, iso, none) {
      return "<div>" + label + " " + (iso ? '<span title="' + h.esc(new Date(iso).toLocaleString()) + '">' + h.ago(iso) + "</span>" : none) + "</div>";
    };
    return '<div class="pp-person-meta">' +
      (p.joinedAt
        ? time("Joined", p.joinedAt) + time("Last seen", p.lastSeenAt, "not yet") + time("Used AI", p.lastAgentUseAt, "not in 30 days")
        : "<div>Has not joined yet</div>") +
      (p.cloudPod ? "<div>Cloud computer: " + h.esc(p.cloudPod) + "</div>" : "") +
    "</div>";
  }

  function appsCell(user, person, companyApps, h) {
    var installed = Array.isArray(person && person.apps) ? person.apps : (Array.isArray(user.apps) ? user.apps : []);
    var owned = Array.isArray(person && person.ownedApps)
      ? person.ownedApps
      : (companyApps || []).filter(function (a) { return a.ownerId === user.id || (a.ownerName && a.ownerName === user.name && !a.ownerId); });

    var parts = [];
    if (installed.length) {
      parts.push('<div class="pp-apps-list">' +
        installed.slice(0, 4).map(function (a) {
          var label = typeof a === "string" ? a : (a.name || a.hubAppId || "App");
          return '<span class="pp-app-pill" title="' + h.esc(label) + '">' + h.esc(label) + "</span>";
        }).join("") +
        (installed.length > 4 ? '<span class="muted" style="font-size:11.5px">+' + (installed.length - 4) + " more</span>" : "") +
      "</div>");
    } else {
      parts.push('<div class="muted" style="font-size:12px">' + (user.disabled ? "Access stopped" : "No company apps yet") + "</div>");
    }
    if (owned.length) {
      parts.push('<div class="pp-apps-list" style="margin-top:5px">' +
        owned.slice(0, 3).map(function (a) {
          var name = a.name || a.hubAppId || "Shared app";
          var takeoverBtn = user.disabled
            ? ' <button type="button" class="btn small" data-act="people-takeover-app" data-app="' + h.esc(a.hubAppId) + '">Take over</button>'
            : "";
          return '<span class="pp-app-pill owned" title="Shared company app owned by ' + h.esc(user.name) + '">Owns: ' + h.esc(name) + "</span>" + takeoverBtn;
        }).join("") +
        (owned.length > 3 ? '<span class="muted" style="font-size:11.5px">+' + (owned.length - 3) + " more owned</span>" : "") +
      "</div>");
    }
    return parts.join("");
  }

  function offboardPanel(user, ownedApps, editorsAndAdmins, h) {
    var owned = ownedApps || [];
    var candidates = (editorsAndAdmins || []).filter(function (c) { return c.id !== user.id && !c.disabled; });
    var transferHtml = "";
    if (owned.length) {
      var opts = '<option value="">Decide later (admins can take over anytime)</option>' +
        candidates.map(function (c) {
          return '<option value="' + h.esc(c.id) + '">' + h.esc(c.name) + " (" + h.esc(roleLabel(c.role)) + ")</option>";
        }).join("");
      transferHtml = '<div class="pp-owned-takeover">' +
        '<div><strong>Shared company apps ' + h.esc(user.name) + ' owns (' + owned.length + '):</strong> ' +
        owned.map(function (a) { return h.esc(a.name || a.hubAppId); }).join(", ") + "</div>" +
        '<label class="st-field-lbl"><span>Hand over shared apps to</span><select class="field" data-offboard-owner="' + h.esc(user.id) + '">' + opts + "</select></label>" +
        '<div class="muted" style="font-size:11.5px">Only shared company apps are kept for handover. Their private personal apps are never touched.</div>' +
      "</div>";
    } else {
      transferHtml = '<div class="muted" style="font-size:12px">' + h.esc(user.name) + ' does not own any shared company apps. Their private personal apps are never touched.</div>';
    }

    return '<div class="pp-offboard" data-offboard-panel="' + h.esc(user.id) + '">' +
      '<h4>' + h.esc(user.name) + ' left the company \u2014 what happens next</h4>' +
      '<ul>' +
        '<li><strong>Stopped at once:</strong> Every device is signed out immediately and their cloud computer stops.</li>' +
        '<li><strong>Company data cleared:</strong> Their Helm purges cached company data, drops company sign-ins, and stops company triggers.</li>' +
        '<li><strong>Shared apps stay safe:</strong> Company apps they shared stay live and can be taken over by an admin or editor.</li>' +
        '<li><strong>Account removal:</strong> Remaining account data is deleted after 30 days (or you can delete it now afterwards).</li>' +
      '</ul>' +
      transferHtml +
      '<div class="form-row">' +
        '<button type="button" class="btn small danger" data-act="user-disable" data-user="' + h.esc(user.id) + '" data-email="' + h.esc(user.email) + '" data-offboard-confirm="1">Confirm \u2014 stop access now</button>' +
        '<button type="button" class="btn small ghost" data-act="user-offboard-cancel" data-user="' + h.esc(user.id) + '">Cancel</button>' +
      '</div>' +
    '</div>';
  }

  function filterUsers(users, peopleById, companyApps, filter) {
    var q = String((filter && filter.search) || "").trim().toLowerCase();
    var role = (filter && filter.role) || "all";
    var status = (filter && filter.status) || "all";
    return (users || []).filter(function (u) {
      if (status === "active" && u.disabled) return false;
      if (status === "left" && !u.disabled) return false;
      if (role !== "all" && normalizeRole(u.role) !== role) return false;
      if (!q) return true;
      var p = peopleById[u.id] || {};
      var appNames = (p.apps || []).map(function (a) { return typeof a === "string" ? a : (a.name || ""); }).join(" ");
      var ownedNames = (companyApps || []).filter(function (a) { return a.ownerId === u.id; }).map(function (a) { return a.name || ""; }).join(" ");
      return (u.name + " " + u.email + " " + roleLabel(u.role) + " " + appNames + " " + ownedNames).toLowerCase().indexOf(q) >= 0;
    });
  }

  var POOLED_PROVIDERS = [
    { slug: "claude", name: "Claude" },
    { slug: "codex", name: "Codex" },
    { slug: "antigravity", name: "Antigravity" }
  ];

  function canonicalProviderName(slug, providers) {
    var s = String(slug || "").trim();
    var lower = s.toLowerCase().replace(/^(?:llm[:/]|p[:/])/, "");
    for (var i = 0; i < POOLED_PROVIDERS.length; i++) {
      if (POOLED_PROVIDERS[i].slug === lower) return POOLED_PROVIDERS[i].name;
    }
    var list = Array.isArray(providers) ? providers : [];
    for (var j = 0; j < list.length; j++) {
      if (list[j] && (list[j].slug === s || list[j].slug === lower)) return list[j].name || list[j].slug;
    }
    return s;
  }

  function joinedTargetFor(raw, joinedAddresses) {
    if (!joinedAddresses || typeof joinedAddresses !== "object") return "";
    var val = String(raw || "").trim();
    if (!val) return "";
    var norm = val.toLowerCase().replace(/^(?:llm[:/]|p[:/])/, "");
    return joinedAddresses[val] || joinedAddresses[norm] || "";
  }

  function joinedBlockedProviders(allowed, joinedAddresses) {
    if (!Array.isArray(allowed) || allowed.length === 0 || !joinedAddresses) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < allowed.length; i++) {
      var target = joinedTargetFor(allowed[i], joinedAddresses);
      if (!target || seen[target]) continue;
      if (isProviderSelected(target, allowed)) continue;
      seen[target] = true;
      out.push({ slug: target, name: canonicalProviderName(target, []) });
    }
    return out;
  }

  function providerChoices(providers, extraAllowed, joinedAddresses) {
    var out = POOLED_PROVIDERS.map(function (p) { return { slug: p.slug, name: p.name }; });
    var seen = { claude: true, codex: true, antigravity: true };
    (Array.isArray(providers) ? providers : []).forEach(function (p) {
      if (!p || !p.slug || seen[p.slug]) return;
      if (p.type === "claude" || p.type === "codex" || p.type === "antigravity") return;
      seen[p.slug] = true;
      out.push({ slug: p.slug, name: p.name || p.slug });
    });
    (Array.isArray(extraAllowed) ? extraAllowed : []).forEach(function (raw) {
      var val = String(raw || "").trim();
      var norm = val.toLowerCase().replace(/^(?:llm[:/]|p[:/])/, "");
      if (!val || val === "*" || seen[val] || seen[norm]) return;
      if (joinedTargetFor(val, joinedAddresses)) return;
      seen[val] = true;
      out.push({ slug: val, name: canonicalProviderName(val, providers) });
    });
    return out;
  }

  function isProviderSelected(choiceSlug, allowed) {
    if (!Array.isArray(allowed) || allowed.length === 0) return true;
    for (var i = 0; i < allowed.length; i++) {
      var v = String(allowed[i] || "").trim();
      if (!v) continue;
      if (v === "*" || v === choiceSlug) return true;
      var norm = v.toLowerCase().replace(/^(?:llm[:/]|p[:/])/, "");
      if (norm === choiceSlug) return true;
    }
    return false;
  }

  function providerNames(allowed, providers, joinedAddresses) {
    if (!Array.isArray(allowed) || !allowed.length) return "";
    var names = [];
    var seen = {};
    allowed.forEach(function (raw) {
      if (joinedTargetFor(raw, joinedAddresses)) return;
      var n = canonicalProviderName(raw, providers);
      if (n && !seen[n]) {
        seen[n] = true;
        names.push(n);
      }
    });
    return names.join(", ");
  }

  function providerCheckboxes(providers, selected, attrName, attrVal, h, joinedAddresses) {
    var choices = providerChoices(providers, selected, joinedAddresses);
    var blocked = joinedBlockedProviders(selected, joinedAddresses);
    var attr = attrName ? (" " + attrName + '="' + h.esc(attrVal) + '"') : "";
    var notesHtml = blocked.map(function (b) {
      return '<div class="pp-prov-joined-note">' + h.esc(b.name + ": not allowed since the accounts were joined") + "</div>";
    }).join("");
    return '<fieldset class="pp-prov-set">' +
      '<legend>AI providers</legend>' +
      notesHtml +
      '<div class="pp-prov-checks">' +
        choices.map(function (c) {
          var checked = isProviderSelected(c.slug, selected);
          return '<label class="pp-prov-check"><input type="checkbox"' + attr + ' value="' + h.esc(c.slug) + '"' + (checked ? " checked" : "") + '><span>' + h.esc(c.name) + "</span></label>";
        }).join("") +
      "</div>" +
    "</fieldset>";
  }

  function readProviderCheckboxes(boxes) {
    var list = Array.prototype.slice.call(boxes || []);
    if (!list.length) return { ok: true, value: [] };
    var checked = list.filter(function (b) { return !!b.checked; }).map(function (b) { return String(b.value || "").trim(); }).filter(Boolean);
    if (checked.length === 0) return { ok: false, error: "Pick at least one AI provider." };
    if (checked.length === list.length) return { ok: true, value: [] };
    return { ok: true, value: checked };
  }

  return {
    ROLES: ROLES,
    POOLED_PROVIDERS: POOLED_PROVIDERS,
    normalizeRole: normalizeRole,
    roleLabel: roleLabel,
    roleBadgeTone: roleBadgeTone,
    roleOptions: roleOptions,
    roleOptionsDetailed: roleOptionsDetailed,
    rolesLegend: rolesLegend,
    kpis: kpis,
    activity: activity,
    appsCell: appsCell,
    offboardPanel: offboardPanel,
    filterUsers: filterUsers,
    joinedBlockedProviders: joinedBlockedProviders,
    providerChoices: providerChoices,
    providerNames: providerNames,
    providerCheckboxes: providerCheckboxes,
    readProviderCheckboxes: readProviderCheckboxes
  };
})();
`;

export interface PeopleDashboardApi {
  ROLES: Array<{ id: string; label: string; desc: string }>;
  normalizeRole: (role: string) => "person" | "editor" | "admin";
  roleLabel: (role: string) => string;
  roleBadgeTone: (role: string) => string;
  roleOptions: (selected?: string) => string;
  roleOptionsDetailed: (selected?: string) => string;
  rolesLegend: (helpers: Record<string, unknown>) => string;
  kpis: (people: Array<Record<string, unknown>>, helpers: Record<string, unknown>) => string;
  activity: (person: Record<string, unknown>, helpers: Record<string, unknown>) => string;
  appsCell: (
    user: Record<string, unknown>,
    person: Record<string, unknown> | undefined,
    companyApps: Array<Record<string, unknown>>,
    helpers: Record<string, unknown>,
  ) => string;
  offboardPanel: (
    user: Record<string, unknown>,
    ownedApps: Array<Record<string, unknown>>,
    editorsAndAdmins: Array<Record<string, unknown>>,
    helpers: Record<string, unknown>,
  ) => string;
  filterUsers: (
    users: Array<Record<string, unknown>>,
    peopleById: Record<string, Record<string, unknown>>,
    companyApps: Array<Record<string, unknown>>,
    filter: { search?: string; role?: string; status?: string },
  ) => Array<Record<string, unknown>>;
  POOLED_PROVIDERS: Array<{ slug: string; name: string }>;
  joinedBlockedProviders: (
    allowed: string[] | undefined,
    joinedAddresses?: Record<string, string>,
  ) => Array<{ slug: string; name: string }>;
  providerChoices: (
    providers?: Array<Record<string, unknown>>,
    extraAllowed?: string[],
    joinedAddresses?: Record<string, string>,
  ) => Array<{ slug: string; name: string }>;
  providerNames: (
    allowed: string[] | undefined,
    providers?: Array<Record<string, unknown>>,
    joinedAddresses?: Record<string, string>,
  ) => string;
  providerCheckboxes: (
    providers: Array<Record<string, unknown>> | undefined,
    selected: string[] | undefined,
    attrName: string,
    attrVal: string,
    helpers: Record<string, unknown>,
    joinedAddresses?: Record<string, string>,
  ) => string;
  readProviderCheckboxes: (boxes: Array<{ value: string; checked: boolean }>) => { ok: boolean; value?: string[]; error?: string };
}

/** Evaluate `PEOPLE_DASHBOARD_SCRIPT` inside a clean VM context for unit tests. */
export function loadPeopleDashboard(): PeopleDashboardApi {
  const ctx = vm.createContext({});
  vm.runInContext(`${PEOPLE_DASHBOARD_SCRIPT}; this.__api = HelmPeople;`, ctx);
  return (ctx as { __api: PeopleDashboardApi }).__api;
}
