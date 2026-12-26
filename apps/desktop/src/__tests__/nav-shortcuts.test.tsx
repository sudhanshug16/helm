import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type Project, type ProjectId, type Thread, type WebApp } from "@helm/protocol";
import { handleCustomNavShortcut } from "../components/AppShell";
import { ChatTabBar } from "../components/ChatTabBar";
import { buildPaletteItems, paletteSource } from "../components/CommandPalette";
import { HorizontalTabBar } from "../components/HorizontalTabBar";
import { handlePopoutShortcut } from "../components/PopoutShell";
import { NavShortcutModal, NavShortcutRecorder } from "../components/ShortcutRecorder";
import { WebAppModal } from "../components/WebAppModal";
import {
  assignNavShortcut,
  findNavShortcutConflict,
  findNavShortcutTarget,
  formatNavShortcut,
  navShortcutKeyForApp,
  navShortcutKeyForProject,
  navShortcutKeyForSection,
  NAV_SHORTCUTS_STORAGE_KEY,
  readNavShortcuts,
  resetNavShortcutRecording,
  setNavShortcutRecording,
  validateNavShortcut,
  writeNavShortcuts,
} from "../lib/nav-shortcuts";
import { useHelmStore } from "../store/useHelmStore";
import { ShortcutsSettings } from "../views/ShortcutsSettings";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";
import { installMockElectron } from "./mock-electron";

const HELM_ROLE = helmAgentTemplate();
const { serverState, initial, renderState } = storeHarness();

const orchestrator: AgentRole = { ...HELM_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const gmailApp: WebApp = { id: "app_gmail", name: "Gmail", url: "https://mail.google.com/", order: 1, createdAt: nowIso() };
const project: Project = { id: "prj_ops" as ProjectId, name: "Ops", slug: "ops", color: "#4f8cff", createdAt: nowIso(), updatedAt: nowIso() } as unknown as Project;
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const chatThread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as Thread["id"], roleId: orchestrator.id, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
  unreadCount: 0, createdAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-25T09:00:00.000Z", ...overrides,
});

afterEach(() => {
  resetNavShortcutRecording();
  try { localStorage.removeItem(NAV_SHORTCUTS_STORAGE_KEY); } catch { /* ignore */ }
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

describe("nav-shortcuts pure helpers", () => {
  test("validates safe combos, blocks editing keys & bare modifiers, warns on built-ins", () => {
    expect(validateNavShortcut("Alt+S", true)).toEqual({ ok: true });
    expect(validateNavShortcut("Shift+CommandOrControl+B", true)).toEqual({ ok: true });
    expect(validateNavShortcut("F2", true)).toEqual({ ok: true });
    expect(validateNavShortcut("RightOption", true).ok).toBe(false);
    expect(validateNavShortcut("CommandOrControl+C", true).ok).toBe(false);
    expect(validateNavShortcut("CommandOrControl+Q", true).ok).toBe(false);
    expect(validateNavShortcut("Alt+Left", true).ok).toBe(false);
    expect(validateNavShortcut("Alt+Backspace", true).ok).toBe(false);
    const builtIn = validateNavShortcut("CommandOrControl+P", true);
    expect(builtIn.ok).toBe(true);
    expect(builtIn.ok && builtIn.warning).toContain("Command Palette");
  });

  test("assignNavShortcut keeps bindings 1:1 and persists to localStorage", () => {
    let map = assignNavShortcut({}, navShortcutKeyForApp("app_slack"), "Alt+S", true);
    expect(map).toEqual({ "app:app_slack": "Alt+S" });
    expect(findNavShortcutConflict(map, "Option+s", navShortcutKeyForSection("board"), true)).toBe("app:app_slack");
    expect(findNavShortcutConflict(map, "Alt+S", navShortcutKeyForApp("app_slack"), true)).toBeUndefined();
    // Reassigning moves the shortcut off the previous owner.
    map = assignNavShortcut(map, navShortcutKeyForSection("board"), "Alt+S", true);
    expect(map).toEqual({ "section:board": "Alt+S" });
    // Clearing removes the target entry.
    map = assignNavShortcut(map, navShortcutKeyForSection("board"), undefined, true);
    expect(map).toEqual({});

    const bag = new Map<string, string>();
    const storage = {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => { bag.set(key, value); },
      removeItem: (key: string) => { bag.delete(key); },
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    try {
      writeNavShortcuts({ "app:app_slack": "Alt+S", "section:board": "Alt+B" });
      expect(readNavShortcuts()).toEqual({ "app:app_slack": "Alt+S", "section:board": "Alt+B" });
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("findNavShortcutTarget matches macOS Option+<key> via physical event.code even when event.key is a dead/symbol char", () => {
    const map = { "app:app_slack": "Alt+S", "section:board": "Shift+CommandOrControl+B" };
    // macOS Option+S yields key: "ß", code: "KeyS"
    expect(findNavShortcutTarget(map, { key: "ß", code: "KeyS", altKey: true }, true)).toBe("app:app_slack");
    expect(findNavShortcutTarget(map, { key: "B", code: "KeyB", metaKey: true, shiftKey: true }, true)).toBe("section:board");
    expect(findNavShortcutTarget(map, { key: "s", code: "KeyS" }, true)).toBeUndefined();
  });
});

describe("handleCustomNavShortcut dispatch", () => {
  test("jumps straight to Web App, Board, Browser, Chat (preserving active thread), Settings & Project even when locked in tabs", () => {
    const main = chatThread("Main", { kind: "role_main" });
    const side = chatThread("PR review");
    const projectChat = chatThread("Ops", { projectId: project.id });
    renderState({
      mode: "live",
      section: "browser",
      navScope: "item",
      roles: [orchestrator],
      defaultRoleId: orchestrator.id,
      webApps: [slackApp, gmailApp],
      projects: [project],
      threads: [main, side, projectChat],
      threadId: side.id,
      openChatTabs: [side.id, main.id],
      browserTabs: [tab({ tabId: 1, title: "A" }), tab({ tabId: 2, title: "B" })],
      navShortcuts: {
        [navShortcutKeyForApp("app_slack")]: "Alt+S",
        [navShortcutKeyForSection("board")]: "Alt+B",
        [navShortcutKeyForSection("browser")]: "Alt+G",
        [navShortcutKeyForSection("agents")]: "Alt+C",
        [navShortcutKeyForSection("settings")]: "Alt+,",
        [navShortcutKeyForProject(project.id)]: "Alt+O",
      },
    });

    // Jump straight from locked Browser → Slack (no double-tap ⌘ needed!)
    expect(handleCustomNavShortcut({ key: "ß", code: "KeyS", altKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });

    // Jump to Board
    expect(handleCustomNavShortcut({ key: "∫", code: "KeyB", altKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().section).toBe("board");

    // Jump to Chat — preserves active side chat rather than resetting to Main
    expect(handleCustomNavShortcut({ key: "ç", code: "KeyC", altKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: side.id });

    // Jump to Project -> opens Project Context Chat
    expect(handleCustomNavShortcut({ key: "ø", code: "KeyO", altKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: projectChat.id });

    // Jump to Settings
    expect(handleCustomNavShortcut({ key: "≤", code: "Comma", altKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().section).toBe("settings");

    // Paused while recording a shortcut
    setNavShortcutRecording(true);
    expect(handleCustomNavShortcut({ key: "ß", code: "KeyS", altKey: true }, useHelmStore.getState(), true)).toBe(false);
    expect(useHelmStore.getState().section).toBe("settings");
    setNavShortcutRecording(false);
  });
});

describe("BrowserManager custom shortcut forwarding", () => {
  installMockElectron();
  type Handler = (this: unknown, tab: unknown, event: { preventDefault(): void }, input: Record<string, unknown>) => void;
  type OverlayHandler = (this: unknown, event: { preventDefault(): void }, input: Record<string, unknown>) => void;
  let proto: Record<string, unknown>;
  let handleInput: Handler;
  let forwardOverlayShortcut: OverlayHandler;
  const realPlatform = process.platform;

  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as Record<string, unknown>;
    handleInput = proto.handleInput as Handler;
    forwardOverlayShortcut = proto.forwardOverlayShortcut as OverlayHandler;
  });
  afterAll(() => { Object.defineProperty(process, "platform", { value: realPlatform }); });

  test("forwards macOS Option+S (including physical code) from native tabs & overlays to the main shell", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const sent: { channel: string; payload: unknown }[] = [];
    const page = {
      info: { tabId: 7, url: "https://app.slack.com/" },
      view: { webContents: { isDestroyed: () => false, getURL: () => "https://app.slack.com/", isLoading: () => false } },
    };
    const self = Object.assign(Object.create(proto), {
      disposed: false,
      visibleId: 7,
      popouts: new Map(),
      win: { isDestroyed: () => false, focus: () => {}, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
      focusShell: () => {},
    });
    (self as { setCustomNavShortcuts(accels: readonly string[]): void }).setCustomNavShortcuts(["Alt+S", "F2"]);

    let prevented = false;
    handleInput.call(self, page, { preventDefault: () => { prevented = true; } }, {
      type: "keyDown", key: "ß", code: "KeyS", meta: false, control: false, alt: true, shift: false, isAutoRepeat: false,
    });
    expect(prevented).toBe(true);
    expect(sent).toEqual([{
      channel: "helm-shell-shortcut",
      payload: { key: "ß", code: "KeyS", metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
    }]);

    // Also works from Find overlay with standalone Function key
    let overlayPrevented = false;
    forwardOverlayShortcut.call(self, { preventDefault: () => { overlayPrevented = true; } }, {
      type: "keyDown", key: "F2", code: "F2", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false,
    });
    expect(overlayPrevented).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.payload).toMatchObject({ key: "F2", code: "F2" });
  });
});

describe("Horizontal tab keycaps & Popout Chat shortcuts", () => {
  test("ChatTabBar renders ⌘1…⌘N keycaps directly on horizontal tabs + draft tab when showShortcutBadges is true", () => {
    const side = chatThread("Side chat");
    const main = chatThread("Main", { kind: "role_main" });
    const html = renderToStaticMarkup(
      <ChatTabBar
        tabs={[side, main]}
        activeThreadId={main.id}
        draft
        totalChats={2}
        unreadCount={0}
        allChatsOpen={false}
        onToggleAllChats={() => {}}
        titleOf={(t) => t.title}
        liveThreadIds={new Set()}
        t3LiveThreadIds={new Set()}
        waitingThreadIds={new Set()}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onCloseDraft={() => {}}
        onNewChat={() => {}}
        showSession={false}
        onToggleSession={() => {}}
        liveSessionCount={0}
        showShortcutBadges
      />,
    );
    const badges = [...html.matchAll(/data-scope-badge="(\d)"/g)].map((m) => m[1]);
    expect(badges).toEqual(["1", "2", "3"]);
    expect(html.indexOf('data-scope-badge="1"')).toBeGreaterThan(html.indexOf(`data-chat-tab="${side.id}"`));
    expect(html.indexOf('data-scope-badge="2"')).toBeGreaterThan(html.indexOf(`data-chat-tab="${main.id}"`));
    expect(html.indexOf('data-scope-badge="3"')).toBeGreaterThan(html.indexOf('data-chat-tab="draft"'));
  });

  test("HorizontalTabBar renders ⌘1…⌘N keycaps when locked onto Browser with ⌘ held", () => {
    renderState({
      mode: "live",
      section: "browser",
      navScope: "item",
      navModHeld: true,
      activeBrowserTabId: 30,
      browserTabs: [tab({ tabId: 32, title: "Pinned", pinned: true }), tab({ tabId: 30, title: "Docs" })],
    });
    const html = renderToStaticMarkup(
      <HorizontalTabBar target={{ kind: "section", section: "browser", key: "section:browser" }} docked />,
    );
    const badges = [...html.matchAll(/data-scope-badge="(\d)"/g)].map((m) => m[1]);
    expect(badges).toEqual(["1", "2"]);
  });

  test("PopoutShell Chat window supports ⌘1–9 (horizontal tab order), ⌘T, Ctrl+Tab and ⌘W", () => {
    const side = chatThread("Side");
    const main = chatThread("Main", { kind: "role_main" });
    renderState({
      mode: "live",
      section: "agents",
      threads: [main, side],
      threadId: main.id,
      openChatTabs: [side.id, main.id],
    });
    const target = { kind: "section" as const, section: "agents" as const, key: "section:agents" as const };
    const key = (k: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }> = {}) =>
      handlePopoutShortcut({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods }, useHelmStore.getState(), target, true);

    expect(key("1", { metaKey: true })).toBe(true);
    expect(useHelmStore.getState().threadId).toBe(side.id);
    expect(key("2", { metaKey: true })).toBe(true);
    expect(useHelmStore.getState().threadId).toBe(main.id);
    expect(key("Tab", { ctrlKey: true })).toBe(true);
    expect(useHelmStore.getState().threadId).toBe(side.id);
    expect(key("t", { metaKey: true })).toBe(true);
    expect(useHelmStore.getState().chatDraft).toBe(true);
    // ⌘W closes draft first, returning to open tabs
    expect(key("w", { metaKey: true })).toBe(true);
    expect(useHelmStore.getState().chatDraft).toBe(false);
    // ⌘W with 2 tabs closes active tab instead of closing the window
    expect(key("w", { metaKey: true })).toBe(true);
    expect(useHelmStore.getState().openChatTabs).toHaveLength(1);
  });
});

describe("Shortcuts UI (Settings, Recorder, Modal, WebAppModal, CommandPalette)", () => {
  let dom: TestDom | undefined;
  afterEach(async () => {
    if (dom) {
      const current = dom;
      dom = undefined;
      await current.cleanup();
      await current.restore();
    }
  });

  test("ShortcutsSettings records, detects conflicts with Replace, clears, and resets shortcuts", async () => {
    dom = await installDom();
    useHelmStore.setState({
      mode: "live",
      webApps: [slackApp],
      projects: [project],
      sidebarOrder: [],
      navShortcuts: {},
    });
    const { container } = await dom.mount(<ShortcutsSettings />);
    expect(container.querySelector('[data-shortcut-row="app:app_slack"]')).not.toBeNull();
    expect(container.querySelector('[data-shortcut-row="section:board"]')).not.toBeNull();
    expect(container.querySelector('[data-shortcut-row="section:browser"]')).not.toBeNull();
    expect(container.querySelector('[data-shortcut-row="section:agents"]')).not.toBeNull();
    expect(container.querySelector(`[data-shortcut-row="project:${project.id}"]`)).not.toBeNull();

    // Record Alt+S on Slack
    const slackBtn = container.querySelector<HTMLButtonElement>('[data-nav-shortcut-capture="app:app_slack"]')!;
    await click(slackBtn);
    await act(async () => {
      slackBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(useHelmStore.getState().navShortcuts["app:app_slack"]).toBe("Alt+S");

    // Attempt Alt+S on Board → conflict prompt with Replace button
    const boardBtn = container.querySelector<HTMLButtonElement>('[data-nav-shortcut-capture="section:board"]')!;
    await click(boardBtn);
    await act(async () => {
      boardBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "s", code: "KeyS", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-nav-shortcut-conflict]")).not.toBeNull();
    expect(useHelmStore.getState().navShortcuts["app:app_slack"]).toBe("Alt+S");

    // Click Replace → moves Alt+S from Slack to Board
    await click(container.querySelector<HTMLButtonElement>("[data-nav-shortcut-replace]")!);
    expect(useHelmStore.getState().navShortcuts).toEqual({ "section:board": "Alt+S" });

    // Reset all clears every binding
    await click(container.querySelector<HTMLButtonElement>("[data-reset-nav-shortcuts]")!);
    expect(useHelmStore.getState().navShortcuts).toEqual({});
  });

  test("NavShortcutRecorder, NavShortcutModal, WebAppModal & CommandPalette surface custom shortcuts", () => {
    renderState({
      mode: "live",
      webApps: [slackApp],
      projects: [project],
      navShortcuts: {
        [navShortcutKeyForApp("app_slack")]: "Alt+S",
        [navShortcutKeyForSection("board")]: "Alt+B",
        [navShortcutKeyForProject(project.id)]: "Alt+O",
      },
      webAppModal: { id: "app_slack" },
      navShortcutModal: { target: navShortcutKeyForSection("board"), label: "Board" },
    });

    const recorderHtml = renderToStaticMarkup(
      <NavShortcutRecorder target={navShortcutKeyForApp("app_slack")} value="Alt+S" isMac onChange={() => {}} />,
    );
    expect(recorderHtml).toContain(formatNavShortcut("Alt+S", true)!);

    const modalHtml = renderToStaticMarkup(<NavShortcutModal />);
    expect(modalHtml).toContain("Shortcut for Board");

    const webAppHtml = renderToStaticMarkup(<WebAppModal />);
    expect(webAppHtml).toContain("Keyboard shortcut");

    const paletteItems = buildPaletteItems(paletteSource(useHelmStore.getState()), {
      tasks: [], threadHits: [], matters: [], studioApps: [], automations: [], clips: [], browserHistory: [],
    }, { newTask: () => {}, theme: "dark", setTheme: () => {} });
    expect(paletteItems.find((item) => item.key === "app-app_slack")?.meta).toContain("S");
    expect(paletteItems.find((item) => item.key === "go-board")?.meta).toContain("B");
    expect(paletteItems.find((item) => item.key === `project-${project.id}`)?.meta).toContain("O");
    expect(paletteItems.find((item) => item.key === "keyboard-shortcuts")).toBeDefined();
  });
});
