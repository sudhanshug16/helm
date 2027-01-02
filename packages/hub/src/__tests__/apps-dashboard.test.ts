import { describe, expect, test } from "bun:test";
import vm from "node:vm";
import { APPS_DASHBOARD_SCRIPT, loadAppsDashboard } from "../apps-dashboard";
import { renderDashboardHtml } from "../dashboard";
import { loadPeopleDashboard, PEOPLE_DASHBOARD_SCRIPT } from "../people-dashboard";
import { loadSetupDashboard, SETUP_DASHBOARD_SCRIPT } from "../setup-dashboard";
import { SetupItemSchema } from "../setup-git";
import type { HubApprovalItem, HubCatalogueApp, HubUserRole } from "@helm/protocol";

const BANNED_JARGON = /\b(studio|publish(?:ed|ing)?|draft|source|query|schema|mcp|repository|merge|conflict|fork|template)\b/i;

const helpers = {
  esc: (s: unknown) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;"),
  num: (n: unknown) => Number(n ?? 0).toLocaleString(),
  usd: (n: unknown) => `$${Number(n ?? 0).toFixed(2)}`,
  ago: () => "2h ago",
  card: (title: string, count: unknown, inner: string) =>
    `<div class="card"><h3>${title}${count != null ? ` <span>${count}</span>` : ""}</h3>${inner}</div>`,
  kpi: (label: string, value: string, sub: string) =>
    `<div class="kpi"><div>${label}</div><div>${value}</div><div>${sub}</div></div>`,
};

const stripTags = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("Hub dashboard A2b: CSP, themes, ASCII scripts, and zero build step", () => {
  test("embeds Setup, Apps, and People scripts with strict CSP, light+dark themes, and valid JS", () => {
    const html = renderDashboardHtml();
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet/i);
    expect(html).not.toMatch(/\son(?:click|change|submit|input)=/i);
    expect(html).not.toContain("${");

    // Light and dark theme CSS support.
    expect(html).toContain("@media (prefers-color-scheme: light)");
    expect(html).toContain(':root[data-theme="light"]');
    expect(html).toContain('data-act="toggle-theme"');

    // All three new script bundles are strictly ASCII-only and free of backticks / dollar-brace.
    for (const bundle of [SETUP_DASHBOARD_SCRIPT, APPS_DASHBOARD_SCRIPT, PEOPLE_DASHBOARD_SCRIPT]) {
      expect(bundle).toMatch(/^[\x00-\x7f]*$/);
      expect(bundle).not.toContain("`");
      expect(bundle).not.toContain("${");
    }

    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
  });
});

describe("Company Setup dashboard module (HelmSetup)", () => {
  const S = loadSetupDashboard();

  const laundryItems = [
    {
      id: "orders-desk",
      kind: "app",
      label: "Laundry Orders Desk",
      description: "Live view of today's pickups, washes, and deliveries.",
      who: "everybody",
      must: true,
      locked: ["confirm"],
    },
    {
      id: "laundry-service",
      kind: "connection",
      label: "FreshFold Orders Service",
      description: "Connects to customer orders, drivers, and orientations.",
      who: "everybody",
      must: true,
      locked: ["url"],
      data: { url: "https://ops.freshfold.example/service", needsSignIn: true },
    },
    {
      id: "dispatch-handbook",
      kind: "site",
      label: "Dispatch Playbook",
      description: "Daily driver routes and escalation contacts.",
      who: "everybody",
      must: false,
      locked: [],
      data: { url: "https://docs.freshfold.example/dispatch" },
    },
    {
      id: "refund-rules",
      kind: "fact",
      label: "Refund approval limit",
      description: "Refunds over $40 need a shift lead note before sending.",
      who: "role",
      role: "editor",
      must: false,
      locked: ["*"],
    },
    {
      id: "brand-word",
      kind: "dictation_word",
      label: "FreshFold",
      description: "Spelled as one word with capital F.",
      who: "everybody",
      must: false,
      locked: [],
    },
    {
      id: "day1-signin",
      kind: "first_step",
      label: "Sign in to FreshFold Orders Service",
      description: "Use your work email so orders open with your permissions.",
      who: "everybody",
      must: false,
      locked: [],
    },
  ];

  const baseState = (overrides: Record<string, unknown> = {}) => ({
    loading: false,
    error: "",
    offline: false,
    release: 3,
    at: "2027-01-01T10:00:00.000Z",
    author: "Dana Ops",
    words: "Added Laundry Orders Desk and refund rules",
    saved: laundryItems,
    draft: JSON.parse(JSON.stringify(laundryItems)),
    peopleCounts: { everybody: 14, byRole: { person: 10, editor: 2, admin: 2 } },
    canEdit: true,
    canLock: true,
    releases: [
      { number: 3, at: "2027-01-01T10:00:00.000Z", author: "Dana Ops", words: "Added Laundry Orders Desk and refund rules", itemCount: 6 },
      { number: 2, at: "2026-12-28T09:00:00.000Z", author: "Dana Ops", words: "Added Dispatch Playbook and FreshFold spelling", itemCount: 4 },
      { number: 1, at: "2026-12-20T08:00:00.000Z", author: "Sam Admin", words: "First company setup", itemCount: 2 },
    ],
    releasesLoading: false,
    candidates: [
      { id: "late-orders", kind: "app", label: "Today's Late Orders", description: "Orders past promised time with driver ping.", hasSecrets: false },
      { id: "billing-conn", kind: "connection", label: "Billing Service", description: "Invoices and customer credits.", hasSecrets: true },
    ],
    candidatesLoading: false,
    candidatesError: "",
    pickerOpen: false,
    pickerTab: "mine",
    pickerSearch: "",
    pickerKind: "all",
    newItemKind: "site",
    reviewOpen: false,
    confirmRemovals: false,
    releaseWords: "",
    releaseError: "",
    releasing: false,
    previewOpen: false,
    previewRole: "person",
    search: "",
    groupFilter: "all",
    whoFilter: "all",
    editOpen: {},
    expandedGroups: {},
    rollbackConfirm: null,
    step2Visited: false,
    notice: "",
    ...overrides,
  });

  test("empty setup guides the admin in three clear steps with zero jargon", () => {
    const html = S.render(baseState({ release: 0, saved: [], draft: [], releases: [] }), helpers);
    expect(html).toContain('data-setup-onboarding="1"');
    expect(html).toContain("Pick what people get on day one");
    expect(html).toContain("Decide what stays fixed");
    expect(html).toContain("Preview and release");
    expect(html).toContain("Add from what you have");
    expect(html).toContain("Start with starter items");
    expect(stripTags(html)).not.toMatch(BANNED_JARGON);
  });

  test("renders plain-English list grouped by kind with quiet one-line rules, no loud KPI boxes, releases & Go back to this", () => {
    const html = S.render(baseState(), helpers);
    expect(html).toContain("Laundry Orders Desk");
    expect(html).not.toContain('class="grid kpis"');
    expect(html).toContain("Everybody gets it · stays · can be changed, except");
    expect(html).toContain('<span class="st-rule-locked">confirmation prompts</span>');
    expect(html).toContain('<span class="st-rule-locked">its address</span>');
    expect(html).toContain("Everybody gets it · can be removed · can be changed");
    expect(html).toContain("Editors &amp; admins get it · can be removed · ");
    expect(html).toContain('<span class="st-rule-locked">cannot be changed</span>');
    expect(html).toContain("Release 3");
    expect(html).toContain("Go back to this");
    expect(stripTags(html)).not.toMatch(BANNED_JARGON);

    // Every item serializes cleanly to Hub's strict SetupItemSchema and round-trips through normalizeItem.
    for (const raw of laundryItems) {
      const wire = S.toWireItem(raw);
      const parsed = SetupItemSchema.parse(wire);
      const roundTripped = S.normalizeItem(parsed);
      expect(roundTripped.id).toBe(raw.id);
      expect(roundTripped.who).toBe(raw.who);
      if (raw.who === "role") expect(roundTripped.role).toBe(raw.role);
    }
  });

  test("computes exact diff counts, highlights removals in red, and blocks release until confirmed", () => {
    const nextDraft = laundryItems
      .filter((it) => it.id !== "dispatch-handbook")
      .concat([{ id: "late-orders", kind: "app", label: "Today's Late Orders", description: "Late deliveries.", who: "everybody", must: false, locked: [] }]);
    nextDraft[0] = { ...nextDraft[0]!, must: false };

    const diff = S.computeDiff(laundryItems, nextDraft, { everybody: 14, byRole: { person: 10, editor: 2, admin: 2 } });
    expect(diff.added).toHaveLength(1);
    expect(diff.updated).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
    expect(diff.affectedPeople).toBe(14);
    expect(diff.removed[0]!.item.label).toBe("Dispatch Playbook");

    const unconfirmedHtml = S.render(baseState({ draft: nextDraft, reviewOpen: true, confirmRemovals: false }), helpers);
    expect(unconfirmedHtml).toContain("What will change for whom");
    expect(unconfirmedHtml).toContain("st-danger-box");
    expect(unconfirmedHtml).toContain("Dispatch Playbook");
    expect(unconfirmedHtml).toContain("Affects 14 people");
    expect(unconfirmedHtml).toMatch(/data-setup-act="release-now"[^>]*disabled/);

    const confirmedHtml = S.render(baseState({ draft: nextDraft, reviewOpen: true, confirmRemovals: true }), helpers);
    expect(confirmedHtml).not.toMatch(/data-setup-act="release-now"[^>]*disabled/);
    expect(stripTags(confirmedHtml)).not.toMatch(BANNED_JARGON);
  });

  test("preview 'What a new person sees in the first minute' filters cleanly by role", () => {
    const extractPreview = (html: string) => {
      const start = html.indexOf('id="setup-preview"');
      const end = html.indexOf('<div class="st-bar">', start);
      return start >= 0 ? html.slice(start, end > start ? end : html.length) : "";
    };
    const asPerson = extractPreview(S.render(baseState({ previewOpen: true, previewRole: "person" }), helpers));
    expect(asPerson).toContain("What a new person sees in the first minute");
    expect(asPerson).toContain("5 items received");
    expect(asPerson).toContain("Laundry Orders Desk");
    expect(asPerson).toContain("Sign in to FreshFold Orders Service");
    expect(asPerson).not.toContain("Refund approval limit"); // editor-only item excluded for person

    const asEditor = extractPreview(S.render(baseState({ previewOpen: true, previewRole: "editor" }), helpers));
    expect(asEditor).toContain("6 items received");
    expect(asEditor).toContain("Refund approval limit");
    expect(stripTags(asEditor)).not.toMatch(BANNED_JARGON);
  });

  test("supports all 5 list states: loading, error, offline, empty, and very long (50+ items)", () => {
    const loadingHtml = S.render(baseState({ loading: true }), helpers);
    expect(loadingHtml).toContain("st-skeleton");

    const errorHtml = S.render(baseState({ error: "Server temporarily unavailable", saved: [], draft: [], release: 0 }), helpers);
    expect(errorHtml).toContain("Could not load Company setup");
    expect(errorHtml).toContain("Try again");

    const offlineHtml = S.render(baseState({ offline: true }), helpers);
    expect(offlineHtml).toContain("offline");
    expect(offlineHtml).toContain("Try again");

    const manyWords = Array.from({ length: 30 }, (_, i) => ({
      id: `word-${i}`,
      kind: "dictation_word",
      label: `LaundryTerm${i + 1}`,
      description: "Custom company vocabulary word.",
      who: "everybody",
      must: false,
      locked: [],
    }));
    const longHtml = S.render(baseState({ saved: manyWords, draft: manyWords }), helpers);
    expect(longHtml).toContain("Show all 30 voice &amp; words");
  });

  test("editor role cannot change locks while admin can", () => {
    const key = S.itemKey(laundryItems[0]!);
    const editorHtml = S.render(baseState({ canEdit: true, canLock: false, editOpen: { [key]: true } }), helpers);
    expect(editorHtml).toContain("(admins only)");
    expect(editorHtml).toMatch(/data-setup-lock="[^"]+"[^>]*disabled/);
  });

  test("renders Shared AI providers card and AI box in first-minute preview with zero jargon", () => {
    const providers = [
      { id: "p1", slug: "claude", name: "Claude", type: "claude", enabled: true, activeAccountCount: 2, accounts: [{ id: "a1", disabled: false }, { id: "a2", disabled: false }] },
      { id: "p2", slug: "codex", name: "Codex", type: "codex", enabled: false, activeAccountCount: 1, accounts: [{ id: "a3", disabled: false }] },
      { id: "p3", slug: "openrouter", name: "OpenRouter", type: "openai_compatible", enabled: true, activeAccountCount: 0, accounts: [] },
    ];
    const html = S.render(baseState({ providers, previewOpen: true, previewRole: "person" }), helpers);
    expect(html).toContain("Shared AI");
    expect(html).toContain("2 accounts ready");
    expect(html).toContain("Paused");
    expect(html).toContain("No account yet");
    expect(html).toContain("OpenRouter");
    expect(html).toContain("Manage AI accounts");
    expect(html).toContain("AI they can use");
    expect(stripTags(html)).not.toMatch(BANNED_JARGON);
  });
});

describe("Company Apps & Approvals dashboard module (HelmApps)", () => {
  const A = loadAppsDashboard();

  const approval: HubApprovalItem & { connections: Array<{ name: string; url: string; inCompanySetup: boolean }> } = {
    id: "apr_01",
    hubAppId: "late-orders",
    name: "Today's Late Orders",
    about: "Shows orders past promised pickup and lets dispatch message the assigned driver.",
    authorId: "usr_02",
    authorName: "Maya Dispatch",
    release: 2,
    words: "Added a priority filter and driver message button.",
    reads: ["Orders (list and details)", "Drivers (phone numbers and shifts)"],
    writes: ["Send a message to a driver", "Mark an order out for delivery"],
    changes: ["Added Priority filter at top of the page", "Added Message driver button on each late order"],
    screenshots: [TINY_PNG],
    requiresApprovalReason: "Adds a new action that messages drivers.",
    submittedAt: "2027-01-01T11:30:00.000Z",
    connections: [
      { name: "FreshFold Orders Service", url: "https://ops.freshfold.example", inCompanySetup: true },
      { name: "Driver SMS Gateway", url: "https://sms.freshfold.example", inCompanySetup: false },
    ],
  };

  const catalogue: Array<HubCatalogueApp & { installCount: number; inSetup?: boolean; ownerDisabled?: boolean; withdrawnReason?: string }> = [
    {
      hubAppId: "orders-desk",
      name: "Laundry Orders Desk",
      about: "Track all 300 daily laundry orders, drivers, and orientations.",
      icon: "🧺",
      ownerName: "Dana Ops",
      state: "live",
      release: 4,
      audience: "everybody",
      installCount: 14,
      inSetup: true,
      updatedAt: "2027-01-01T09:00:00.000Z",
    },
    {
      hubAppId: "old-manifest",
      name: "Old Paper Manifest",
      about: "Replaced by Laundry Orders Desk.",
      icon: "📋",
      ownerName: "Alex Former",
      ownerDisabled: true,
      state: "withdrawn",
      release: 2,
      audience: "opt_in",
      installCount: 1,
      withdrawnReason: "Replaced by Laundry Orders Desk.",
      updatedAt: "2026-12-15T09:00:00.000Z",
    },
  ];

  const baseState = (overrides: Record<string, unknown> = {}) => ({
    loading: false,
    error: "",
    offline: false,
    apps: catalogue,
    approvals: [approval],
    isAdmin: true,
    canEdit: true,
    search: "",
    stateFilter: "all",
    audienceFilter: "all",
    showAll: false,
    openDrawer: {},
    releasesByApp: {},
    rollbackConfirm: null,
    actionReason: {},
    decisionDraft: {},
    possibleOwners: [{ id: "usr_01", name: "Dana Ops", role: "Admin" }],
    lightbox: null,
    ...overrides,
  });

  test("renders approval review card with screenshots, reads, changes, connections, diff, note, and trust-author caveat", () => {
    const html = A.render(baseState(), helpers);
    expect(html).toContain("Today&#39;s Late Orders");
    expect(html).toContain("Waiting for approval");
    expect(html).toContain("Picture from the author");
    expect(html).toContain(TINY_PNG);
    expect(html).toContain("What it reads");
    expect(html).toContain("Orders (list and details)");
    expect(html).toContain("What it changes");
    expect(html).toContain("Send a message to a driver");
    expect(html).toContain("Where it connects to");
    expect(html).toContain("FreshFold Orders Service");
    expect(html).toContain("Driver SMS Gateway");
    expect(html).toContain("New tool");
    expect(html).toContain("What changed since Release 1");
    expect(html).toContain("Added Priority filter at top of the page");
    expect(html).toContain("Needs admin review:");
    expect(html).toContain("Trust Maya Dispatch for future updates");
    expect(html).toContain("Approve &amp; make live");
    expect(html).toContain("Decline");
    expect(stripTags(html)).not.toMatch(BANNED_JARGON);
  });

  test("rejects unsafe external, SVG, and non-image API URLs in approval screenshots", () => {
    const validBlobPath = `/api/images/${"a".repeat(64)}`;
    expect(A.safeImgSrc("https://evil.example/tracker.png")).toBe("");
    expect(A.safeImgSrc("javascript:alert(1)")).toBe("");
    expect(A.safeImgSrc("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe("");
    expect(A.safeImgSrc("data:image/png;base64,PHN2Zz48L3N2Zz4=")).toBe("");
    expect(A.safeImgSrc("/api/approvals/apr_01/shots/0")).toBe("");
    expect(A.safeImgSrc("/api/admin/users")).toBe("");
    expect(A.safeImgSrc(TINY_PNG)).toBe(TINY_PNG);
    expect(A.safeImgSrc(validBlobPath)).toBe(validBlobPath);
  });

  test("renders unified Turn off drawer (stop offering / remove from everyone), takeover, and release history drawers with plain words", () => {
    const stopHtml = A.render(baseState({ openDrawer: { "orders-desk": "turnoff" } }), helpers);
    expect(stopHtml).toContain("Turn off Laundry Orders Desk");
    expect(stopHtml).toContain("Stop offering it");
    expect(stopHtml).toContain("Remove it from everyone now");
    expect(stopHtml).toContain("people who made changes keep their copy");

    const removeHtml = A.render(baseState({ openDrawer: { "orders-desk": "turnoff" }, turnOffMode: { "orders-desk": "remove" } }), helpers);
    expect(removeHtml).toContain("Remove from everyone now");
    expect(removeHtml).toContain("Earlier versions stay in history");
    expect(stopHtml).not.toContain("LIVE APPS");

    // Recalled app shows Bring back button and Bring back drawer even when opened via turnoff or restore
    const recalledApps = catalogue.map((a) =>
      a.hubAppId === "orders-desk" ? { ...a, state: "recalled", recalled: true } : a,
    );
    const recalledCardHtml = A.render(baseState({ apps: recalledApps }), helpers);
    expect(recalledCardHtml).toContain("Bring back");
    const recalledTurnoffHtml = A.render(
      baseState({ apps: recalledApps, openDrawer: { "orders-desk": "turnoff" } }),
      helpers,
    );
    expect(recalledTurnoffHtml).toContain("Bring back Laundry Orders Desk?");
    expect(recalledTurnoffHtml).toContain("Bring back app");

    const takeoverHtml = A.render(baseState({ openDrawer: { "old-manifest": "takeover" } }), helpers);
    expect(takeoverHtml).toContain("private apps are never touched");

    const relHtml = A.render(
      baseState({
        openDrawer: { "orders-desk": "releases" },
        releasesByApp: {
          "orders-desk": {
            loading: false,
            items: [
              { number: 4, at: "2027-01-01T09:00:00.000Z", author: "Dana Ops", words: "Added driver route badges" },
              { number: 3, at: "2026-12-29T09:00:00.000Z", author: "Dana Ops", words: "Added late order filter" },
            ],
          },
        },
      }),
      helpers,
    );
    expect(relHtml).toContain("Go back to this");
    expect(stripTags(relHtml)).not.toMatch(BANNED_JARGON);
  });

  test("handles empty, loading, error, offline, and very long (30+ apps) states", () => {
    expect(A.render(baseState({ loading: true }), helpers)).toContain("st-skeleton");
    expect(A.render(baseState({ error: "Timed out", apps: [], approvals: [] }), helpers)).toContain("Could not load Company apps");
    expect(A.render(baseState({ offline: true }), helpers)).toContain("offline");
    expect(A.render(baseState({ apps: [], approvals: [] }), helpers)).toContain("Share with the company");

    const manyApps = Array.from({ length: 28 }, (_, i) => ({
      hubAppId: `app-${i}`,
      name: `Laundry Helper ${i + 1}`,
      about: "Helps dispatch manage daily work.",
      icon: "🧺",
      ownerName: "Dana Ops",
      state: "live",
      release: 1,
      audience: "opt_in",
      installCount: i,
      updatedAt: "2027-01-01T09:00:00.000Z",
    }));
    const longHtml = A.render(baseState({ apps: manyApps, approvals: [] }), helpers);
    expect(longHtml).toContain("Show all 28 apps");
  });
});

describe("People & Roles dashboard module (HelmPeople)", () => {
  const P = loadPeopleDashboard();

  test("maps roles cleanly (person, editor, admin, plus legacy member -> person) and explains offboarding", () => {
    expect(P.normalizeRole("member")).toBe("person");
    expect(P.normalizeRole("editor")).toBe("editor");
    expect(P.normalizeRole("admin")).toBe("admin");
    expect(P.roleLabel("member")).toBe("Person");

    const panel = P.offboardPanel(
      { id: "usr_maya", name: "Maya Dispatch", email: "maya@freshfold.example" },
      [{ hubAppId: "late-orders", name: "Today's Late Orders" }],
      [{ id: "usr_dana", name: "Dana Ops", role: "admin", disabled: false }],
      helpers,
    );
    expect(panel).toContain("Maya Dispatch left the company");
    expect(panel).toContain("Stopped at once:");
    expect(panel).toContain("Company data cleared:");
    expect(panel).toContain("Shared apps stay safe:");
    expect(panel).toContain("Today&#39;s Late Orders");
    expect(panel).toContain("private personal apps are never touched");
    expect(panel).toContain('data-act="user-disable"');
    expect(stripTags(panel)).not.toMatch(BANNED_JARGON);
  });

  test("shows installed apps and owned company apps with takeover button when disabled", () => {
    const html = P.appsCell(
      { id: "usr_alex", name: "Alex Former", disabled: true },
      { apps: [{ hubAppId: "orders-desk", name: "Laundry Orders Desk" }] },
      [{ hubAppId: "old-manifest", name: "Old Paper Manifest", ownerId: "usr_alex" }],
      helpers,
    );
    expect(html).toContain("Laundry Orders Desk");
    expect(html).toContain("Owns: Old Paper Manifest");
    expect(html).toContain('data-act="people-takeover-app"');
  });

  test("renders allowed AI providers as named checkboxes and reads checked values cleanly", () => {
    const providers = [
      { id: "p1", slug: "claude", name: "Claude", type: "claude" },
      { id: "p4", slug: "openrouter", name: "OpenRouter", type: "openai_compatible" },
    ];
    const allHtml = P.providerCheckboxes(providers, [], "data-prov-check-for", "usr_1", helpers);
    expect(allHtml).toContain("Claude");
    expect(allHtml).toContain("Codex");
    expect(allHtml).toContain("Antigravity");
    expect(allHtml).toContain("OpenRouter");
    expect((allHtml.match(/ checked/g) || []).length).toBe(4);
    expect(stripTags(allHtml)).not.toMatch(BANNED_JARGON);

    const subsetHtml = P.providerCheckboxes(providers, ["claude", "openrouter"], "data-prov-check-for", "usr_1", helpers);
    expect((subsetHtml.match(/ checked/g) || []).length).toBe(2);
    expect(P.providerNames(["claude", "openrouter"], providers)).toBe("Claude, OpenRouter");

    expect(P.readProviderCheckboxes([
      { value: "claude", checked: true },
      { value: "codex", checked: true },
      { value: "antigravity", checked: true },
    ])).toEqual({ ok: true, value: [] });
    expect(P.readProviderCheckboxes([
      { value: "claude", checked: true },
      { value: "codex", checked: false },
      { value: "antigravity", checked: true },
    ])).toEqual({ ok: true, value: ["claude", "antigravity"] });
    expect(P.readProviderCheckboxes([
      { value: "claude", checked: false },
      { value: "codex", checked: false },
    ]).ok).toBe(false);
  });
});

describe("End-to-end Hub dashboard runtime against played A2a routes", () => {
  test("drives Company Setup release + removal confirmation, App approval with a word, and People offboarding with app handover", async () => {
    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const starterJson = /<script id="helm-starter-template"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";
    const schemaJson = /<script id="helm-template-schema"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";

    // Played A2a backend state conforming to protocol types.
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const role: HubUserRole = "admin";
    const stateStore = {
      setupRelease: 2,
      setupItems: [
        { id: "orders-desk", kind: "app", label: "Laundry Orders Desk", description: "Orders table.", who: "everybody", must: true, locked: ["confirm"] },
        { id: "old-link", kind: "site", label: "Old Wiki", description: "Deprecated site.", who: "everybody", must: false, locked: [] },
      ],
      setupReleases: [
        { number: 2, at: "2027-01-01T10:00:00.000Z", author: "Dana Ops", words: "Added Orders Desk", itemCount: 2 },
        { number: 1, at: "2026-12-20T10:00:00.000Z", author: "Dana Ops", words: "Initial setup", itemCount: 1 },
      ],
      candidates: [
        { id: "driver-board", kind: "app", label: "Driver Shift Board", description: "Active driver roster.", hasSecrets: false },
      ],
      approvals: [
        {
          id: "apr_late",
          hubAppId: "late-orders",
          name: "Today's Late Orders",
          about: "Track delayed orders.",
          authorId: "usr_maya",
          authorName: "Maya Dispatch",
          release: 1,
          words: "First release for dispatchers.",
          reads: ["Orders (list)"],
          writes: ["Message driver"],
          changes: [],
          screenshots: [TINY_PNG],
          submittedAt: "2027-01-01T11:00:00.000Z",
        },
      ],
      apps: [
        { hubAppId: "orders-desk", name: "Laundry Orders Desk", about: "All orders.", icon: "🧺", ownerId: "usr_maya", ownerName: "Maya Dispatch", state: "live", release: 2, audience: "everybody", installCount: 10, updatedAt: "2027-01-01T08:00:00.000Z" },
      ],
      users: [
        { id: "usr_dana", name: "Dana Ops", email: "dana@freshfold.example", role: "admin", disabled: false, keys: [], allowedProviders: [], accountAccess: "any", usage: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } },
        { id: "usr_maya", name: "Maya Dispatch", email: "maya@freshfold.example", role: "editor", disabled: false, keys: [], allowedProviders: [], accountAccess: "any", usage: { inputTokens: 500, outputTokens: 200, estimatedCostUsd: 0.12 } },
      ],
      people: [
        { userId: "usr_dana", name: "Dana Ops", email: "dana@freshfold.example", role: "admin", disabled: false, joinedAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2027-01-01T11:00:00.000Z", lastAgentUseAt: "2027-01-01T10:00:00.000Z", spend30dUsd: 1.5, apps: [{ hubAppId: "orders-desk", name: "Laundry Orders Desk" }] },
        { userId: "usr_maya", name: "Maya Dispatch", email: "maya@freshfold.example", role: "editor", disabled: false, joinedAt: "2026-12-05T00:00:00.000Z", lastSeenAt: "2027-01-01T09:00:00.000Z", lastAgentUseAt: null, spend30dUsd: 0.12, apps: [{ hubAppId: "orders-desk", name: "Laundry Orders Desk" }] },
      ],
    };

    const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const setupRootEl = { id: "setup-root", innerHTML: "" };
    const appsRootEl = { id: "apps-root", innerHTML: "" };
    const peopleRootEl = { id: "people-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", "admin-test-key"]]);
    const location = { origin: "https://hub.freshfold.test", hash: "#setup" };
    let transferOwnerValue = "usr_dana";

    const win: Record<string, unknown> = {
      location,
      sessionStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { onLine: true, clipboard: { writeText: async () => {} } },
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
      history: { replaceState: (_s: unknown, _t: string, nextHash: string) => { location.hash = nextHash; } },
      confirm: () => true,
      fetch: async (path: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({ method, path, body });
        if (path === "/api/session") return jsonRes({ kind: "admin", role, isAdmin: true, user: null, hubVersion: "0.2.16" });
        if (path === "/api/setup" && method === "GET") {
          return jsonRes({ release: stateStore.setupRelease, at: "2027-01-01T10:00:00.000Z", author: "Dana Ops", words: "Added Orders Desk", items: stateStore.setupItems, peopleCounts: { everybody: 2, byRole: { editor: 1, admin: 1 } } });
        }
        if (path.startsWith("/api/setup/releases")) return jsonRes({ releases: stateStore.setupReleases });
        if (path === "/api/setup/candidates") return jsonRes({ items: stateStore.candidates });
        if (path === "/api/setup" && method === "PUT") {
          stateStore.setupRelease += 1;
          stateStore.setupItems = body.items;
          stateStore.setupReleases.unshift({ number: stateStore.setupRelease, at: "2027-01-02T00:00:00.000Z", author: "Dana Ops", words: body.words, itemCount: body.items.length });
          return jsonRes({ release: stateStore.setupRelease, at: "2027-01-02T00:00:00.000Z", words: body.words, items: stateStore.setupItems });
        }
        if (path === "/api/setup/rollback" && method === "POST") {
          stateStore.setupRelease += 1;
          stateStore.setupItems = [stateStore.setupItems[0]!];
          return jsonRes({ release: stateStore.setupRelease, at: "2027-01-02T00:05:00.000Z", words: `Went back to Release ${body.release}`, items: stateStore.setupItems });
        }
        if (path === "/api/apps" && method === "GET") return jsonRes({ items: stateStore.apps, role });
        if (path === "/api/approvals" && method === "GET") return jsonRes({ items: stateStore.approvals });
        if (path === "/api/approvals/apr_late/decide" && method === "POST") {
          stateStore.approvals = [];
          if (body.approve) {
            stateStore.apps.push({ hubAppId: "late-orders", name: "Today's Late Orders", about: "Track delayed orders.", icon: "⏱", ownerId: "usr_maya", ownerName: "Maya Dispatch", state: "live", release: 1, audience: "everybody", installCount: 0, updatedAt: "2027-01-02T00:00:00.000Z" });
          }
          return jsonRes({ ok: true, state: body.approve ? "live" : "rejected" });
        }
        if (path === "/api/apps/orders-desk/takeover" && method === "POST") {
          stateStore.apps[0]!.ownerId = body.newOwnerId || "usr_dana";
          stateStore.apps[0]!.ownerName = "Dana Ops";
          return jsonRes({ ok: true, ownerId: stateStore.apps[0]!.ownerId, ownerName: "Dana Ops" });
        }
        if (path === "/api/admin/users" && method === "GET") return jsonRes({ users: stateStore.users });
        if (path === "/api/admin/people" && method === "GET") return jsonRes({ people: stateStore.people });
        if (path === "/api/admin/users/usr_maya/disable" && method === "POST") {
          stateStore.users[1]!.disabled = true;
          stateStore.people[1]!.disabled = true;
          return jsonRes({ ok: true });
        }
        return jsonRes({ error: "not found" }, 404);
      },
      setTimeout, clearTimeout, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, Date, Math, JSON,
      Object, Array, Number, String, Boolean, RegExp, Error, Promise, Set, Map, Intl, parseInt, parseFloat, isFinite, isNaN,
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;
    win.document = {
      documentElement: { setAttribute() {}, removeAttribute() {} },
      getElementById: (id: string) => {
        if (id === "app") return rootEl;
        if (id === "view") return viewEl;
        if (id === "setup-root") return setupRootEl;
        if (id === "apps-root") return appsRootEl;
        if (id === "people-root") return peopleRootEl;
        if (id === "toast") return toastEl;
        if (id === "helm-starter-template") return { textContent: starterJson };
        if (id === "helm-template-schema") return { textContent: schemaJson };
        return null;
      },
      querySelector: (sel: string) => {
        if (sel.includes("data-offboard-owner")) return { value: transferOwnerValue };
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    };

    vm.runInContext(script, vm.createContext(win));
    const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 4)); };
    await flush();

    // 1. Company Setup tab loaded cleanly with played items.
    expect(viewEl.innerHTML).toContain("Laundry Orders Desk");
    expect(viewEl.innerHTML).toContain("Old Wiki");

    const fire = async (type: string, target: Record<string, unknown>) => {
      for (const fn of listeners[type] ?? []) fn({ target, preventDefault() {} });
      await flush();
    };
    const clickAttr = (attr: string, dataset: Record<string, string>) =>
      fire("click", { dataset, closest: (sel: string) => (sel.includes(attr) ? { dataset } : null) });

    // 2. Open "Add from what you have", add Driver Shift Board, remove Old Wiki, confirm removal, and release.
    await clickAttr("[data-setup-act]", { setupAct: "open-picker" });
    expect(setupRootEl.innerHTML).toContain("Driver Shift Board");
    await clickAttr("[data-setup-act]", { setupAct: "add-candidate", itemKey: "app:driver-board" });
    await clickAttr("[data-setup-act]", { setupAct: "remove-item", itemKey: "site:old-link" });
    await clickAttr("[data-setup-act]", { setupAct: "open-review" });
    expect(setupRootEl.innerHTML).toContain("What will change for whom");
    expect(setupRootEl.innerHTML).toContain("Old Wiki");
    // Unconfirmed removal must not call PUT /api/setup.
    await clickAttr("[data-setup-act]", { setupAct: "release-now" });
    expect(calls.some((c) => c.method === "PUT" && c.path === "/api/setup")).toBe(false);
    // Confirm removal checkbox, then release.
    await fire("change", { dataset: { setupConfirmRemovals: "1" }, checked: true });
    await clickAttr("[data-setup-act]", { setupAct: "release-now" });
    const putSetup = calls.find((c) => c.method === "PUT" && c.path === "/api/setup");
    expect(putSetup).toBeDefined();
    expect(putSetup!.body).toMatchObject({ confirmRemovals: true, baseRelease: 2 });
    expect(typeof (putSetup!.body as { requestId?: string }).requestId).toBe("string");
    expect(setupRootEl.innerHTML).toContain("Release 3");

    // 3. Roll back to Release 1 via "Go back to this".
    await clickAttr("[data-setup-act]", { setupAct: "rollback-ask", release: "1" });
    await clickAttr("[data-setup-act]", { setupAct: "rollback-confirm", release: "1" });
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/setup/rollback")).toBe(true);

    // 4. Switch to Apps tab, write a word, tick trust author, and Approve.
    await clickAttr("[data-tab]", { tab: "apps" });
    expect(viewEl.innerHTML).toContain("Today&#39;s Late Orders");
    expect(viewEl.innerHTML).toContain("Maya Dispatch");
    await fire("input", { dataset: { appsWord: "apr_late" }, value: "Looks great for dispatch!" });
    await fire("change", { dataset: { appsTrust: "apr_late" }, checked: true });
    await clickAttr("[data-apps-act]", { appsAct: "approve", approval: "apr_late" });
    const decideCall = calls.find((c) => c.path === "/api/approvals/apr_late/decide");
    expect(decideCall?.body).toMatchObject({ approve: true, word: "Looks great for dispatch!", trustAuthor: true });
    expect(typeof (decideCall?.body as { requestId?: string }).requestId).toBe("string");

    // 5. Switch to People tab, open "Left the company" on Maya, transfer her shared app to Dana, and stop access.
    await clickAttr("[data-tab]", { tab: "users" });
    expect(viewEl.innerHTML).toContain("Maya Dispatch");
    expect(viewEl.innerHTML).toContain("Owns: Laundry Orders Desk");
    await clickAttr("[data-act]", { act: "user-offboard", user: "usr_maya", email: "maya@freshfold.example" });
    expect(peopleRootEl.innerHTML).toContain("Maya Dispatch left the company");
    await clickAttr("[data-act]", { act: "user-disable", user: "usr_maya", email: "maya@freshfold.example", offboardConfirm: "1" });
    expect(calls.some((c) => c.path === "/api/apps/orders-desk/takeover")).toBe(true);
    expect(calls.some((c) => c.path === "/api/admin/users/usr_maya/disable")).toBe(true);
  });

  test("Company Setup review panel shows true clashes with who changed what and recovery buttons", () => {
    const api = loadSetupDashboard();
    const item = api.normalizeItem({
      kind: "site",
      id: "site_a",
      label: "Site A",
      who: "everybody",
      must: false,
      locked: [],
      data: { url: "https://a.laundry.test" },
    });
    const draft = api.normalizeItem({
      kind: "site",
      id: "site_a",
      label: "Site A",
      who: "everybody",
      must: false,
      locked: [],
      data: { url: "https://a-mine.laundry.test" },
    });
    const html = api.render(
      {
        loading: false,
        release: 3,
        canEdit: true,
        canLock: true,
        saved: [item],
        draft: [draft],
        reviewOpen: true,
        editOpen: {},
        expandedGroups: {},
        releases: [],
        peopleCounts: { everybody: 5, byRole: { person: 3, editor: 1, admin: 1 } },
        conflictCurrentRelease: 4,
        clashes: [
          {
            key: "site:site_a",
            label: "Site A",
            changedBy: "Admin One",
            changedInRelease: 4,
            summary: 'Admin One changed "Site A" in Release 4 while you also changed it.',
          },
        ],
      },
      {
        card: (_t: string, _c: unknown, body: string) => body,
        kpi: () => "",
        num: (n: number) => String(n),
        ago: () => "just now",
        esc: (s: string) => s,
      },
    );
    expect(html).toContain('data-setup-clashes="1"');
    expect(html).toContain("Admin One");
    expect(html).toContain("Release 4");
    expect(html).toContain("Use their changes");
    expect(html).toContain("Keep mine");
  });
});
