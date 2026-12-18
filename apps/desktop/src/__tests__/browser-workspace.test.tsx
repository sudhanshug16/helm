import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type AgentRoleTemplate, type Project, type ProjectId, type RpcInput, type RpcMethod, type Thread, type WebApp } from "@helm/protocol";
import {
  browserStreamUrl, snapshot, useHelmStore, type HelmState,
} from "../store/useHelmStore";
import {
  buildBrowserStreamUrl, formatMessageWithTabContext, isShellShortcut, modifierMask, normalizeAddress, normalizeWebAppUrl, sortTabs,
  tabContextLabel, toViewport,
} from "../lib/browser";
import { AppShell } from "../components/AppShell";
import { AgentsNav, AppsNav, BrowserTabRow, PrimaryNav, sidebarAgents } from "../components/SidebarNav";
import { AgentDrawer, resolveTabContext } from "../components/AgentDrawer";
import { BrowserView } from "../views/BrowserView";
import { BoardView } from "../views/BoardView";

const HELM_ROLE = helmAgentTemplate();

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot (the initial state object), so patch that for render tests. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

function fakeTransport(handlers: Partial<Record<string, (params: never) => unknown>>) {
  const calls: { method: string; params: unknown }[] = [];
  const handle = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`no fake for ${method}`);
    return handler(params as never);
  };
  useHelmStore.setState({
    call: ((method: RpcMethod, params: RpcInput<RpcMethod>) => handle(method, params)) as HelmState["call"],
    callSystem: ((method: string, params: unknown) => handle(method, params)) as HelmState["callSystem"],
  });
  return calls;
}

const roleOf = (template: AgentRoleTemplate, overrides: Partial<AgentRole> = {}): AgentRole =>
  ({ ...template, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso(), ...overrides });
const orchestrator = roleOf(HELM_ROLE);
const builder = roleOf(HELM_ROLE);
const temp = roleOf(helmAgentTemplate(), { name: "Scratch helper", slug: "scratch", kind: "ephemeral" } as Partial<AgentRole>);

const app = (overrides: Partial<WebApp> = {}): WebApp => ({
  id: `app_${Math.random().toString(36).slice(2, 8)}`, name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso(), ...overrides,
});
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab => PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });

describe("browser helpers", () => {
  test("buildBrowserStreamUrl maps http → ws and https → wss with an optional token", () => {
    expect(buildBrowserStreamUrl("http://127.0.0.1:4242")).toBe("ws://127.0.0.1:4242/api/browser/stream");
    expect(buildBrowserStreamUrl("https://pod.tail1234.ts.net")).toBe("wss://pod.tail1234.ts.net/api/browser/stream");
    expect(buildBrowserStreamUrl("https://pod.tail1234.ts.net/", "a b&c=d")).toBe("wss://pod.tail1234.ts.net/api/browser/stream?token=a%20b%26c%3Dd");
    expect(buildBrowserStreamUrl("http://100.64.0.2:4242", "")).toBe("ws://100.64.0.2:4242/api/browser/stream");
  });

  test("browserStreamUrl uses the connected pod's saved token", () => {
    const origin = "http://100.64.0.9:4242";
    const podConfig = { ...initial.podConfig, pods: [{ baseUrl: origin, token: "secret-token" }] } as HelmState["podConfig"];
    expect(browserStreamUrl({ origin, podConfig })).toBe("ws://100.64.0.9:4242/api/browser/stream?token=secret-token");
  });

  test("formatMessageWithTabContext prepends the tab reference, or passes the message through when detached", () => {
    const slack = tab({ tabId: 7, title: "Slack | #ops", url: "https://app.slack.com/client/T1/C2", appId: "app_1" });
    expect(formatMessageWithTabContext("Summarize this channel", slack, { name: "Slack" }))
      .toBe("[Browser Tab #7 (Slack): Slack | #ops — https://app.slack.com/client/T1/C2]\n\nSummarize this channel");
    expect(formatMessageWithTabContext("Check it", tab({ tabId: 3, title: "", url: "https://admin.example.com/" })))
      .toBe("[Browser Tab #3: https://admin.example.com/ — https://admin.example.com/]\n\nCheck it");
    expect(formatMessageWithTabContext("Plain message")).toBe("Plain message");
    expect(tabContextLabel(slack, { name: "Slack" })).toBe("Tab: Slack · app.slack.com");
  });

  test("resolveTabContext follows the on-screen tab, a picked tab, or nothing when detached", () => {
    const slackApp = app({ id: "app_slack" });
    const tabs = [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 2 })];
    expect(resolveTabContext(undefined, 1, tabs, [slackApp])).toEqual({ tab: tabs[0], app: slackApp });
    expect(resolveTabContext(2, 1, tabs, [slackApp])).toEqual({ tab: tabs[1], app: undefined });
    expect(resolveTabContext(null, 1, tabs, [slackApp])).toEqual({ tab: undefined, app: undefined });
  });

  test("address bar and Web App URLs auto-prefix https, non-URLs search Google", () => {
    expect(normalizeWebAppUrl("admin.example.com")).toBe("https://admin.example.com/");
    expect(normalizeWebAppUrl("http://localhost:3000/x")).toBe("http://localhost:3000/x");
    expect(normalizeWebAppUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeWebAppUrl("  ")).toBeUndefined();
    expect(normalizeAddress("github.com/helm")).toBe("https://github.com/helm");
    expect(normalizeAddress("localhost:5173")).toBe("https://localhost:5173/");
    expect(normalizeAddress("https://linear.app")).toBe("https://linear.app");
    expect(normalizeAddress("helm pod browser")).toBe("https://www.google.com/search?q=helm%20pod%20browser");
  });

  test("input mapping: modifier bitmask, shell shortcuts pass through, pointer → viewport", () => {
    expect(modifierMask({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
    expect(modifierMask({ altKey: false, ctrlKey: false, metaKey: true, shiftKey: true })).toBe(12);
    for (const key of ["p", "j", ",", "1"]) expect(isShellShortcut({ key, metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isShellShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false })).toBe(false);
    expect(isShellShortcut({ key: "a", metaKey: true, ctrlKey: false, altKey: false })).toBe(false);
    expect(isShellShortcut({ key: "p", metaKey: false, ctrlKey: false, altKey: false })).toBe(false);
    const rect = { left: 100, top: 50, width: 640, height: 400 };
    expect(toViewport(420, 250, rect, { width: 1280, height: 800 })).toEqual({ x: 640, y: 400 });
    expect(toViewport(0, 0, rect, { width: 1280, height: 800 })).toEqual({ x: 0, y: 0 });
  });

  test("sortTabs puts pinned tabs first and keeps order otherwise", () => {
    const tabs = [tab({ tabId: 1 }), tab({ tabId: 2, pinned: true }), tab({ tabId: 3 }), tab({ tabId: 4, pinned: true })];
    expect(sortTabs(tabs).map((item) => item.tabId)).toEqual([2, 4, 1, 3]);
  });
});

describe("store actions", () => {
  test("snapshot hydrates Web Apps and browser tabs, and older pods without them still connect", async () => {
    const slack = app();
    const base = {
      call: async (method: string) => {
        if (method === "tasks.list") return { items: [] };
        if (method === "agents.list") return { roles: [] };
        throw new Error(`unavailable: ${method}`);
      },
    };
    const modern = { ...base, callSystem: async (method: string) => {
      if (method === "browser.apps.list") return { apps: [slack] };
      if (method === "browser.tabs.list") return { tabs: [tab({ tabId: 1 })], available: true, running: true, engine: "chromium" };
      throw new Error(`unavailable: ${method}`);
    } };
    const data = await snapshot(modern as unknown as Parameters<typeof snapshot>[0], new AbortController().signal);
    expect(data.webApps).toEqual([slack]);
    expect(data.browserTabs?.map((item) => item.tabId)).toEqual([1]);
    expect(data).toMatchObject({ browserAvailable: true, browserEngine: "chromium" });

    const legacy = { ...base, callSystem: async (method: string) => { throw new Error(`method_not_found: ${method}`); } };
    const old = await snapshot(legacy as unknown as Parameters<typeof snapshot>[0], new AbortController().signal);
    // No Web Apps key: a fresh connect spreads this over `emptySnapshot()`, so the list is `[]`.
    expect("webApps" in old).toBe(false);
    expect({ ...initial, ...old }.webApps).toEqual([]);
    expect(old).toMatchObject({ browserTabs: [], browserAvailable: false });
  });

  test("snapshot (refreshLive): a transient browser.apps.list failure keeps loaded Web Apps and never wipes native ones", async () => {
    const slack = app({ id: "app_slack" });
    const admin = app({ id: "app_admin", name: "Admin", url: "https://admin.example.com/" });
    const nativeSets: (readonly WebApp[])[] = [];
    const native = { listTabs: async () => [], setWebApps: (apps: readonly WebApp[]) => { nativeSets.push(apps); } } as unknown as NonNullable<HelmState["nativeBrowser"]>;
    let appsList: () => Promise<{ apps: WebApp[] }> = async () => ({ apps: [slack, admin] });
    const rpc = {
      call: async (method: string) => {
        if (method === "tasks.list") return { items: [] };
        if (method === "agents.list") return { roles: [] };
        throw new Error(`unavailable: ${method}`);
      },
      callSystem: async (method: string) => {
        if (method === "browser.apps.list") return appsList();
        throw new Error(`unavailable: ${method}`);
      },
    } as unknown as Parameters<typeof snapshot>[0];

    const first = await snapshot(rpc, new AbortController().signal, native, { syncWebApps: true });
    expect(first.webApps).toEqual([slack, admin]);
    expect(nativeSets).toEqual([[slack, admin]]);
    useHelmStore.setState({ webApps: [slack, admin] });

    appsList = async () => { throw new Error("rpc timeout: browser.apps.list"); };
    const refreshed = await snapshot(rpc, new AbortController().signal, native, { syncWebApps: true });
    expect("webApps" in refreshed).toBe(false);
    expect(nativeSets).toEqual([[slack, admin]]); // no `setWebApps([])`
    // refreshLive merges the snapshot into state: the loaded Web Apps survive.
    useHelmStore.setState(refreshed);
    expect(useHelmStore.getState().webApps).toEqual([slack, admin]);
  });

  test("refreshBrowserState keeps Web Apps (store and native) when browser.apps.list fails transiently", async () => {
    const slack = app({ id: "app_slack" });
    const nativeSets: (readonly WebApp[])[] = [];
    const native = { listTabs: async () => [tab({ tabId: 4 })], setWebApps: (apps: readonly WebApp[]) => { nativeSets.push(apps); } } as unknown as NonNullable<HelmState["nativeBrowser"]>;
    useHelmStore.setState({ webApps: [slack], nativeBrowser: native });
    let fail = true;
    fakeTransport({
      "browser.apps.list": () => {
        if (fail) throw new Error("rpc timeout: browser.apps.list");
        return { apps: [] };
      },
    });

    await useHelmStore.getState().refreshBrowserState();
    expect(useHelmStore.getState().webApps).toEqual([slack]);
    expect(useHelmStore.getState().browserTabs.map((item) => item.tabId)).toEqual([4]);
    expect(nativeSets).toEqual([]);

    // A successful (even empty) answer is authoritative.
    fail = false;
    await useHelmStore.getState().refreshBrowserState();
    expect(useHelmStore.getState().webApps).toEqual([]);
    expect(nativeSets).toEqual([[]]);
  });

  test("upsertWebApp / deleteWebApp call browser.apps.* and replace the list", async () => {
    const slack = app({ id: "app_slack" });
    const calls = fakeTransport({
      "browser.apps.upsert": () => ({ app: slack, apps: [slack] }),
      "browser.apps.delete": () => ({ ok: true, apps: [] }),
    });
    const saved = await useHelmStore.getState().upsertWebApp({ name: "Slack", url: "https://app.slack.com/" });
    expect(saved).toEqual(slack);
    expect(calls[0]).toEqual({ method: "browser.apps.upsert", params: { app: { name: "Slack", url: "https://app.slack.com/" } } });
    expect(useHelmStore.getState().webApps).toEqual([slack]);

    useHelmStore.getState().openWebApp("app_slack");
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    await useHelmStore.getState().deleteWebApp("app_slack");
    expect(calls[1]).toEqual({ method: "browser.apps.delete", params: { id: "app_slack" } });
    expect(useHelmStore.getState()).toMatchObject({ webApps: [], section: "browser", activeAppId: undefined });
  });

  test("openBrowserTab / updateBrowserTab / navigateBrowserTab / closeBrowserTab call browser.tabs.*", async () => {
    const first = tab({ tabId: 1 });
    const second = tab({ tabId: 2, url: "https://linear.app/" });
    const calls = fakeTransport({
      "browser.tabs.open": () => ({ tab: second, tabs: [first, second] }),
      "browser.tabs.update": () => ({ tab: { ...second, pinned: true }, tabs: [first, { ...second, pinned: true }] }),
      "browser.tabs.navigate": () => ({ tab: { ...second, pinned: true, url: "https://github.com/" } }),
      "browser.tabs.close": () => ({ ok: true, tabs: [first] }),
    });
    const store = useHelmStore.getState();
    await store.openBrowserTab({ url: "https://linear.app/", activate: true });
    expect(calls[0]).toEqual({ method: "browser.tabs.open", params: { url: "https://linear.app/", activate: true } });
    expect(useHelmStore.getState()).toMatchObject({ activeBrowserTabId: 2, browserAvailable: true });
    expect(useHelmStore.getState().browserTabs.map((item) => item.tabId)).toEqual([1, 2]);

    await store.updateBrowserTab({ tabId: 2, pinned: true });
    expect(calls[1]).toEqual({ method: "browser.tabs.update", params: { tabId: 2, pinned: true } });
    expect(useHelmStore.getState().browserTabs.find((item) => item.tabId === 2)?.pinned).toBe(true);

    await store.navigateBrowserTab({ tabId: 2, url: "https://github.com/" });
    expect(calls[2]).toEqual({ method: "browser.tabs.navigate", params: { tabId: 2, url: "https://github.com/" } });
    expect(useHelmStore.getState().browserTabs.find((item) => item.tabId === 2)?.url).toBe("https://github.com/");

    await store.closeBrowserTab(2);
    expect(calls[3]).toEqual({ method: "browser.tabs.close", params: { tabId: 2 } });
    expect(useHelmStore.getState()).toMatchObject({ activeBrowserTabId: 1 });
    expect(useHelmStore.getState().browserTabs.map((item) => item.tabId)).toEqual([1]);
  });

  test("opening a Web App's tab does not steal the Browser's active tab", async () => {
    fakeTransport({ "browser.tabs.open": () => ({ tab: tab({ tabId: 9, appId: "app_slack" }), tabs: [tab({ tabId: 9, appId: "app_slack" })] }) });
    useHelmStore.setState({ activeBrowserTabId: 4 });
    await useHelmStore.getState().openBrowserTab({ appId: "app_slack", activate: true });
    expect(useHelmStore.getState().activeBrowserTabId).toBe(4);
  });

  test("openChat selects Helm's waiting thread, else the main thread, and shows Chat", () => {
    const main: Thread = {
      id: newId("thread"), roleId: builder.id, kind: "role_main", title: "Helm", status: "active", unreadCount: 0,
      createdAt: nowIso(), updatedAt: nowIso(),
    } as unknown as Thread;
    useHelmStore.setState({ roles: [builder], threads: [main], section: "browser" });
    useHelmStore.getState().openChat();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: main.id });
    useHelmStore.setState({ threads: [], section: "browser" });
    useHelmStore.getState().openChat();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: undefined });
  });

  test("openBrowser, agent drawer toggles, and stream meta frames", () => {
    const store = useHelmStore.getState();
    expect(store.section).toBe("board");
    store.openBrowser(3);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 3 });
    store.openBrowser();
    expect(useHelmStore.getState().activeBrowserTabId).toBe(3);
    expect(useHelmStore.getState().agentDrawerOpen).toBe(false);
    store.toggleAgentDrawer();
    expect(useHelmStore.getState().agentDrawerOpen).toBe(true);
    store.toggleAgentDrawer(false);
    expect(useHelmStore.getState().agentDrawerOpen).toBe(false);
    store.receiveBrowserTab(tab({ tabId: 3, title: "Loading", loading: true }));
    store.receiveBrowserTab(tab({ tabId: 3, title: "Ready" }));
    expect(useHelmStore.getState().browserTabs).toHaveLength(1);
    expect(useHelmStore.getState().browserTabs[0]?.title).toBe("Ready");
    store.dropBrowserTab(3);
    expect(useHelmStore.getState().browserTabs).toEqual([]);
  });
});

describe("sidebar layout", () => {
  const live = (patch: Partial<HelmState> = {}) => renderState({ mode: "live", roles: [builder, temp, orchestrator], defaultRoleId: orchestrator.id, ...patch });

  test("Web Apps lead by default, then Browser, Board and Apps, Chat and Projects; Memory sits beside Settings", () => {
    live({ webApps: [app({ name: "Slack" }), app({ name: "Admin", url: "https://admin.example.com/", order: 1 })], sidebarOrder: [] });
    const html = renderToStaticMarkup(<AppShell />);
    const at = (needle: string) => {
      const index = html.indexOf(needle);
      expect({ needle, found: index >= 0 }).toEqual({ needle, found: true });
      return index;
    };
    const order = [">Slack<", ">Admin<", ">Browser<", ">Board<", ">Apps<", 'aria-label="Chat and projects"', ">Quiet Time<", ">Memory<", ">Settings<"].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain(">Projects<");
    expect(html).toContain('title="Browser  ');
    // Board keeps its project controls in its own header.
    expect(html).toContain('aria-label="Project filter"');
  });

  test("Chat hides permanent and temporary roles", () => {
    live();
    const html = renderToStaticMarkup(<AgentsNav onCreate={() => {}} />);
    expect(html).toContain(">Chat<");
    expect(html).not.toContain("New agent");
    expect(html).not.toContain("data-temp");
    for (const role of [builder, temp, orchestrator]) expect(html).not.toContain(`>${role.name}<`);
    expect(sidebarAgents([temp, builder, orchestrator], orchestrator.id).map((role) => role.id)).toEqual([orchestrator.id, builder.id, temp.id]);
  });

  test("Sites section shows sites (blue dot only when an agent is active), or a one-line add action when empty", () => {
    live();
    expect(renderToStaticMarkup(<AppsNav />)).toContain("Add site (Slack, Admin, Gmail…)");
    const slack = app({ id: "app_slack" });
    live({ webApps: [slack], browserTabs: [tab({ tabId: 1, appId: "app_slack" })], section: "app", activeAppId: "app_slack" });
    const idleHtml = renderToStaticMarkup(<AppsNav />);
    expect(idleHtml).toContain(">Slack<");
    expect(idleHtml).toContain('aria-current="page"');
    expect(idleHtml).not.toContain("bg-ok");
    expect(idleHtml).toContain('aria-label="New tab in Slack"');
    expect(idleHtml).not.toContain("Add site (Slack");

    live({ webApps: [slack], browserTabs: [tab({ tabId: 1, appId: "app_slack", agentActive: true })], section: "app", activeAppId: "app_slack" });
    expect(renderToStaticMarkup(<AppsNav />)).toContain('aria-label="An agent is using this site"');
  });
});

describe("Board header projects", () => {
  test("renders the project selector, New Project, and edit for the active project", () => {
    const project = { id: "prj_core" as ProjectId, name: "Core", slug: "core", color: "#4f8cff", createdAt: nowIso(), updatedAt: nowIso() } as unknown as Project;
    renderState({ mode: "live", projects: [project], activeProjectId: null });
    let html = renderToStaticMarkup(<BoardView addFocus={0} />);
    expect(html).toContain('aria-label="Project filter"');
    expect(html).toContain('aria-label="New project"');
    expect(html).not.toContain('aria-label="Edit project Core"');
    renderState({ activeProjectId: project.id });
    html = renderToStaticMarkup(<BoardView addFocus={0} />);
    expect(html).toContain('aria-label="Edit project Core"');
  });
});

describe("BrowserView", () => {
  test("Browser chrome: no top tab strip (tabs live in the sidebar), address bar, takeover and Ask Agent", () => {
    renderState({
      mode: "live", section: "browser", activeBrowserTabId: 3,
      browserTabs: [tab({ tabId: 3, title: "Docs" }), tab({ tabId: 5, title: "Pinned mail", pinned: true }), tab({ tabId: 8, title: "Slack", appId: "app_slack" })],
    });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain("data-tab-id");
    // The Address Bar row is now the draggable top chrome, clearing the custom window controls.
    expect(html).toMatch(/<header data-drag-region="true" data-browser-chrome="true" class="[^"]*h-\[52px\][^"]*pr-\[calc\(0\.75rem\+var\(--wc-pad,0px\)\)\]/);
    expect(html).toContain('aria-label="Address"');
    expect(html).toContain("Take over");

    // Pinned first, then regular tabs, nested under Browser in the sidebar; Web App tabs stay under their app.
    const nav = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    const browserGroup = nav.slice(nav.indexOf('aria-label="Browser tabs"'));
    expect(browserGroup.indexOf('data-browser-tab="5"')).toBeGreaterThan(-1);
    expect(browserGroup.indexOf('data-browser-tab="5"')).toBeLessThan(browserGroup.indexOf('data-browser-tab="3"'));
    expect(nav).not.toContain('data-browser-tab="8"');
    expect(html).not.toContain("Ask Agent");
    expect(html).not.toContain('aria-label="Agent drawer"');
    expect(html).toContain("data-browser-canvas");
  });

  test("empty Browser shows the start page with Web App quick links", () => {
    renderState({ mode: "live", section: "browser", webApps: [app({ name: "Gmail", url: "https://mail.google.com/" })] });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain("Open a tab on");
    expect(html).toContain("Gmail"); // quick link
    expect(html).toContain('aria-label="Open URL"');
  });

  test("Web App mode has browser chrome (Address Bar, no title header); the drawer docks when open", () => {
    const slack = app({ id: "app_slack" });
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slack], roles: [orchestrator], defaultRoleId: orchestrator.id,
      browserTabs: [tab({ tabId: 8, title: "Slack | #ops", url: "https://app.slack.com/client", appId: "app_slack", agentActive: true })],
      agentDrawerOpen: true,
    });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-webapp-mode="app_slack"');
    expect(html).toContain('data-webapp-chrome="app_slack"');
    expect(html).toContain('aria-label="Address"');
    expect(html).not.toContain(">Slack</h1>");
    expect(html).not.toContain('aria-label="Edit site"');
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain("Agent is controlling this tab");
    expect(html).toContain('aria-label="Agent drawer"');
    expect(html).toContain("Tab: Slack · app.slack.com");
    expect(html).toContain('aria-label="Open full view"');
  });

  test("paused tabs offer Resume agent", () => {
    renderState({ mode: "live", section: "browser", browserTabs: [tab({ tabId: 1, paused: true, agentActive: true })] });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain("Paused for human control — sign in or click freely");
    expect(html).toContain("Resume agent");
  });

  test("sidebar Browser tab rows: pinned indicator, hover close on regular tabs only", () => {
    const regular = renderToStaticMarkup(<BrowserTabRow tab={tab({ tabId: 1, title: "One" })} active
      onSelect={() => {}} onClose={() => {}} onToggleMute={() => {}} onContext={() => {}} />);
    expect(regular).toContain('aria-label="Close One"');
    expect(regular).toContain('aria-current="page"');
    const pinned = renderToStaticMarkup(<BrowserTabRow tab={tab({ tabId: 2, title: "Two", pinned: true })} active={false}
      onSelect={() => {}} onClose={() => {}} onToggleMute={() => {}} onContext={() => {}} />);
    expect(pinned).toContain('aria-label="Pinned"');
    expect(pinned).toContain('data-pinned="true"');
    expect(pinned).not.toContain('aria-label="Close Two"');
  });

  test("AgentDrawer talks to Helm, the one agent: no agent switcher", () => {
    renderState({ mode: "live", roles: [{ ...builder, name: "Legacy Builder" }], defaultRoleId: builder.id });
    const html = renderToStaticMarkup(<AgentDrawer />);
    expect(html).toContain("data-helm-title");
    expect(html).not.toContain("data-agent-switcher");
    expect(html).not.toContain('role="listbox"');
    expect(html).not.toContain("<select");
    expect(html).toContain("Ask Helm");
    expect(html).not.toContain("Legacy Builder");
  });
});

describe("source guards", () => {
  test("the stream canvas avoids idle animations and forwards paste", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/BrowserCanvas.tsx"), "utf8");
    expect(source).not.toMatch(/animate-(pulse|ping)/);
    expect(source).toContain('{ type: "paste", text }');
    expect(source).toContain("bitmap.close()");
    expect(source).toContain("{ passive: false }");
  });
});
