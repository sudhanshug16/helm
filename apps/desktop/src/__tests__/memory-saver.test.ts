import { describe, expect, test } from "bun:test";
import { ClipCameraBubble, type BubbleWindowLike } from "../../electron/clip-camera-bubble";
import { collectProcessMemory, redactMemorySnapshot } from "../../electron/process-memory";
import { formatDiagnosticsBundle } from "../lib/diagnostics-bundle";
import { tabContextMenuItems } from "../lib/browser-overlays";
import { parsePopoutKey } from "../lib/popout";
import { applyEvent, snapshot, useHelmStore } from "../store/useHelmStore";
import { installMockElectron } from "./mock-electron";

installMockElectron();

describe("Memory Saver", () => {
  test("tabContextMenuItems includes Put tab to sleep when canSleep is provided", () => {
    const items = tabContextMenuItems({
      pinned: false, muted: false, url: "https://example.com/", hasOthers: true, hasRight: false, canReopen: false, canSleep: true,
    });
    const sleep = items.find((i) => i.type === "item" && i.action === "sleep");
    expect(sleep).toEqual({ type: "item", action: "sleep", label: "Put tab to sleep", enabled: true });
  });
});

describe("Idle camera bubble reclamation", () => {
  test("ClipCameraBubble destroys its hidden window after idleDestroyMs", async () => {
    let destroyed = 0;
    const bubble = new ClipCameraBubble({
      platform: "darwin",
      idleDestroyMs: 20,
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 800 }, workArea: { x: 0, y: 0, width: 1200, height: 800 } }],
        getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 800 }, workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      },
      createWindow: (): BubbleWindowLike => {
        let isDestroyed = false;
        let visible = false;
        return {
          isDestroyed: () => isDestroyed,
          isVisible: () => visible,
          setBounds: () => {},
          setContentProtection: () => {},
          setAlwaysOnTop: () => {},
          setVisibleOnAllWorkspaces: () => {},
          setIgnoreMouseEvents: () => {},
          showInactive: () => { visible = true; },
          hide: () => { visible = false; },
          destroy: () => { isDestroyed = true; destroyed++; },
          loadURL: async () => {},
          webContents: { executeJavaScript: async () => undefined, once: () => {} },
        };
      },
    });
    bubble.show({ mode: "screen-cam", corner: "bottom-left" });
    bubble.hide();
    expect(destroyed).toBe(0);
    await Bun.sleep(40);
    expect(destroyed).toBe(1);
    bubble.dispose();
  });
});

describe("Lightweight pop-out hydration", () => {
  test("snapshot({ lightweight: true }) skips tasks, threads, runs, and memory RPCs", async () => {
    const called: string[] = [];
    const rpc = {
      call: async (method: string) => {
        called.push(method);
        if (method === "agents.list") return { roles: [], defaultRoleId: undefined };
        throw new Error(`Unexpected RPC in lightweight snapshot: ${method}`);
      },
      callSystem: async (method: string) => {
        called.push(method);
        if (method === "browser.apps.list") return { apps: [] };
        if (method === "browser.tabs.list") return { tabs: [], available: true };
        throw new Error(`Unexpected system RPC in lightweight snapshot: ${method}`);
      },
    };
    const { data } = await snapshot(rpc as never, new AbortController().signal, undefined, { lightweight: true });
    expect(data.tasks).toEqual([]);
    expect(called.sort()).toEqual(["agents.list", "browser.apps.list", "browser.tabs.list"]);
  });

  test("applyEvent ignores daemon task/run/message churn on browser pop-outs while the Agent Drawer is closed", () => {
    const base = useHelmStore.getState();
    const popState = { ...base, popoutTarget: parsePopoutKey("app:slack") };
    const patch = applyEvent(popState, {
      type: "event.received",
      event: {
        id: "evt_1", source: "slack", eventType: "message", summary: "hi", payload: {}, receivedAt: "2026-01-01T00:00:00Z", status: "received",
      } as never,
    });
    expect(patch).toEqual({});
  });
});

describe("Process memory diagnostics", () => {
  test("collectProcessMemory maps OS PIDs to tabs, shells, GPU, extensions, and redacts for bundles", () => {
    const snap = collectProcessMemory({
      tabCounts: { live: 2, frozen: 1, sleeping: 8 },
      metrics: [
        { pid: 100, type: "Browser", memory: { workingSetSize: 180 * 1024 } },
        { pid: 101, type: "GPU", memory: { workingSetSize: 320 * 1024 } },
        { pid: 102, type: "Utility", serviceName: "network.mojom.NetworkService", memory: { workingSetSize: 25 * 1024 } },
        { pid: 103, type: "Tab", memory: { workingSetSize: 160 * 1024 } },
        { pid: 104, type: "Tab", memory: { workingSetSize: 240 * 1024 } },
        { pid: 105, type: "Tab", memory: { workingSetSize: 90 * 1024 } },
      ],
      webContents: [
        { pid: 103, kind: "shell", label: "Helm shell (main)", redactedLabel: "Helm shell (main)" },
        { pid: 104, kind: "tab", label: "Secret Payroll Doc", redactedLabel: "docs.example.com" },
        { pid: 105, kind: "extension", label: "Extension (uBlock Origin)", redactedLabel: "Extension (uBlock Origin)" },
      ],
    });

    expect(snap.totalMB).toBe(1015);
    expect(snap.mainMB).toBe(180);
    expect(snap.gpuMB).toBe(320);
    expect(snap.rendererMB).toBe(490);
    expect(snap.rendererCount).toBe(3);
    expect(snap.liveTabCount).toBe(2);
    expect(snap.frozenTabCount).toBe(1);
    expect(snap.sleepingTabCount).toBe(8);
    expect(snap.processes[0]).toMatchObject({ pid: 101, kind: "gpu", memoryMB: 320 });
    expect(snap.processes[1]).toMatchObject({ pid: 104, kind: "tab", label: "Secret Payroll Doc", redactedLabel: "docs.example.com" });

    const redacted = redactMemorySnapshot(snap);
    expect(redacted.processes[1]!.label).toBe("docs.example.com");

    const text = formatDiagnosticsBundle({
      generatedAt: "2026-12-18T00:00:00.000Z",
      renderer: [],
      desktop: {
        generatedAt: "2026-12-18T00:00:00.000Z",
        appVersion: "0.1.0",
        electronVersion: "45.6.2",
        platform: "darwin",
        arch: "arm64",
        osPermissions: null,
        memory: redacted,
        logDir: null,
        mainEntries: [],
      },
    });
    expect(text).toContain("memory: 1015 MB across 6 processes");
    expect(text).toContain("2 live (1 paused) / 8 sleeping tabs");
    expect(text).toContain("docs.example.com (240 MB)");
    expect(text).not.toContain("Secret Payroll Doc");
  });
});
