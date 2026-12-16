import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type AgentRoleTemplate, type SecretRequest, type Thread, type ThreadId, type ThreadMessage, type WebApp, helmAgentTemplate } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { composerKeyAction } from "../components/ui";
import { currentTab, formatMessageWithTabContext, isShellShortcut, parseMessageTabContext } from "../lib/browser";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import { Toast, toastPlacement } from "../components/AppShell";
import { AgentDrawer, clampDrawerWidth, DRAWER_DEFAULT_WIDTH, HelmDrawerTitle } from "../components/AgentDrawer";
import { MessageRow } from "../components/ThreadMessages";
import { BrowserView, LoadingStrip } from "../views/BrowserView";
import { BrowserTabRow } from "../components/SidebarNav";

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

const roleOf = (template: AgentRoleTemplate): AgentRole => ({ ...template, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() });
const orchestrator = roleOf(HELM_ROLE);
const builder = roleOf(HELM_ROLE);
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab => PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://noscrubsgroup.slack.com/", order: 0, createdAt: nowIso() };
const fakeNative = { setBounds() {}, openDevTools: async () => {} } as unknown as DesktopBrowserApi;

describe("message tab context", () => {
  test("parseMessageTabContext round-trips formatMessageWithTabContext with an app name", () => {
    const slack = tab({ tabId: 7, title: "Slack | #ops — weekly", url: "https://app.slack.com/client/T1/C2", appId: "app_1" });
    const parsed = parseMessageTabContext(formatMessageWithTabContext("Summarize this channel\n\nand list owners", slack, { name: "Slack" }));
    expect(parsed).toEqual({
      tabRef: { tabId: 7, label: "Slack", url: "https://app.slack.com/client/T1/C2", appName: "Slack" },
      body: "Summarize this channel\n\nand list owners",
    });
  });

  test("parseMessageTabContext round-trips without an app name, labelling with the title", () => {
    const parsed = parseMessageTabContext(formatMessageWithTabContext("Check it", tab({ tabId: 3, title: "Admin — Users", url: "https://admin.example.com/u" })));
    expect(parsed).toEqual({ tabRef: { tabId: 3, label: "Admin — Users", url: "https://admin.example.com/u" }, body: "Check it" });
  });

  test("plain messages (and look-alikes not at the start) are untouched", () => {
    expect(parseMessageTabContext("hello")).toEqual({ body: "hello" });
    const quoted = "See [Browser Tab #3: x — https://a.com/]\n\nbody";
    expect(parseMessageTabContext(quoted)).toEqual({ body: quoted });
    expect(parseMessageTabContext("[Browser Tab #3: x — https://a.com/] no blank line")).toEqual({ body: "[Browser Tab #3: x — https://a.com/] no blank line" });
  });

  test("MessageRow renders a tab pill and the clean body, never the raw bracketed prefix", () => {
    renderState({ browserTabs: [tab({ tabId: 7, url: "https://app.slack.com/client", appId: "app_slack" })], webApps: [slackApp] });
    const content = formatMessageWithTabContext("Summarize **this** channel", tab({ tabId: 7, title: "Slack", url: "https://app.slack.com/client" }), { name: "Slack" });
    const message: ThreadMessage = {
      id: newId("message") as ThreadMessage["id"], threadId: newId("thread") as ThreadId, authorType: "owner", authorId: "owner", authorName: "Sam",
      content, attachments: [], toolCalls: [], createdAt: nowIso(),
    };
    const html = renderToStaticMarkup(<MessageRow message={message} focused={false} chat />);
    expect(html).not.toContain("[Browser Tab #");
    expect(html).toContain('data-tab-ref="7"');
    expect(html).toContain(">Slack</span>");
    expect(html).toContain("app.slack.com");
    expect(html).toContain("<strong>this</strong>");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-tab-ref="7"/); // the tab is open, so the chip is clickable
  });
});

describe("browser shortcuts and tab helpers", () => {
  test("⌘T / ⌘W / ⌘L reach the shell from the page, but not with Shift", () => {
    for (const key of ["t", "w", "l", "T"]) expect(isShellShortcut({ key, metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isShellShortcut({ key: "t", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true })).toBe(false);
    const manager = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(manager).toContain("const BROWSER_SHELL_SHORTCUT = /^[twlfdgy]$/i;");
    expect(manager).toContain("BROWSER_SHELL_SHORTCUT.test(input.key)");
  });

  test("macOS close hides the window, Dock reopens it, and no menu accelerator owns ⌘W", () => {
    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/main.ts"), "utf8");
    expect(main).not.toContain('{ role: "windowMenu" }');
    expect(main).not.toMatch(/role: "close"/);
    expect(main).toContain('app.on("activate"');
    expect(main).toMatch(/process\.platform === "darwin" && !quitting\) \{\s*event\.preventDefault\(\);\s*win\.hide\(\);/);
  });

  test("currentTab follows the Web App in app mode and the active non-app tab in Browser", () => {
    const browserTabs = [tab({ tabId: 1 }), tab({ tabId: 2, pinned: true }), tab({ tabId: 3, appId: "app_slack" })];
    expect(currentTab({ section: "browser", browserTabs, activeBrowserTabId: 1 })?.tabId).toBe(1);
    expect(currentTab({ section: "browser", browserTabs, activeBrowserTabId: 3 })?.tabId).toBe(2); // app tabs never lead the Browser
    expect(currentTab({ section: "app", browserTabs, activeAppId: "app_slack" })?.tabId).toBe(3);
    expect(currentTab({ section: "board", browserTabs, activeBrowserTabId: 1 })).toBeUndefined();
  });
});

describe("browser chrome polish", () => {
  test("native tabs show the takeover status as a floating pill over the viewport (never in-flow above it)", () => {
    renderState({ mode: "live", section: "browser", nativeBrowser: fakeNative, browserTabs: [tab({ tabId: 1, paused: true })] });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain("Human takeover active — agent actions are paused on this tab.");
    expect(html).toContain("Resume agent");
    // Without a native overlay API (this fake), the pill is an absolute DOM overlay after the viewport placeholder.
    expect(html.indexOf('data-tab-status="paused"')).toBeGreaterThan(html.indexOf('data-native-tab="1"'));
    expect(html).toMatch(/data-tab-status="paused" class="absolute top-2 left-1\/2 /);
    expect(html).toContain('aria-label="Open in external browser"');
  });

  test("agent-active banner offers Take over; the loading strip only renders while loading", () => {
    renderState({ mode: "live", section: "browser", nativeBrowser: fakeNative, browserTabs: [tab({ tabId: 1, agentActive: true, loading: true })] });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain("Agent is acting on this tab…");
    expect(html).toMatch(/data-tab-status="agent" class="absolute /);
    expect(html).toContain("data-loading-strip");
    expect(renderToStaticMarkup(<LoadingStrip loading={false} />)).toBe("");
  });

  test("Web App mode: browser chrome header with a zero-shift loading strip along its bottom edge", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], nativeBrowser: fakeNative,
      browserTabs: [tab({ tabId: 8, url: "https://noscrubsgroup.slack.com/client", appId: "app_slack", loading: false })],
    });
    const idleHtml = renderToStaticMarkup(<BrowserView />);
    expect(idleHtml).toContain('data-webapp-mode="app_slack"');
    expect(idleHtml).not.toContain("data-ask-agent-edge");
    expect(idleHtml).toMatch(/<header data-drag-region="true" data-webapp-chrome="app_slack" class="[^"]*h-\[52px\][^"]*pr-\[calc\(0\.75rem\+var\(--wc-pad,0px\)\)\]/);
    expect(idleHtml).not.toContain("data-loading-strip");
    expect(idleHtml).not.toContain("data-tab-status");

    renderState({
      browserTabs: [tab({ tabId: 8, url: "https://noscrubsgroup.slack.com/client", appId: "app_slack", loading: true })],
    });
    const loadingHtml = renderToStaticMarkup(<BrowserView />);
    expect(loadingHtml).toContain('data-loading-strip="true"');
    expect(loadingHtml).toMatch(/data-loading-strip="true"[^>]*absolute[^>]*bottom-0/);
    expect(loadingHtml).not.toMatch(/data-loading-strip="true"[^>]*shrink-0/);
    // Inside the header (before its close), above the native viewport.
    expect(loadingHtml.indexOf('data-loading-strip="true"')).toBeLessThan(loadingHtml.indexOf("</header>"));
    expect(loadingHtml.indexOf("</header>")).toBeLessThan(loadingHtml.indexOf('data-native-tab="8"'));
  });

  test("pinned tabs explain how to unpin", () => {
    const html = renderToStaticMarkup(<BrowserTabRow tab={tab({ tabId: 2, title: "Mail", pinned: true })} active
      onSelect={() => {}} onClose={() => {}} onToggleMute={() => {}} onContext={() => {}} />);
    expect(html).toContain("Right-click to unpin");
  });
});

describe("agent drawer", () => {
  test("renders a resize handle at the default width and a compact drawer transcript", () => {
    const main = { id: newId("thread"), roleId: orchestrator.id, title: "Main", kind: "role_main", status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } as unknown as Thread;
    renderState({ mode: "live", roles: [orchestrator], defaultRoleId: orchestrator.id, threads: [main] });
    const html = renderToStaticMarkup(<AgentDrawer />);
    expect(html).toContain('aria-label="Resize agent drawer"');
    expect(html).toContain("cursor-col-resize");
    expect(html).toContain(`width:${DRAWER_DEFAULT_WIDTH}px`);
    expect(html).toContain('data-transcript="drawer"');
    expect(html).toContain("gap-3 px-4 py-4");
    expect(html).not.toContain("max-w-[788px]");
    expect(clampDrawerWidth(100)).toBe(320);
    expect(clampDrawerWidth(5000)).toBe(720);
    expect(clampDrawerWidth(Number.NaN)).toBe(DRAWER_DEFAULT_WIDTH);
  });

  test("flags Helm waiting on secure input with a static dot", () => {
    const request = {
      id: "sreq_1", roleId: builder.id, title: "Connect Linear", reason: "Need a key.", delivery: "secretRef", status: "pending", createdAt: nowIso(),
      fields: [{ name: "api_key", label: "API key", secret: true, required: true }],
    } as unknown as SecretRequest;
    renderState({ mode: "live", roles: [orchestrator, builder], defaultRoleId: orchestrator.id, secretRequests: [request] });
    const html = renderToStaticMarkup(<AgentDrawer />);
    expect(html).toContain("data-drawer-waiting");
    expect(html).toContain('aria-label="Helm needs your input"');
    expect(renderToStaticMarkup(<HelmDrawerTitle role={orchestrator} />)).not.toContain("data-drawer-waiting");
    const source = readFileSync(join(import.meta.dir, "..", "components/AgentDrawer.tsx"), "utf8");
    expect(source).not.toMatch(/bg-warn[^"]*animate-/);
    expect(source).toContain('"helm.agentDrawerWidth"');
  });
});

describe("toast placement", () => {
  test("docks in the sidebar while a native tab is on screen, else bottom-center", () => {
    const base = { native: true, section: "browser" as const, overlayModalCount: 0, dialogOpen: false };
    expect(toastPlacement(base)).toBe("sidebar");
    expect(toastPlacement({ ...base, section: "app" })).toBe("sidebar");
    expect(toastPlacement({ ...base, section: "board" })).toBe("center");
    expect(toastPlacement({ ...base, native: false })).toBe("center");
    expect(toastPlacement({ ...base, overlayModalCount: 1 })).toBe("center");
    expect(toastPlacement({ ...base, dialogOpen: true })).toBe("center");
  });

  test("the docked toast sits inside the 228px sidebar rail", () => {
    const docked = renderToStaticMarkup(<Toast text="Copied URL" placement="sidebar" onDismiss={() => {}} />);
    expect(docked).toContain('data-toast-dock="sidebar"');
    expect(docked).toContain("bottom-[76px] left-2.5 w-[208px]");
    expect(docked).not.toContain("left-1/2");
    const centered = renderToStaticMarkup(<Toast text="Saved" placement="center" onDismiss={() => {}} />);
    expect(centered).toContain("bottom-5 left-1/2");
  });
});

describe("composer", () => {
  test("Enter, ⌘↵ / Ctrl+↵ send and Escape blurs", () => {
    const k = (key: string, mods: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }> = {}) =>
      composerKeyAction({ key, shiftKey: false, metaKey: false, ctrlKey: false, ...mods });
    expect([k("Enter"), k("Enter", { metaKey: true }), k("Enter", { ctrlKey: true })]).toEqual(["send", "send", "send"]);
    expect(k("Enter", { shiftKey: true })).toBeUndefined();
    expect(k("Escape")).toBe("blur");
    const source = readFileSync(join(import.meta.dir, "..", "components/ui.tsx"), "utf8");
    expect(source).toContain('else if (act === "blur") e.currentTarget.blur();');
  });

  test("tool chips can shrink inside narrow drawers", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/ThreadMessages.tsx"), "utf8");
    expect(source).toContain('"flex min-w-0 max-w-full flex-col"');
    expect(source).toContain("Jump to latest");
  });
});
