import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type T3CodeWatch, type Task, type Thread, type ThreadId,
} from "@helm/protocol";
import { ChatPane } from "../components/ChatPane";
import { T3RunBar, T3StatusPill, T3ThreadList } from "../components/T3Status";
import { PRPills } from "../components/TaskGlyphs";
import { DEFAULT_BROWSER_PREFS, type BrowserExtensionInfo } from "../lib/browser-features";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import {
  DEVELOPER_MODE_KEY, hasDetectedT3, installDeveloperModeStorageSync, parseDeveloperMode, resolveDeveloperMode,
  saveDeveloperMode, savedDeveloperMode, useDeveloperMode, useDeveloperModeEffect,
} from "../lib/dev-mode";
import { BrowserSettings } from "../views/BrowserSettings";
import { GeneralSettings } from "../views/SettingsGeneral";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

afterEach(() => {
  useDeveloperMode.getState().resetForTests();
});

const samplePr: NonNullable<Task["pr"]> = {
  repo: "helm/helm",
  number: 404,
  url: "https://github.com/helm/helm/pull/404",
  headSha: "abc1234567890",
  ciStatus: "passed",
  codexClean: true,
  codexReviewSha: "abc1234567890",
  hasUxChanges: true,
  screenshotsAttached: true,
  deployStatus: "none",
};

const sampleWatch: T3CodeWatch = {
  id: "t3w_dev_1",
  serverName: "t3code",
  t3ThreadId: "t3_dev_1",
  helmThreadId: "thr_01DEVMODE000000000000000" as ThreadId,
  title: "Wire dev mode",
  link: "https://t3.test/t/1",
  status: "watching",
  t3Status: "running",
  createdAt: "2026-12-22T10:00:00.000Z",
  updatedAt: "2026-12-22T10:00:01.000Z",
};

describe("useDeveloperMode store & persistence", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    useDeveloperMode.getState().resetForTests();
    localStorage.clear();
  });
  afterAll(() => dom.restore());

  test("defaults to false when unset and persists explicit on/off choices in localStorage", () => {
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: null, detectedT3: false, developerMode: false });
    expect(savedDeveloperMode()).toBeNull();
    expect(parseDeveloperMode("on")).toBe(true);
    expect(parseDeveloperMode("off")).toBe(false);
    expect(parseDeveloperMode("invalid")).toBeNull();
    expect(parseDeveloperMode(null)).toBeNull();

    useDeveloperMode.getState().setDeveloperMode(true);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("on");
    expect(savedDeveloperMode()).toBe(true);
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: true, developerMode: true });

    useDeveloperMode.getState().setDeveloperMode(false);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("off");
    expect(savedDeveloperMode()).toBe(false);
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: false, developerMode: false });

    saveDeveloperMode(true);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("on");
    useDeveloperMode.getState().resetForTests();
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBeNull();
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: null, detectedT3: false, developerMode: false });
  });

  test("gracefully auto-enables when T3 is detected and explicit is unset, while letting explicit off override", () => {
    expect(resolveDeveloperMode(null, false)).toBe(false);
    expect(resolveDeveloperMode(null, true)).toBe(true);
    expect(resolveDeveloperMode(false, true)).toBe(false);
    expect(resolveDeveloperMode(true, false)).toBe(true);

    expect(hasDetectedT3({ t3Watches: [], mcpServers: [] })).toBe(false);
    expect(hasDetectedT3({ t3Watches: [sampleWatch], mcpServers: [] })).toBe(true);
    expect(hasDetectedT3({ t3Watches: [], mcpServers: [{ id: "github" }] })).toBe(false);
    expect(hasDetectedT3({ t3Watches: [], mcpServers: [{ id: "t3code_jalebi" }] })).toBe(true);
    expect(hasDetectedT3({ t3Watches: [], mcpServers: [{ id: "T3Code" }] })).toBe(true);

    // Existing T3 user with unset explicit preference auto-enables without mutating localStorage.
    useDeveloperMode.getState().setDetectedT3(true);
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: null, detectedT3: true, developerMode: true });
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBeNull();

    // Explicitly toggling Developer Mode OFF persists "off" and overrides detectedT3.
    useDeveloperMode.getState().setDeveloperMode(false);
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: false, detectedT3: true, developerMode: false });
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("off");

    // Subsequent T3 detection ticks never re-enable an explicit "off".
    useDeveloperMode.getState().setDetectedT3(true);
    expect(useDeveloperMode.getState().developerMode).toBe(false);

    // Direct setState({ explicit: true }) keeps derived developerMode in sync.
    useDeveloperMode.setState({ explicit: true });
    expect(useDeveloperMode.getState().developerMode).toBe(true);
  });

  test("syncs across windows via StorageEvent (installDeveloperModeStorageSync & useDeveloperModeEffect)", async () => {
    function SyncHost() {
      useDeveloperModeEffect();
      return null;
    }
    await dom.mount(<SyncHost />);

    const dispatchStorage = (key: string | null, newValue: string | null) => {
      const event = Object.assign(new Event("storage"), { key, newValue }) as StorageEvent;
      window.dispatchEvent(event);
    };

    // Unrelated key does nothing.
    dispatchStorage("helm.theme", "light");
    expect(useDeveloperMode.getState().developerMode).toBe(false);

    // Another window turns Developer Mode on.
    await act(async () => { dispatchStorage(DEVELOPER_MODE_KEY, "on"); });
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: true, developerMode: true });

    // Another window turns it off.
    await act(async () => { dispatchStorage(DEVELOPER_MODE_KEY, "off"); });
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: false, developerMode: false });

    // Another window clears storage while detectedT3 is true -> falls back to detectedT3.
    useDeveloperMode.getState().setDetectedT3(true);
    localStorage.removeItem(DEVELOPER_MODE_KEY);
    await act(async () => { dispatchStorage(null, null); });
    expect(useDeveloperMode.getState()).toMatchObject({ explicit: null, developerMode: true });

    // Direct helper cleanup stops listening.
    await dom.cleanup();
    const stop = installDeveloperModeStorageSync(window);
    stop();
    dispatchStorage(DEVELOPER_MODE_KEY, "off");
    expect(useDeveloperMode.getState().explicit).toBeNull();
  });
});

describe("Developer Mode UI gating", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    useDeveloperMode.getState().resetForTests();
    localStorage.clear();
  });
  afterAll(() => dom.restore());

  test("Settings → General renders Developer toggle (off by default) and gates DiagnosticsSection live", async () => {
    const { container } = await dom.mount(<GeneralSettings />);
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][name="developer-mode"]')!;
    expect(checkbox).toBeTruthy();
    expect(checkbox.checked).toBe(false);
    expect(container.textContent).toContain("Enable Developer Mode");
    expect(container.textContent).toContain("T3 Code");
    expect(container.querySelector('[aria-label="Diagnostics"]')).toBeNull();

    await click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("on");
    expect(container.querySelector('[aria-label="Diagnostics"]')).not.toBeNull();

    await click(checkbox);
    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem(DEVELOPER_MODE_KEY)).toBe("off");
    expect(container.querySelector('[aria-label="Diagnostics"]')).toBeNull();
  });

  test("BrowserSettings gates Load unpacked extension behind Developer Mode while keeping uBlock visible", () => {
    const stubNative = { loadUnpackedExtension: async () => ({ extensions: [] }) } as unknown as DesktopBrowserApi;
    const uboExt: BrowserExtensionInfo = {
      key: "bundled:ublock-origin",
      id: "cjpalhdlnbpafiamejdnhcphjbkeiagm",
      name: "uBlock Origin",
      version: "1.61.0",
      description: "Efficient content blocker.",
      enabled: true,
      bundled: true,
      loaded: true,
      path: "/ext/ubo",
    };
    renderState({
      mode: "live",
      nativeBrowser: stubNative,
      browserExtensions: [uboExt],
      browserPrefs: { ...DEFAULT_BROWSER_PREFS },
      browserBookmarks: [],
      browserDownloads: [],
    });

    const offHtml = renderToStaticMarkup(<BrowserSettings />);
    expect(offHtml).toContain("uBlock Origin");
    expect(offHtml).toContain("Default search engine");
    expect(offHtml).not.toContain("Load unpacked extension");

    useDeveloperMode.getState().setDeveloperMode(true);
    const onHtml = renderToStaticMarkup(<BrowserSettings />);
    expect(onHtml).toContain("uBlock Origin");
    expect(onHtml).toContain("Load unpacked extension");
  });

  test("PRPills, T3Status components, and ChatPane docked T3 banner respect Developer Mode", () => {
    expect(renderToStaticMarkup(<PRPills pr={samplePr} />)).toBe("");
    expect(renderToStaticMarkup(<T3StatusPill watch={sampleWatch} />)).toBe("");
    expect(renderToStaticMarkup(<T3RunBar watch={sampleWatch} />)).toBe("");
    expect(renderToStaticMarkup(<T3ThreadList watches={[sampleWatch]} />)).toBe("");

    const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
    const thread: Thread = {
      id: sampleWatch.helmThreadId, roleId: role.id, title: "Chat", kind: "side_chat", status: "active",
      autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
    } as Thread;
    renderState({ roles: [role], defaultRoleId: role.id, threads: [thread], runs: [], secretRequests: [], t3Watches: [sampleWatch] });

    const paneOff = renderToStaticMarkup(<ChatPane threadId={thread.id} role={role} send={async () => {}} />);
    expect(paneOff).not.toContain("data-active-run-stack");
    expect(paneOff).not.toContain("data-t3-run-bar");

    useDeveloperMode.getState().setDeveloperMode(true);
    const prHtml = renderToStaticMarkup(<PRPills pr={samplePr} />);
    expect(prHtml).toContain("#404");
    expect(prHtml).toContain("CI");
    expect(prHtml).toContain("Codex");
    expect(prHtml).toContain("UX");
    expect(renderToStaticMarkup(<T3StatusPill watch={sampleWatch} />)).toContain("T3 running");
    expect(renderToStaticMarkup(<T3RunBar watch={sampleWatch} />)).toContain('data-t3-run-bar="running"');
    expect(renderToStaticMarkup(<T3ThreadList watches={[sampleWatch]} />)).toContain("Wire dev mode");

    const paneOn = renderToStaticMarkup(<ChatPane threadId={thread.id} role={role} send={async () => {}} />);
    expect(paneOn).toContain('data-active-run-stack="docked"');
    expect(paneOn).toContain('data-t3-run-bar="running"');
  });
});
