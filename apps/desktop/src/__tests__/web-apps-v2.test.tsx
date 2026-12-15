import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type AgentRoleTemplate, type WebApp } from "@helm/protocol";
import { BUILDER_ROLE, ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import { AppShell, handleSectionNumberShortcut } from "../components/AppShell";
import { AppsNav, PrimaryNav } from "../components/SidebarNav";
import { SILENT_HINT_DEFAULT, SILENT_HINT_SLACK, WebAppModal } from "../components/WebAppModal";
import { currentTab, isShellShortcut, WEB_APP_PRESETS } from "../lib/browser";
import { nativeNotificationOptions } from "../../electron/desktop-notifications";
import { reorderSidebarKeys, resolveSidebarItems } from "../lib/sidebar-order";
import {
  convertSlackDeepLink, formatBadgeCount, isAwayFromHome, matchWebAppForUrl, parseBadgeFromTitle, parseWebNotification,
} from "../lib/web-app-routing";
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

    // Slack channel notifications without a `#` prefix or with a workspace suffix must NOT be mislabeled as Direct Messages.
    const chanWithWorkspace = parseWebNotification(
      { id: "n4", title: "#ops-alerts (NoScrubs)", body: "Deploy finished", pageUrl: "https://app.slack.com/client/T01/C01" },
      { tabId: 8, appId: "app_slack", appName: "Slack" },
    );
    expect(chanWithWorkspace.channel).toBe("#ops-alerts");
    expect(chanWithWorkspace.isDm).toBeUndefined();
    expect(chanWithWorkspace.subtitle).toBe("Slack · #ops-alerts");

    const privateChan = parseWebNotification(
      { id: "n5", title: "New message in exec-ops (NoScrubs)", body: "Update posted", pageUrl: "https://app.slack.com/client/T01/G01PRIV999" },
      { tabId: 8, appId: "app_slack", appName: "Slack" },
    );
    expect(privateChan.channel).toBe("exec-ops");
    expect(privateChan.isDm).toBeUndefined();
    expect(privateChan.subtitle).toBe("Slack · exec-ops");

    const fromInChan = parseWebNotification(
      { id: "n6", title: "New message from Priya in #support", body: "Customer ticket", pageUrl: "https://app.slack.com/client/T01/C01" },
      { tabId: 8, appId: "app_slack", appName: "Slack" },
    );
    expect(fromInChan.sender).toBe("Priya");
    expect(fromInChan.channel).toBe("#support");
    expect(fromInChan.isDm).toBeUndefined();
    expect(fromInChan.subtitle).toBe("Slack · #support");

    const unknownTitle = parseWebNotification(
      { id: "n7", title: "NoScrubs", body: "Alice: hey team", pageUrl: "https://app.slack.com/client/T01/C01", tag: "C09ENG999" },
      { tabId: 8, appId: "app_slack", appName: "Slack" },
    );
    expect(unknownTitle.isDm).toBeUndefined();
    expect(unknownTitle.subtitle).toBe("Slack");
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

  test("Web App keeps full width (no right-edge gutter) with its header loading strip; Ask Helm moves to sidebar and native views focus on activate", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp],
      browserTabs: [tab({ tabId: 1, appId: "app_slack", loading: true })], agentDrawerOpen: false,
    });
    const viewHtml = renderToStaticMarkup(<BrowserView />);
    expect(viewHtml).not.toContain("data-ask-agent-edge");
    expect(viewHtml).toContain('data-loading-strip="true"');
    expect(viewHtml).toMatch(/data-loading-strip="true"[^>]*absolute[^>]*bottom-0/);
    expect(viewHtml).not.toMatch(/data-loading-strip="true"[^>]*shrink-0/);
    const shellHtml = renderToStaticMarkup(<AppShell />);
    expect(shellHtml).toContain("data-ask-agent-sidebar");
    expect(shellHtml).toContain("Ask Helm");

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
    expect(manager).toContain("attachToSession(this.ses)");
    const permsManager = readFileSync(join(import.meta.dir, "..", "..", "electron/permissions-manager.ts"), "utf8");
    expect(permsManager).toContain("setPermissionCheckHandler");
    expect(permsManager).toContain("setDisplayMediaRequestHandler");
    const preload = readFileSync(join(import.meta.dir, "..", "..", "electron/tab-preload.ts"), "utf8");
    expect(preload).toContain("ServiceWorkerRegistration.prototype.showNotification");
  });

  test("⌘1…⌘9 follow Web Apps first by default, then Browser/Board/Inbox/Automations, then Chat, and respect custom drag order", () => {
    renderState({
      mode: "live",
      sidebarOrder: [],
      webApps: [adminApp, slackApp], // order 1, order 0 → default: Slack (⌘1), Admin (⌘2), Browser (⌘3), Board (⌘4), Inbox (⌘5), Automations (⌘6)
      roles: [builder, orchestrator], // default orchestrator (⌘7), builder (⌘8)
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
    expect(useHelmStore.getState().section).toBe("apps");
    expect(run("7")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", agentRoleId: orchestrator.id });
    expect(run("8")).toBe(false);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", agentRoleId: orchestrator.id });
    expect(run("9")).toBe(false);

    // Drag Board to position 2 (Slack → Board → Admin → Browser → Inbox → Automations)
    const keys = resolveSidebarItems([adminApp, slackApp], []).map((item) => item.key);
    const reordered = reorderSidebarKeys(keys, "section:board", "app:app_admin");
    expect(reordered).toEqual(["app:app_slack", "section:board", "app:app_admin", "section:browser", "section:inbox", "section:apps"]);
    renderState({ sidebarOrder: reordered });
    expect(run("2")).toBe(true);
    expect(useHelmStore.getState().section).toBe("board");
    expect(run("3")).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_admin" });
  });
});

describe("Per-Web-App OS Status Bar, Live Unread Badges & Pop-Out Windows", () => {
  test("parseBadgeFromTitle and formatBadgeCount handle Slack, Gmail, large counts, dots, and ignore non-badges", () => {
    expect(parseBadgeFromTitle("(3) Slack | #ops")).toEqual({ count: 3, hasDot: false });
    expect(parseBadgeFromTitle("(142) Slack")).toEqual({ count: 142, hasDot: false });
    expect(parseBadgeFromTitle("Inbox (42) - you@gmail.com - Gmail")).toEqual({ count: 42, hasDot: false });
    expect(parseBadgeFromTitle("[7] Linear")).toEqual({ count: 7, hasDot: false });
    expect(parseBadgeFromTitle("#ops - Slack | 5 new items")).toEqual({ count: 5, hasDot: false });
    expect(parseBadgeFromTitle("* Slack | #general")).toEqual({ count: 0, hasDot: true });
    expect(parseBadgeFromTitle("! Slack")).toEqual({ count: 0, hasDot: true });
    expect(parseBadgeFromTitle("Slack | #general")).toEqual({ count: 0, hasDot: false });
    expect(parseBadgeFromTitle("Annual Report (2026)")).toEqual({ count: 0, hasDot: false });
    expect(parseBadgeFromTitle("Order #4221 - Admin")).toEqual({ count: 0, hasDot: false });

    expect(formatBadgeCount(0, false)).toBe("");
    expect(formatBadgeCount(0, true)).toBe("•");
    expect(formatBadgeCount(7, false)).toBe("7");
    expect(formatBadgeCount(142, false)).toBe("99+");
  });

  test("PrimaryNav renders live badge counts (capped at 99+), unread dots, and pop-out indicator", () => {
    renderState({
      mode: "live",
      sidebarOrder: [],
      webApps: [slackApp, adminApp],
      appBadges: { app_slack: { count: 142, hasDot: false }, app_admin: { count: 0, hasDot: true } },
      poppedOutApps: ["app_slack"],
    });
    const html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(html).toContain(">99+<");
    expect(html).toContain('aria-label="142 unread notifications"');
    expect(html).toContain('aria-label="Unread activity"');
    expect(html).toContain('aria-label="Open in separate window"');
  });

  test("WebAppModal exposes Show in status bar and Load on startup toggles without Dock shims", () => {
    renderState({ mode: "live", webAppModal: {}, webApps: [slackApp] });
    const html = renderToStaticMarkup(<WebAppModal />);
    expect(html).toContain("Show in status bar");
    expect(html).not.toContain("Show in Dock / Taskbar");
    expect(html).toContain("Load on startup (keep live in background)");
  });

  test("BrowserView shows a Focus / Dock placeholder while a Web App is popped out into a separate window", () => {
    renderState({
      mode: "live",
      section: "app",
      activeAppId: "app_slack",
      webApps: [slackApp],
      poppedOutApps: ["app_slack"],
    });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-webapp-popped-out="app_slack"');
    expect(html).toContain("Slack is open in a separate window");
    expect(html).toContain("Focus window");
    expect(html).toContain("Dock back into Helm");
  });

  test("Electron preload, tray manager, browser manager, and main wire Badging API, top status bar alerts, pop-out windows, and a single Helm Dock icon", () => {
    const preload = readFileSync(join(import.meta.dir, "..", "..", "electron/tab-preload.ts"), "utf8");
    expect(preload).toContain("setAppBadge");
    expect(preload).toContain("clearAppBadge");

    const tray = readFileSync(join(import.meta.dir, "..", "..", "electron/tray-manager.ts"), "utf8");
    expect(tray).toContain("new Tray(");
    expect(tray).toContain("setTitle(");
    expect(tray).toContain("Hide from status bar");
    expect(tray).toContain("fetchUrl");

    const manager = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(manager).toContain("new TrayManager(");
    expect(manager).toContain("electronApp.focus({ steal: true })");
    expect(manager).toContain("popOutApp(");
    expect(manager).toContain("dockApp(");
    expect(manager).toContain("handleTabBadge(");
    expect(manager).toContain("new FocusController(");
    expect(manager).toContain('this.win.webContents.on("input-event", this.onShellInput)');
    expect(manager).toContain('this.win.webContents.on("focus", this.onShellFocus)');
    expect(manager).toContain('this.win.on("focus", this.onWinFocus)');
    expect(manager).toContain('this.win.on("blur", this.onWinBlur)');
    expect(manager).not.toContain("DockManager");
    expect(manager).not.toContain("helm-dock-shim");

    const nav = readFileSync(join(import.meta.dir, "..", "components/SidebarNav.tsx"), "utf8");
    expect(nav).toContain("event.currentTarget.blur()");
    expect(nav).toContain("Show in status bar");
    expect(nav).not.toContain("Show in Dock / Taskbar");

    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/main.ts"), "utf8");
    expect(main).toContain("app.setBadgeCount(");
  });
});

describe("Silent desktop notifications & Slack template defaults", () => {
  const silentToggle = /<input[^>]*name="silentNotifications"[^>]*>/;

  test("Slack preset defaults silentNotifications on and carries setup guidance; other presets stay audible", () => {
    const slack = WEB_APP_PRESETS.find((preset) => preset.name === "Slack");
    expect(slack).toMatchObject({ url: "https://app.slack.com", silentNotifications: true });
    expect(slack?.hint).toContain("Sign in at app.slack.com");
    expect(slack?.hint).toContain("slack://");
    for (const name of ["Gmail", "GitHub", "Linear"]) {
      expect(WEB_APP_PRESETS.find((preset) => preset.name === name)?.silentNotifications).toBe(false);
    }
  });

  test("WebAppModal renders the Silence Helm notification sound toggle with the generic hint for new apps", () => {
    renderState({ mode: "live", webAppModal: {}, webApps: [] });
    const html = renderToStaticMarkup(<WebAppModal />);
    expect(html).toContain("Silence Helm notification sound");
    expect(html).toContain(SILENT_HINT_DEFAULT);
    expect(html).not.toContain("data-webapp-preset-hint");
    expect(html.match(silentToggle)?.[0]).not.toContain("checked");
  });

  test("editing a Slack app loads its saved silentNotifications state and shows the double-ding hint", () => {
    renderState({ mode: "live", webAppModal: { id: "app_slack" }, webApps: [{ ...slackApp, silentNotifications: true }] });
    const html = renderToStaticMarkup(<WebAppModal />);
    expect(html).toContain(SILENT_HINT_SLACK.replace("'", "&#x27;"));
    expect(html.match(silentToggle)?.[0]).toContain("checked");

    renderState({ webAppModal: { id: "app_admin" }, webApps: [adminApp] });
    const adminHtml = renderToStaticMarkup(<WebAppModal />);
    expect(adminHtml).toContain(SILENT_HINT_DEFAULT);
    expect(adminHtml.match(silentToggle)?.[0]).not.toContain("checked");
  });

  test("modal wires presets, saves silentNotifications, and status-bar toggles never wipe it", () => {
    const modal = readFileSync(join(import.meta.dir, "..", "components/WebAppModal.tsx"), "utf8");
    expect(modal).toContain("setSilentNotifications(!!preset.silentNotifications)");
    expect(modal).toContain("        silentNotifications,\n      });");
    const store = readFileSync(join(import.meta.dir, "..", "store/useHelmStore.ts"), "utf8");
    expect(store).toMatch(/showInTray: false,[\s\S]{0,120}silentNotifications: app\.silentNotifications/);
    const nav = readFileSync(join(import.meta.dir, "..", "components/SidebarNav.tsx"), "utf8");
    expect(nav).toContain("silentNotifications: app.silentNotifications");
  });

  test("browser-manager silences desktop notifications for apps with silentNotifications and passes silent to Electron", () => {
    const manager = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(manager).toContain("const silent = !!raw.silent || !!app?.silentNotifications;");
    const handler = manager.slice(manager.indexOf("handleTabNotification("));
    expect(handler.slice(0, handler.indexOf("onClick:"))).toMatch(/showDesktopNotification\(\{[\s\S]*\n\s+silent,\n/);
    expect(nativeNotificationOptions({ title: "Jane in #ops", silent: true }).silent).toBe(true);
    expect(nativeNotificationOptions({ title: "Jane in #ops" }).silent).toBe(false);
  });
});
