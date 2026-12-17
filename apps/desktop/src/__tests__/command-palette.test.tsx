import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PodBrowserTab, type AgentRole, type ClipRecord, type AutomationSummary, type Matter, type SecretRequest, type ThreadId,
  type StudioAppSummary, type Task, type Thread, type ThreadSearchHit, type WebApp,
} from "@helm/protocol";
import {
  buildPaletteItems, currentChatTarget, emptyPaletteRemote, loadPaletteOpenData, loadPaletteQueryData, paletteSections, paletteSource,
  type PaletteFetchDeps, type PaletteItem, type PaletteOptions, type PaletteRemote,
} from "../components/CommandPalette";
import {
  cyclePaletteCategory, groupPaletteResults, matchToken, PALETTE_CATEGORIES, parsePaletteQuery, rankPaletteItems, recencyBonus, scorePaletteItem,
  SETTINGS_DIRECTORY, SETTINGS_TABS, type PaletteCategory, type PaletteSearchable,
} from "../lib/palette-search";
import type { BrowserBookmark, BrowserHistoryEntry } from "../lib/browser-features";
import { EMPTY_NAV_HISTORY } from "../lib/nav-history";
import { useHelmStore, type HelmState, type SettingsTab } from "../store/useHelmStore";

/* ------------------------------------------------------------------------ */
/* palette-search.ts                                                        */
/* ------------------------------------------------------------------------ */

const searchable = (title: string, extra: Partial<PaletteSearchable> = {}): PaletteSearchable =>
  ({ key: title, category: "commands", group: "Commands", title, ...extra });

describe("palette-search: query parsing & categories", () => {
  test("prefix triggers scope the query; plain queries search everything", () => {
    expect(parsePaletteQuery(">new tab")).toEqual({ category: "commands", text: "new tab" });
    expect(parsePaletteQuery("#T-12")).toEqual({ category: "tasks", text: "T-12" });
    expect(parsePaletteQuery("@codex")).toEqual({ category: "chats", text: "codex" });
    expect(parsePaletteQuery("/github")).toEqual({ category: "tabs", text: "github" });
    expect(parsePaletteQuery("? pricing ")).toEqual({ category: "memory", text: "pricing" });
    expect(parsePaletteQuery(",mic")).toEqual({ category: "settings", text: "mic" });
    expect(parsePaletteQuery(">")).toEqual({ category: "commands", text: "" });
    expect(parsePaletteQuery("  slack  ")).toEqual({ text: "slack" });
    expect(parsePaletteQuery("order #12")).toEqual({ text: "order #12" });
  });

  test("Tab / Shift+Tab cycle the pills and wrap", () => {
    expect(PALETTE_CATEGORIES.map((item) => item.id)).toEqual(["all", "tabs", "chats", "apps", "tasks", "memory", "history", "settings", "commands"]);
    expect(cyclePaletteCategory("all", 1)).toBe("tabs");
    expect(cyclePaletteCategory("commands", 1)).toBe("all");
    expect(cyclePaletteCategory("all", -1)).toBe("commands");
    expect(cyclePaletteCategory("memory", -1)).toBe("tasks");
  });
});

describe("palette-search: fuzzy scoring", () => {
  test("match precedence: exact › prefix › word prefix › initials › substring › fuzzy › none", () => {
    const exact = matchToken("Slack", "slack");
    const prefix = matchToken("Slack huddles", "slack");
    const whole = matchToken("Open Slack", "slack");
    const word = matchToken("Open Slackbot", "slack");
    const initials = matchToken("Go to Board", "gtb");
    const substring = matchToken("Backslash", "slash");
    const fuzzy = matchToken("Slack", "slk");
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(whole);
    expect(whole).toBeGreaterThan(word);
    expect(word).toBeGreaterThan(initials);
    expect(initials).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(fuzzy);
    expect(fuzzy).toBeGreaterThan(0);
    expect(matchToken("Slack", "xyz")).toBe(0);
    // Fuzzy matches must start on a word and stay compact.
    expect(matchToken("unrelated block text", "slk")).toBe(0);
    expect(matchToken("camelCaseTitle", "case")).toBe(78);
    expect(matchToken("camelCaseTitle", "cas")).toBe(70);
  });

  test("every token must match somewhere; title outweighs subtitle and keywords", () => {
    const item = searchable("Refund order 4821", { subtitle: "Working · Support" });
    expect(scorePaletteItem(item, "ord 4821")).toBeGreaterThan(0);
    expect(scorePaletteItem(item, "ord 9999")).toBe(0);
    expect(scorePaletteItem(item, "support refund")).toBeGreaterThan(0);
    const inTitle = searchable("Microphone");
    const inSubtitle = searchable("Something", { subtitle: "Microphone" });
    const inKeywords = searchable("Something else", { keywords: ["microphone"] });
    expect(scorePaletteItem(inTitle, "micro")).toBeGreaterThan(scorePaletteItem(inKeywords, "micro"));
    expect(scorePaletteItem(inKeywords, "micro")).toBeGreaterThan(scorePaletteItem(inSubtitle, "micro"));
  });

  test("recency boost floats recent items; remote hits are never dropped", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    expect(recencyBonus(now - 60_000, now)).toBe(10);
    expect(recencyBonus(now - 3 * 3_600_000, now)).toBe(6);
    expect(recencyBonus(now - 3 * 86_400_000, now)).toBe(3);
    expect(recencyBonus(now - 30 * 86_400_000, now)).toBe(0);
    const fresh = searchable("Deploy notes", { recencyMs: now - 1000 });
    const stale = searchable("Deploy notes", { key: "stale", recencyMs: now - 60 * 86_400_000 });
    expect(rankPaletteItems([stale, fresh], "deploy", "all", now)[0]!.item).toBe(fresh);
    const serverMatched = searchable("Billing questions", { remote: true, subtitle: "…the invoice was wrong…" });
    expect(scorePaletteItem(serverMatched, "zzz", now)).toBeGreaterThan(0);
    expect(scorePaletteItem(searchable("Billing questions"), "zzz", now)).toBe(0);
  });

  test("ranking respects the category filter and de-duplicates keys", () => {
    const items = [searchable("Slack"), { ...searchable("Slack"), category: "tabs" as const, key: "tab" }, searchable("Slack")];
    expect(rankPaletteItems(items, "slack").map(({ item }) => item.key)).toEqual(["Slack", "tab"]);
    expect(rankPaletteItems(items, "slack", "tabs").map(({ item }) => item.key)).toEqual(["tab"]);
  });

  test("All shows Top hits, then the rest grouped by category; a single category has no Top hits", () => {
    const items = ["Alpha one", "Alpha two", "Alpha three", "Alpha four", "Alpha five", "Alpha six"].map((title, i) =>
      searchable(title, { key: `k${i}`, group: i % 2 ? "Chats" : "Tasks" }));
    const ranked = rankPaletteItems(items, "alpha");
    const all = groupPaletteResults(ranked);
    expect(all[0]!.title).toBe("Top hits");
    expect(all[0]!.items).toHaveLength(4);
    expect(all.slice(1).flatMap((section) => section.items)).toHaveLength(2);
    const scoped = groupPaletteResults(ranked, { category: "tasks" });
    expect(scoped.map((section) => section.title)).toEqual(["Tasks", "Chats"]);
    // Few results: no Top hits section, just groups.
    expect(groupPaletteResults(ranked.slice(0, 3)).map((section) => section.title)).toEqual(["Tasks", "Chats"]);
  });
});

describe("palette-search: deep Settings directory", () => {
  const tabs: SettingsTab[] = ["general", "habits", "quiet", "permissions", "dictation", "browser", "pods", "hub", "integrations", "skills", "harnesses", "secrets", "updates"];

  test("every Settings page is listed and every deep entry points at a real page", () => {
    expect(SETTINGS_TABS.map((item) => item.tab)).toEqual(tabs);
    for (const entry of SETTINGS_DIRECTORY) expect(tabs).toContain(entry.tab);
    expect(new Set(SETTINGS_DIRECTORY.map((item) => item.id)).size).toBe(SETTINGS_DIRECTORY.length);
  });

  const best = (query: string) => {
    const entries = [...SETTINGS_TABS, ...SETTINGS_DIRECTORY].map((entry) => searchable(entry.title, { key: entry.id, keywords: ["settings", ...entry.keywords] }));
    return rankPaletteItems(entries, query)[0]?.item.key;
  };

  test("deep keywords find the right page", () => {
    // Both microphone settings lead (OS access in Permissions, the dictation mic picker); a second word decides.
    expect(["os-permissions", "dictation-mics"]).toContain(best("set mic")!);
    expect(best("microphone permission")).toBe("os-permissions");
    expect(best("select microphone")).toBe("dictation-mics");
    expect(best("whisper")).toBe("dictation-hotkey");
    expect(best("ublock")).toBe("ublock");
    expect(best("tailscale")).toBe("tailscale");
    expect(best("sentry")).toBe("crash-reporting");
    expect(best("codex")).toBe("harness-list");
    expect(best("reasoning effort")).toBe("models");
    expect(best("vault")).toBe("secrets-vault");
    expect(best("release channel")).toBe("auto-update");
    expect(best("mcp")).toBe("mcp-servers");
    expect(best("dark")).toBe("theme");
    expect(best("hub")).toBe("hub");
  });
});

/* ------------------------------------------------------------------------ */
/* CommandPalette: everything searchable & switchable                       */
/* ------------------------------------------------------------------------ */

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

const role = (id: string, name: string, slug: string, kind: AgentRole["kind"] = "permanent") => ({
  id, name, slug, kind, description: `${name} agent`, modelConfig: { provider: "acp", model: "codex-5" }, createdAt: iso(500), updatedAt: iso(500),
}) as unknown as AgentRole;
const thread = (id: string, roleId: string, title: string, kind: Thread["kind"] = "side_chat", minutesAgo = 10, extra: Partial<Thread> = {}) =>
  ({ id, roleId, title, kind, status: "active", unreadCount: 0, autoArchiveOnTaskLand: false, createdAt: iso(600), updatedAt: iso(minutesAgo), ...extra }) as Thread;
const task = (id: string, key: string, title: string, status: Task["status"] = "working", minutesAgo = 20) => ({
  id, key, title, description: "", status, domain: "hybrid", priority: "normal", assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: iso(900), updatedAt: iso(minutesAgo),
}) as unknown as Task;
const tab = (tabId: number, url: string, title: string, extra: Partial<PodBrowserTab> = {}) => PodBrowserTab.parse({ tabId, url, title, ...extra });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/client", order: 0, createdAt: iso(1000) } as WebApp;
const gmailApp: WebApp = { id: "app_gmail", name: "Gmail", url: "https://mail.google.com/", order: 1, createdAt: iso(1000) } as WebApp;

const matter = (id: string, title: string, summary: string, extra: Partial<Matter> = {}) =>
  ({ id, title, summary, firstOccurredAt: iso(100), lastOccurredAt: iso(40), lockVersion: 0, searchRevision: 0, createdAt: iso(100), updatedAt: iso(40), associations: [], eventCount: 1, ...extra }) as unknown as Matter;
const secretRequest = { id: "sr_1", roleId: "agt_main", title: "Linear API key", reason: "To file the bug", fields: [{ name: "key", label: "API key" }], status: "pending", createdAt: iso(6) } as unknown as SecretRequest;

const remote = (patch: Partial<PaletteRemote> = {}): PaletteRemote => ({
  ...emptyPaletteRemote(),
  studioApps: [{ id: "app_01STUDIO", name: "Order Desk", description: "Look up and refund orders", draftRevision: 3, publishedRevision: 2, createdAt: iso(800), updatedAt: iso(50), publishedAt: iso(60), hasUnpublishedChanges: true } as StudioAppSummary],
  automations: [
    { manifest: { id: "deploy-dashboard", name: "Deploy Dashboard", description: "Release health", kind: "ui", scope: "personal", tags: ["ops"] }, lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 },
    { manifest: { id: "nightly-digest", name: "Nightly Digest", description: "Emails the summary", kind: "headless", scope: "personal", tags: [] }, lastRunAt: null, lastRunStatus: null, recentNPlusOneCount: 0, recentErrorCount: 0 },
  ] as unknown as AutomationSummary[],
  clips: [{ id: "clp_1", title: "Checkout bug walkthrough", summary: "Shows the coupon failing", transcript: "so here the coupon field rejects SAVE10", createdAt: iso(70), updatedAt: iso(70) } as unknown as ClipRecord],
  browserHistory: [
    { url: "https://news.ycombinator.com/", title: "Hacker News", visitedAt: iso(15), visitCount: 3 },
    { url: "https://github.com/acme/web/pull/7", title: "PR #7 · acme/web", visitedAt: iso(16), visitCount: 1 },
  ] as BrowserHistoryEntry[],
  ...patch,
});

const initial = useHelmStore.getState();
let calls: { method: string; input: unknown }[] = [];
let themeSet: string[] = [];
let pinned: string[] = [];

const fakeNative = {
  openTab: async (input: { url?: string }) => {
    calls.push({ method: "native.openTab", input });
    const opened = tab(99, input.url ?? "about:blank", "New");
    return { tab: opened, tabs: [...useHelmStore.getState().browserTabs, opened] };
  },
  updateTab: async (input: { tabId: number }) => {
    calls.push({ method: "native.updateTab", input });
    const found = useHelmStore.getState().browserTabs.find((item) => item.tabId === input.tabId)!;
    return { tab: found, tabs: useHelmStore.getState().browserTabs };
  },
};

beforeEach(() => {
  calls = [];
  themeSet = [];
  pinned = [];
  useHelmStore.setState({
    section: "board", taskId: undefined, threadId: undefined, messageId: undefined, activeAppId: undefined, activeAppTabs: {},
    activeBrowserTabId: 7, settingsTab: "general", appsMode: "apps", studioLink: undefined, entityLink: undefined, viewDetail: undefined,
    webApps: [slackApp, gmailApp],
    browserTabs: [
      tab(7, "https://github.com/acme/web/pull/7", "PR #7 · acme/web"),
      tab(8, "https://docs.example.com/", "Docs", { pinned: true }),
      tab(1, "https://app.slack.com/client/T1/C1", "general - Slack", { appId: "app_slack" }),
      tab(2, "https://app.slack.com/client/T1/C2", "rollout - Slack", { appId: "app_slack" }),
    ],
    browserTabMeta: { 8: { zoomFactor: 1, audible: true, muted: false } },
    roles: [role("agt_main", "Main", "main"), role("agt_codex", "Codex Helper", "codex-helper", "ephemeral")], defaultRoleId: "agt_main" as AgentRole["id"],
    runs: [{ id: "run_1", agentId: "agt_codex", status: "running" }] as unknown as HelmState["runs"],
    threads: [
      thread("thr_main", "agt_main", "Main", "role_main", 3),
      thread("thr_side", "agt_main", "Slack rollout plan", "side_chat", 8),
      thread("thr_task", "agt_codex", "T-12: Refund order 4821", "task_thread", 12, { taskId: "tsk_12" as Thread["taskId"] }),
      thread("thr_old", "agt_main", "Old archived idea", "side_chat", 9000, { status: "archived" }),
      thread("thr_4", "agt_main", "Fourth chat", "side_chat", 20),
      thread("thr_5", "agt_main", "Fifth chat", "side_chat", 30),
    ],
    tasks: [task("tsk_12", "T-12", "Refund order 4821"), task("tsk_13", "T-13", "Ship invoice exporter", "in_review", 2)],
    history: { shipped: [task("tsk_3", "T-3", "Launch pricing page", "shipped", 5000)], archived: undefined },
    matters: [matter("mtr_1", "Ada Lovelace", "Works at Acme Corp"), matter("mtr_old", "Old plan", "Sunset v1", { archivedAt: iso(10) })],
    secretRequests: [secretRequest],
    browserBookmarks: [{ id: "bm_1", url: "https://github.com/acme/web/pull/7", title: "Our PR", createdAt: iso(100) }, { id: "bm_2", url: "https://sentry.io/acme", title: "Sentry issues", createdAt: iso(200) }] as BrowserBookmark[],
    navHistory: { entries: [{ section: "settings", settingsTab: "permissions" }, { section: "app", appId: "app_slack", tabId: 1 }, { section: "board" }], index: 2 },
    pods: [], podConfig: { version: 1, mode: "pinned", pinnedUrl: "http://127.0.0.1:4242", pods: [{ name: "Laptop", baseUrl: "http://127.0.0.1:4242" }, { name: "Studio Mac", baseUrl: "http://100.64.0.2:4242" }] },
    podMode: "pinned", origin: "http://127.0.0.1:4242",
    projects: [{ id: "prj_1", name: "Website", color: "#f00", createdAt: iso(1000), updatedAt: iso(1000) }] as unknown as HelmState["projects"], activeProjectId: null,
    nativeBrowser: fakeNative as unknown as HelmState["nativeBrowser"],
    pinPod: (url: string) => { pinned.push(url); },
  });
});
afterEach(() => { useHelmStore.setState(initial, true); });

const options = (patch: Partial<PaletteOptions> = {}): PaletteOptions => ({
  newTask: () => { calls.push({ method: "newTask", input: undefined }); },
  newAgent: () => { calls.push({ method: "newAgent", input: undefined }); },
  theme: "dark", setTheme: (theme) => { themeSet.push(theme); }, ...patch,
});
const build = (data: Partial<PaletteRemote> = {}, opts: Partial<PaletteOptions> = {}) => buildPaletteItems(paletteSource(useHelmStore.getState()), remote(data), options(opts));
const find = (items: PaletteItem[], key: string) => {
  const item = items.find((row) => row.key === key);
  if (!item) throw new Error(`no palette item ${key}`);
  return item;
};
const search = (query: string, category: PaletteCategory = parsePaletteQuery(query).category ?? "all", data: Partial<PaletteRemote> = {}) =>
  paletteSections(build(data), parsePaletteQuery(query).text, category, NOW);
const keys = (sections: ReturnType<typeof search>) => sections.flatMap((section) => section.items.map((item) => item.key));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("CommandPalette: tabs, apps, chats", () => {
  test("every open Browser tab and Web App sub-tab is listed; activating switches to that exact tab", async () => {
    const items = build();
    const tabs = items.filter((item) => item.category === "tabs").map((item) => item.key);
    expect(tabs.sort()).toEqual(["tab:1", "tab:2", "tab:7", "tab:8"]);
    const rollout = find(items, "tab:2");
    expect(rollout.subtitle).toContain("Slack");
    await rollout.run();
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 2 } });
    await find(items, "tab:8").run();
    await settle();
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 8 });
    expect(calls).toContainEqual({ method: "native.updateTab", input: { tabId: 8, active: true } });
  });

  test("`/` scopes to tabs; `slack` puts the Slack app, its tabs and Slack chats at the top", () => {
    expect(new Set(keys(search("/slack")))).toEqual(new Set(["tab:1", "tab:2"]));
    const sections = search("slack");
    expect(sections[0]!.title).toBe("Top hits");
    expect(sections[0]!.items[0]!.key).toBe("app-app_slack");
    expect(keys(sections)).toEqual(expect.arrayContaining(["tab:1", "tab:2", "thread:thr_side"]));
    expect(keys(search("slk"))[0]).toBe("app-app_slack");
  });

  test("Web Apps, Studio Apps, Scripted Apps and Automations open in the right place", async () => {
    const items = build();
    await find(items, "app-app_gmail").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_gmail" });
    await find(items, "studio:app_01STUDIO").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "apps", appsMode: "apps", studioLink: { appId: "app_01STUDIO" } });
    await find(items, "automation:deploy-dashboard").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "apps", appsMode: "scripted", entityLink: { kind: "automation", id: "deploy-dashboard" } });
    await find(items, "automation:nightly-digest").run();
    expect(useHelmStore.getState()).toMatchObject({ appsMode: "automations", entityLink: { kind: "automation", id: "nightly-digest" } });
    expect(keys(search("order desk"))[0]).toBe("studio:app_01STUDIO");
    expect(keys(search("gmail"))[0]).toBe("app-app_gmail");
  });

  test("chat search lists threads without exposing internal roles", async () => {
    const items = build();
    expect(items.some(item => item.key.startsWith("agent-"))).toBe(false);
    expect(find(items, "go-agents").title).toBe("Go to Chat");
    await find(items, "thread:thr_side").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: "thr_side" });
    // A task's chat opens its Board task.
    await find(items, "thread:thr_task").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId: "tsk_12" });
  });

  test("threads.search message hits show the snippet and jump straight to the message", async () => {
    const hits: ThreadSearchHit[] = [
      { threadId: "thr_side" as ThreadSearchHit["threadId"], title: "Slack rollout plan", kind: "side_chat", roleId: "agt_main" as ThreadSearchHit["roleId"],
        messageId: "msg_01HIT" as ThreadSearchHit["messageId"], snippet: "…we flip the feature flag on Tuesday…", updatedAt: iso(8) },
      { threadId: "thr_side" as ThreadSearchHit["threadId"], title: "Slack rollout plan", kind: "side_chat", updatedAt: iso(8) },
    ];
    const items = build({ threadHits: hits });
    const message = find(items, "msg:msg_01HIT");
    expect(message.group).toBe("Messages");
    expect(message.subtitle).toBe("…we flip the feature flag on Tuesday…");
    // The title-only hit for a known thread does not duplicate the local row.
    expect(items.filter((item) => item.key === "thread:thr_side")).toHaveLength(1);
    // The pod matched the message contents: it survives even when the words aren't in its title.
    expect(keys(paletteSections(items, "tuesday", "all", NOW))).toContain("msg:msg_01HIT");
    await message.run();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: "thr_side", messageId: "msg_01HIT" });
  });
});

describe("CommandPalette: tasks, secret requests, memory, clips", () => {
  test("tasks: active, shipped history and pod hits; `#` scopes to tasks", async () => {
    const items = build({ tasks: [task("tsk_99", "T-99", "Remote only task", "parked")] });
    expect(keys(search("ord 4821"))[0]).toBe("task:tsk_12");
    expect(keys(search("#T-13"))).toEqual(["task:tsk_13"]);
    expect(items.map((item) => item.key)).toEqual(expect.arrayContaining(["task:tsk_3", "task:tsk_99"]));
    await find(items, "task:tsk_13").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "board", taskId: "tsk_13" });
  });

  test("pending secret requests without a thread open Settings → Secrets & Data (no approval cards)", async () => {
    const items = build();
    expect(items.some((item) => item.key.startsWith("decision:"))).toBe(false);
    expect(items.some((item) => item.key === "go-inbox")).toBe(false);
    expect(keys(search("linear key"))).toContain("secret:sr_1");
    expect(find(items, "secret:sr_1").group).toBe("Waiting on you");
    await find(items, "secret:sr_1").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "secrets" });
  });

  test("pending secret requests from a chat jump straight to that thread", async () => {
    const threadId = "thr_secret" as ThreadId;
    useHelmStore.setState({ secretRequests: [{ ...secretRequest, threadId } as SecretRequest] });
    const items = build();
    await find(items, "secret:sr_1").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId });
  });

  test("memory: Matters (local + search hits) open in Memory; archived ones only via search", async () => {
    const items = build({ matters: [matter("mtr_2", "Grace Hopper", "Invented COBOL")] });
    expect(items.filter((item) => item.key === "matter:mtr_1")).toHaveLength(1);
    expect(items.some((item) => item.key === "matter:mtr_old")).toBe(false);
    expect(keys(search("?cobol", "memory", { matters: [matter("mtr_2", "Grace Hopper", "Invented COBOL")] }))).toEqual(["matter:mtr_2"]);
    expect(keys(search("acme corp"))[0]).toBe("matter:mtr_1");
    await find(items, "matter:mtr_1").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "memory", entityLink: { kind: "matter", id: "mtr_1" } });
  });

  test("clips match title, summary and transcript and open that clip", async () => {
    expect(keys(search("SAVE10"))[0]).toBe("clip:clp_1");
    await find(build(), "clip:clp_1").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "clips", entityLink: { kind: "clip", id: "clp_1" } });
  });
});

describe("CommandPalette: history, settings, switchers, commands", () => {
  test("bookmarks and browser history open in Browser, reusing a tab already on that URL", async () => {
    const items = build();
    const bookmark = find(items, "bookmark:https://github.com/acme/web/pull/7");
    expect(bookmark.meta).toBe("Open");
    // A history entry that is also bookmarked only shows as the bookmark.
    expect(items.some((item) => item.key === "history:https://github.com/acme/web/pull/7")).toBe(false);
    await bookmark.run();
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 7 });
    expect(calls.some((call) => call.method === "native.openTab")).toBe(false);
    await find(items, "history:https://news.ycombinator.com/").run();
    expect(calls).toContainEqual({ method: "native.openTab", input: { url: "https://news.ycombinator.com/", activate: true } });
    expect(useHelmStore.getState().activeBrowserTabId).toBe(99);
    expect(keys(search("hacker"))[0]).toBe("history:https://news.ycombinator.com/");
    expect(keys(search("sentry"))).toContain("bookmark:https://sentry.io/acme");
  });

  test("recently visited places (app nav history) jump straight back", async () => {
    const items = build();
    const visited = items.filter((item) => item.group === "Recently visited");
    expect(visited.map((item) => item.title)).toEqual(["Slack", "Settings → Permissions"]);
    await visited[1]!.run();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "permissions" });
  });

  test("settings: pages and deep keywords (`,` prefix) open the right page", async () => {
    expect(keys(search(",mic")).slice(0, 2).sort()).toEqual(["setting:dictation-mics", "setting:os-permissions"]);
    expect(keys(search(",mic permission"))[0]).toBe("setting:os-permissions");
    expect(keys(search("set mic")).slice(0, 2).sort()).toEqual(["setting:dictation-mics", "setting:os-permissions"]);
    expect(keys(search("hub")).slice(0, 4)).toContain("settings-hub");
    await find(build(), "setting:harness-list").run();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "harnesses" });
  });

  test("theme switch, pods and project filter are one Enter away", async () => {
    const items = build();
    const theme = find(items, "theme-toggle");
    expect(theme.title).toBe("Switch to light mode");
    expect(keys(search("dark"))[0]).toBe("theme-toggle");
    await theme.run();
    expect(themeSet).toEqual(["light"]);
    expect(find(build({}, { theme: "light" }), "theme-toggle").title).toBe("Switch to dark mode");
    expect(find(items, "pod:http://127.0.0.1:4242").meta).toBe("Connected");
    await find(items, "pod:http://127.0.0.1:4242").run();
    expect(pinned).toEqual([]);
    await find(items, "pod:http://100.64.0.2:4242").run();
    expect(pinned).toEqual(["http://100.64.0.2:4242"]);
    expect(keys(search("studio mac"))[0]).toBe("pod:http://100.64.0.2:4242");
    await find(items, "project-prj_1").run();
    expect(useHelmStore.getState().activeProjectId).toBe("prj_1");
  });

  test("commands: back / forward, new agent, navigation; debug link only on a chat", async () => {
    let items = build();
    expect(find(items, "back").meta).toContain("[");
    expect(find(items, "forward").meta).toContain("]");
    expect(items.some((item) => item.key === "copy-debug-link")).toBe(false);
    await find(items, "new-agent").run();
    expect(calls).toContainEqual({ method: "newAgent", input: undefined });
    expect(build({}, { newAgent: undefined }).some((item) => item.key === "new-agent")).toBe(false);
    expect(keys(search(">hist"))[0]).toBe("browser-history");
    useHelmStore.setState({ section: "agents", threadId: "thr_side" as Thread["id"] });
    items = build();
    expect(find(items, "copy-debug-link").title).toBe("Copy debug link for this chat");
    expect(currentChatTarget(paletteSource(useHelmStore.getState()))).toEqual({ kind: "thread", threadId: "thr_side" });
    useHelmStore.setState({ section: "apps", appsMode: "apps", threadId: undefined, viewDetail: { section: "apps", entityId: "app_01STUDIO" } });
    expect(currentChatTarget(paletteSource(useHelmStore.getState()))).toEqual({ kind: "studio", appId: "app_01STUDIO" });
    useHelmStore.setState({ section: "board", taskId: "tsk_12" as Task["id"] });
    expect(currentChatTarget(paletteSource(useHelmStore.getState()))).toEqual({ kind: "thread", threadId: "thr_task" });
  });
});

describe("CommandPalette: landing view, filter pills, offline", () => {
  test("empty query shows Jump back in, Waiting on you, Recent chats, Recent tasks, Quick actions", () => {
    const sections = paletteSections(build(), "", "all", NOW);
    expect(sections.map((section) => section.title)).toEqual(["Jump back in", "Waiting on you", "Recent chats", "Recent tasks", "Quick actions & navigate"]);
    const [jump, , chats, tasks] = sections;
    expect(jump!.items.length).toBeLessThanOrEqual(5);
    expect(jump!.items[0]!.group).toBe("Recently visited");
    expect(chats!.items.map((item) => item.key)).toEqual(["thread:thr_main", "thread:thr_side", "thread:thr_task", "thread:thr_4"]);
    expect(tasks!.items.map((item) => item.key)).toEqual(["task:tsk_13", "task:tsk_12"]);
  });

  test("a pill with an empty query lists everything in it; shared items appear under each of their pills", () => {
    const items = build();
    const tabsOnly = paletteSections(items, "", "tabs", NOW).flatMap((section) => section.items);
    expect(tabsOnly.every((item) => item.category === "tabs")).toBe(true);
    expect(tabsOnly).toHaveLength(4);
    const commands = paletteSections(items, "", "commands", NOW).flatMap((section) => section.items.map((item) => item.key));
    expect(commands).toContain("theme-toggle");
    expect(commands).toContain("go-settings");
    const apps = paletteSections(items, "", "apps", NOW).flatMap((section) => section.items.map((item) => item.key));
    expect(apps).toEqual(expect.arrayContaining(["clip:clp_1", "studio:app_01STUDIO", "app-app_slack"]));
  });

  test("the palette wires Tab / Shift+Tab, clickable pills and keeps Esc closing", () => {
    const code = readFileSync(join(import.meta.dir, "../components/CommandPalette.tsx"), "utf8");
    expect(code).toContain('event.key === "Tab"');
    expect(code).toContain("cyclePaletteCategory(category, event.shiftKey ? -1 : 1)");
    expect(code).toContain('role="tablist"');
    expect(code).toContain("onClick={() => choosePill(id)}");
    expect(code).toContain("onCancel={(event) => { event.preventDefault(); close(); }}");
  });

  test("loaders merge what arrives and survive offline / failing / missing methods", async () => {
    const fail = () => Promise.reject(new Error("pod offline"));
    const offline: PaletteFetchDeps = { call: fail as never, callSystem: fail as never };
    const patches: unknown[] = [];
    await loadPaletteQueryData("refund", offline, new AbortController().signal, (patch) => patches.push(patch));
    await loadPaletteOpenData(offline, new AbortController().signal, (patch) => patches.push(patch));
    expect(patches).toEqual([]);

    const partial: PaletteFetchDeps = {
      call: ((method: string, input: { query?: string; key?: string }) => {
        if (method === "threads.search") return Promise.resolve({ items: [{ threadId: "thr_side", title: "Slack rollout plan", kind: "side_chat", updatedAt: iso(1) }] });
        if (method === "tasks.get") return Promise.resolve({ task: task("tsk_12", "T-12", "Refund order 4821"), breadcrumbs: [] });
        if (method === "memory.matters.search") return Promise.resolve({ matters: [matter("mtr_9", "Refunds", "Refund within 30 days")] });
        calls.push({ method, input });
        return Promise.reject(new Error("method_not_found"));
      }) as never,
      callSystem: ((method: string) => method === "studio.list" ? Promise.resolve({ items: [] }) : Promise.reject(new Error("unknown method"))) as never,
      nativeBrowser: { listHistory: async (input) => [{ url: "https://x.test/", title: input?.query ?? "recent", visitedAt: iso(1), visitCount: 1 }] },
    };
    const query: Record<string, unknown> = {};
    await loadPaletteQueryData("t-12", partial, new AbortController().signal, (patch) => Object.assign(query, patch));
    expect(Object.keys(query).sort()).toEqual(["history", "matters", "tasks", "threadHits"]);
    expect((query.tasks as Task[])[0]!.key).toBe("T-12");
    const opened: Record<string, unknown> = {};
    await loadPaletteOpenData(partial, new AbortController().signal, (patch) => Object.assign(opened, patch));
    expect(Object.keys(opened).sort()).toEqual(["recentHistory", "studioApps"]);

    // A newer keystroke aborts the older search: late answers never land.
    const abort = new AbortController();
    const late: unknown[] = [];
    const pending = loadPaletteQueryData("refund", partial, abort.signal, (patch) => late.push(patch));
    abort.abort();
    await pending;
    expect(late).toEqual([]);
  });

  test("offline: no pod data still yields a working palette from local state", () => {
    const items = buildPaletteItems(paletteSource(useHelmStore.getState()), emptyPaletteRemote(), options());
    expect(keys(paletteSections(items, "slack", "all", NOW))[0]).toBe("app-app_slack");
    expect(paletteSections(items, "", "all", NOW).length).toBeGreaterThan(0);
    expect(useHelmStore.getState().navHistory).not.toBe(EMPTY_NAV_HISTORY);
  });
});
