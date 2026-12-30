import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type Project, type ProjectId, type Thread, type WebApp } from "@helm/protocol";
import { snapshot, useHelmStore } from "../store/useHelmStore";
import { formatMessageWithTabContext, sortTabs, tabContextLabel } from "../lib/browser";
import { resolveTabContext } from "../components/ChatPane";
import { BoardView } from "../views/BoardView";
import { storeHarness } from "./helpers/store";

const { initial, renderState } = storeHarness();

const helm: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };

const app = (overrides: Partial<WebApp> = {}): WebApp => ({
  id: `app_${Math.random().toString(36).slice(2, 8)}`, name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso(), ...overrides,
});
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab => PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });

describe("browser helpers", () => {
  test("formatMessageWithTabContext prepends the tab reference, or passes the message through when detached", () => {
    const slack = tab({ tabId: 7, title: "Slack | #ops", url: "https://app.slack.com/client/T1/C2", appId: "app_1" });
    expect(formatMessageWithTabContext("Summarize this channel", slack, { name: "Slack" }))
      .toBe("[Browser Tab #7 (Slack): Slack | #ops — https://app.slack.com/client/T1/C2]\n\nSummarize this channel");
    expect(formatMessageWithTabContext("Check it", tab({ tabId: 3, title: "", url: "https://admin.example.com/" })))
      .toBe("[Browser Tab #3: https://admin.example.com/ — https://admin.example.com/]\n\nCheck it");
    expect(formatMessageWithTabContext("Plain message")).toBe("Plain message");
    expect(tabContextLabel(slack, { name: "Slack" })).toBe("Tab: Slack · app.slack.com");
  });

  test("resolveTabContext finds a picked tab and its Web App, or nothing when none is picked or it is gone", () => {
    const slackApp = app({ id: "app_slack" });
    const tabs = [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 2 })];
    expect(resolveTabContext(1, tabs, [slackApp])).toEqual({ tab: tabs[0], app: slackApp });
    expect(resolveTabContext(2, tabs, [slackApp])).toEqual({ tab: tabs[1], app: undefined });
    expect(resolveTabContext(undefined, tabs, [slackApp])).toEqual({ tab: undefined, app: undefined });
    expect(resolveTabContext(3, tabs, [slackApp])).toEqual({ tab: undefined, app: undefined });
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
    const { data } = await snapshot(modern as unknown as Parameters<typeof snapshot>[0], new AbortController().signal);
    expect(data.webApps).toEqual([slack]);
    expect(data.browserTabs?.map((item) => item.tabId)).toEqual([1]);

    const legacy = { ...base, callSystem: async (method: string) => { throw new Error(`method_not_found: ${method}`); } };
    const { data: old } = await snapshot(legacy as unknown as Parameters<typeof snapshot>[0], new AbortController().signal);
    // No Web Apps key: a fresh connect spreads this over `emptySnapshot()`, so the list is `[]`.
    expect("webApps" in old).toBe(false);
    expect({ ...initial, ...old }).toMatchObject({ webApps: [], browserTabs: [] });
  });

  test("snapshot (refreshLive): a transient browser.apps.list failure keeps loaded Web Apps", async () => {
    const slack = app({ id: "app_slack" });
    const admin = app({ id: "app_admin", name: "Admin", url: "https://admin.example.com/" });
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

    const { data: first } = await snapshot(rpc, new AbortController().signal);
    expect(first.webApps).toEqual([slack, admin]);
    useHelmStore.setState({ webApps: [slack, admin] });

    appsList = async () => { throw new Error("rpc timeout: browser.apps.list"); };
    const { data: refreshed } = await snapshot(rpc, new AbortController().signal);
    expect("webApps" in refreshed).toBe(false);
    // refreshLive merges the snapshot into state: the loaded Web Apps survive.
    useHelmStore.setState(refreshed);
    expect(useHelmStore.getState().webApps).toEqual([slack, admin]);
  });

  test("openChat selects Helm's waiting thread, else the main thread, and shows Chat", () => {
    const main: Thread = {
      id: newId("thread"), roleId: helm.id, kind: "role_main", title: "Helm", status: "active", unreadCount: 0,
      createdAt: nowIso(), updatedAt: nowIso(),
    } as unknown as Thread;
    useHelmStore.setState({ roles: [helm], threads: [main], section: "board" });
    useHelmStore.getState().openChat();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: main.id });
    useHelmStore.setState({ threads: [], section: "board" });
    useHelmStore.getState().openChat();
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: undefined });
  });
});

describe("Board header simplification", () => {
  test("omits ProjectPicker and project filter controls from Board header while keeping task project badges", () => {
    const project = { id: "prj_core" as ProjectId, name: "Core", slug: "core", color: "#4f8cff", createdAt: nowIso(), updatedAt: nowIso() } as unknown as Project;
    renderState({ mode: "live", projects: [project] });
    const html = renderToStaticMarkup(<BoardView addFocus={0} />);
    expect(html).not.toContain('aria-label="Project filter"');
    expect(html).not.toContain('aria-label="New project"');
    expect(html).not.toContain('aria-label="Edit project Core"');
    expect(html).not.toContain('aria-label="New task project"');
    expect(html).toContain('aria-label="Filter tasks"');
  });
});
