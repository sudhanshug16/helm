import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BUILDER_ROLE, newId, nowIso, ORCHESTRATOR_ROLE, PodBrowserTab, type AgentId, type AgentRole, type AgentRoleTemplate, type WebApp,
} from "@helm/protocol";
import { AppShell, handleSectionNumberShortcut } from "../components/AppShell";
import { AppsNav, PrimaryNav } from "../components/SidebarNav";
import { currentTab, isShellShortcut } from "../lib/browser";
import { reorderSidebarKeys, resolveSidebarItems } from "../lib/sidebar-order";
import { convertSlackDeepLink, isAwayFromHome, matchWebAppForUrl, parseWebNotification } from "../lib/web-app-routing";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const roleOf = (template: AgentRoleTemplate): AgentRole => ({ ...template, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() });
const orchestrator = roleOf(ORCHESTRATOR_ROLE);
const builder = roleOf(BUILDER_ROLE);
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://app.slack.com/", title: "Slack", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const adminApp: WebApp = {
  id: "app_admin", name: "NoScrubs Admin", url: "https://admin.noscrubs.com/",
  urlPatterns: ["^https://ops\\.noscrubs\\.com/"], order: 1, createdAt: nowIso(),
};

describe("Slack deep links & URL-to-App routing", () => {
  test("converts slack:// deep links into navigable app.slack.com URLs", () => {
    expect(convertSlackDeepLink("slack://channel?team=T123&id=C456")).toBe("https://app.slack.com/client/T123/C456");
    expect(convertSlackDeepLink("slack://channel?team=T123&id=C456&message=1700000000.123456")).toBe("https://app.slack.com/archives/C456/p1700000000123456");
    expect(convertSlackDeepLink("slack://channel?team=T123&id=C456&message=1700000000.123456&thread_ts=1700000000.000100"))
      .toBe("https://app.slack.com/archives/C456/p1700000000123456?thread_ts=1700000000.000100&cid=C456");
    expect(convertSlackDeepLink("slack://user?team=T123&id=U789")).toBe("https://app.slack.com/client/T123/U789");
    expect(convertSlackDeepLink("slack://open?team=T123")).toBe("https://app.slack.com/client/T123");
    expect(convertSlackDeepLink("https://example.com/")).toBeUndefined();
  });

  test("routes links by regex urlPatterns, Slack domain/scheme, or same origin", () => {
    const apps = [slackApp, adminApp];
    // Same-origin automatic match (e.g. NoScrubs Admin link clicked inside Slack)
    expect(matchWebAppForUrl("https://admin.noscrubs.com/orders/987", apps)).toEqual({
      appId: "app_admin", url: "https://admin.noscrubs.com/orders/987",
    });
    // Explicit regex urlPatterns match
    expect(matchWebAppForUrl("https://ops.noscrubs.com/batches/12", apps)).toEqual({
      appId: "app_admin", url: "https://ops.noscrubs.com/batches/12",
    });
    // Slack deep link & workspace subdomain automatically match Slack app
    expect(matchWebAppForUrl("slack://channel?team=T1&id=C2", apps)).toEqual({
      appId: "app_slack", url: "https://app.slack.com/client/T1/C2",
    });
    expect(matchWebAppForUrl("https://noscrubsgroup.slack.com/archives/C2/p1234", apps)).toEqual({
      appId: "app_slack", url: "https://noscrubsgroup.slack.com/archives/C2/p1234",
    });
    // Unmatched external URL returns undefined (opens in Browser)
    expect(matchWebAppForUrl("https://github.com/noscrubs-dev/noscrubs/pull/5022", apps)).toBeUndefined();
    // Invalid regex never throws
    const broken: WebApp = { ...adminApp, urlPatterns: ["[invalid("] };
    expect(matchWebAppForUrl("https://admin.noscrubs.com/x", [broken])).toEqual({ appId: "app_admin", url: "https://admin.noscrubs.com/x" });
  });

  test("isAwayFromHome detects navigation away from the app's home URL", () => {
    expect(isAwayFromHome("https://admin.noscrubs.com", "https://admin.noscrubs.com/")).toBe(false);
    expect(isAwayFromHome("https://admin.noscrubs.com/orders/42", "https://admin.noscrubs.com/")).toBe(true);
    expect(isAwayFromHome("https://admin.noscrubs.com/?tab=2", "https://admin.noscrubs.com/")).toBe(true);
    expect(isAwayFromHome("https://other.example.com/", "https://admin.noscrubs.com/")).toBe(true);
  });
});

describe("Web Notification parser (Slack + generic)", () => {
  test("parses Slack channel notifications, mentions, DMs, and deep links", () => {
    const chan = parseWebNotification(
      {
        id: "n1",
        title: "Jane Doe in #engineering",
        body: "Hey @you can we ship this?",
        pageUrl: "https://app.slack.com/client/T01ABC/C01MAIN",
        data: { channel: "C09ENG999", ts: "1700000000.123456" },
      },
      { tabId: 8, appId: "app_slack", appName: "Slack", receivedAt: "2026-12-09T10:00:00.000Z" },
    );
    expect(chan).toMatchObject({
      source: "slack",
      sender: "Jane Doe",
      channel: "#engineering",
      subtitle: "Slack · #engineering",
      deepLink: "https://app.slack.com/archives/C09ENG999/p1700000000123456",
    });

    const dm = parseWebNotification(
      {
        id: "n2",
        title: "New message from Alex",
        body: "Alex mentioned you in a thread",
        pageUrl: "https://app.slack.com/client/T01ABC/D01DM9999",
        tag: "D01DM9999",
      },
      { tabId: 8, appId: "app_slack", appName: "Slack" },
    );
    expect(dm).toMatchObject({
      source: "slack",
      sender: "Alex",
      isDm: true,
      isMention: true,
      subtitle: "Slack · Direct message",
      deepLink: "https://app.slack.com/client/T01ABC/D01DM9999",
    });

    const generic = parseWebNotification(
      { id: "n3", title: "Order ready", body: "#4221", pageUrl: "https://admin.noscrubs.com/orders" },
      { tabId: 9, appId: "app_admin", appName: "NoScrubs Admin" },
    );
    expect(generic).toMatchObject({ source: "web", title: "Order ready", subtitle: "NoScrubs Admin", body: "#4221" });
  });
});

describe("Sidebar vertical sub-tabs, context menu, and unread badges", () => {
  test("renders app main tab without an inline revert icon (kept in right-click menu), unread badge, and indented vertical sub-tabs", () => {
    renderState({
      mode: "live",
      section: "app",
      activeAppId: "app_slack",
      activeAppTabs: { app_slack: 2 },
      appUnread: { app_admin: 3 },
      webApps: [slackApp, adminApp],
      browserTabs: [
        tab({ tabId: 1, appId: "app_slack", url: "https://app.slack.com/client/T1/C1", title: "Slack | #general" }),
        tab({ tabId: 2, appId: "app_slack", url: "https://app.slack.com/client/T1/C2", title: "Slack | #ops" }),
        tab({ tabId: 3, appId: "app_admin", url: "https://admin.noscrubs.com/", title: "Admin" }),
      ],
    });
    const html = renderToStaticMarkup(<AppsNav />);
    expect(html).not.toContain('aria-label="Revert Slack to home URL"');
    expect(html).not.toContain('aria-label="Revert NoScrubs Admin to home URL"');
    expect(html).toContain('data-app-subtab="2"');
    expect(html).toContain("Slack | #ops");
    expect(html).toContain('aria-label="Close Slack | #ops"');
    expect(html).toContain('aria-label="3 unread notifications"');

    const navSource = readFileSync(join(import.meta.dir, "..", "components/SidebarNav.tsx"), "utf8");
    expect(navSource).toContain("Revert to home URL");

    // currentTab follows the selected sub-tab in app mode
    const active = currentTab({
      section: "app",
      activeAppId: "app_slack",
      activeAppTabs: { app_slack: 2 },
      browserTabs: useHelmStore.getState().browserTabs,
    });
    expect(active?.tabId).toBe(2);
  });

  test("opening a Web App clears its unread notification badge", () => {
    renderState({ mode: "live", webApps: [slackApp], appUnread: { app_slack: 4 } });
    useHelmStore.getState().openWebApp("app_slack");
    expect(useHelmStore.getState().appUnread.app_slack).toBeUndefined();
    expect(useHelmStore.getState().section).toBe("app");
  });

  test("frameless Web App reclaims full width (no right-edge gutter); Ask Agent moves to sidebar and native views focus on activate", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp],
      browserTabs: [tab({ tabId: 1, appId: "app_slack", loading: true })], agentDrawerOpen: false,
    });
    const viewHtml = renderToStaticMarkup(<BrowserView />);
    expect(viewHtml).not.toContain("data-ask-agent-edge");
    expect(viewHtml).toContain('data-loading-strip="true"');
    expect(viewHtml).toContain("h-[3px]");
    const shellHtml = renderToStaticMarkup(<AppShell />);
    expect(shellHtml).toContain("data-ask-agent-sidebar");
    expect(shellHtml).toContain("Ask Agent");

    const navHtml = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(navHtml).toContain("lucide-loader-circle animate-spin");
    expect(navHtml).toContain('draggable="true"');

    const manager = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(manager).toContain("tab.view.webContents.focus()");
  });
});

describe("Shortcuts: ⌘P Command Palette & hierarchical ⌘1…⌘9 with custom sidebar order", () => {
  test("⌘P reaches Helm shell while ⌘K stays free for Slack and other Web Apps", () => {
    expect(isShellShortcut({ key: "p", metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isShellShortcut({ key: "k", metaKey: true, ctrlKey: false, altKey: false })).toBe(false);
    const manager = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(manager).toContain("const SHELL_SHORTCUT = /^[pj,1-9]$/i;");
    expect(manager).toContain("setPermissionCheckHandler");
    const preload = readFileSync(join(import.meta.dir, "..", "..", "electron/tab-preload.ts"), "utf8");
    expect(preload).toContain("ServiceWorkerRegistration.prototype.showNotification");
  });

  test("⌘1…⌘9 follow Web Apps first by default, then Browser/Board/Inbox, then Agents, and respect custom drag order", () => {
    renderState({
      mode: "live",
      sidebarOrder: [],
      webApps: [adminApp, slackApp], // order 1, order 0 → default: Slack (⌘1), Admin (⌘2), Browser (⌘3), Board (⌘4), Inbox (⌘5)
      roles: [builder, orchestrator], // default orchestrator (⌘6), builder (⌘7)
      defaultRoleId: orchestrator.id,
      threads: [],
    });
    const run = (key: string) => handleSectionNumberShortcut(key, useHelmStore.getState());

    expect(run("1")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    expect(run("2")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_admin" });
    expect(run("3")).toBe(true);
    expect(useHelmStore.getState().section).toBe("browser");
    expect(run("4")).toBe(true);
    expect(useHelmStore.getState().section).toBe("board");
    expect(run("5")).toBe(true);
    expect(useHelmStore.getState().section).toBe("inbox");
    expect(run("6")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", agentRoleId: orchestrator.id });
    expect(run("7")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", agentRoleId: builder.id });
    expect(run("8")).toBe(false);

    // Drag Board to position 2 (Slack → Board → Admin → Browser → Inbox)
    const keys = resolveSidebarItems([adminApp, slackApp], []).map((item) => item.key);
    const reordered = reorderSidebarKeys(keys, "section:board", "app:app_admin");
    expect(reordered).toEqual(["app:app_slack", "section:board", "app:app_admin", "section:browser", "section:inbox"]);
    renderState({ sidebarOrder: reordered });
    expect(run("2")).toBe(true);
    expect(useHelmStore.getState().section).toBe("board");
    expect(run("3")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_admin" });
  });
});
