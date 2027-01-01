import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClipRecord } from "@helm/protocol";
import {
  CAMERA_BUBBLE_HTML,
  ClipCameraBubble,
  type BubbleWindowLike,
  type CameraBubbleDeps,
  type DisplayLike,
} from "../../electron/clip-camera-bubble";
import { bubbleCircle, floatingBubbleBounds, type CameraBubbleCorner } from "../lib/clip-bubble-geometry";
import {
  CLIP_HUB_UPLOAD_PREF_KEY,
  isHubConnected,
  publishClipToHub,
  readClipHubUploadPref,
  resolveClipHubUpload,
  saveClipHubUploadPref,
} from "../lib/clip-hub";
import {
  cameraBubbleRequest, cancelClipRecording, getClipRecorderState, recoverableSpools, startClipRecording, stopClipRecording,
  type ClipRecordOptions,
} from "../lib/clip-recorder";
import type { DesktopClipSpool } from "../lib/desktop-bridge";
import type { CallSystemFn } from "../lib/helm-client";
import { ClipHubShareBar } from "../views/ClipsView";
import { installMockElectron, mockGlobalShortcuts } from "./mock-electron";

installMockElectron();
// Imported after the shared `electron` mock is installed (static imports would load the real module first).
const { ClipsManager, exportArgs, fileName } = await import("../../electron/clips");

/* ------------------------------ fakes ------------------------------ */

type Listener = () => void;

class FakeBubbleWindow implements BubbleWindowLike {
  destroyed = false;
  visible = false;
  bounds?: { x: number; y: number; width: number; height: number };
  contentProtection: boolean | undefined;
  alwaysOnTop: { flag: boolean; level?: string } | undefined;
  allWorkspaces: { visible: boolean; options?: unknown } | undefined;
  ignoreMouse: { ignore: boolean; options?: unknown } | undefined;
  loadedUrl = "";
  scripts: string[] = [];
  pendingScripts: (() => void)[] = [];
  /** When true, executeJavaScript stays pending until `flushScripts()` (to test frame back-pressure). */
  holdScripts = false;
  private finishLoad?: Listener;

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  setBounds(bounds: { x: number; y: number; width: number; height: number }) { this.bounds = bounds; }
  setContentProtection(enable: boolean) { this.contentProtection = enable; }
  setAlwaysOnTop(flag: boolean, level?: string) { this.alwaysOnTop = { flag, level }; }
  setVisibleOnAllWorkspaces(visible: boolean, options?: unknown) { this.allWorkspaces = { visible, options }; }
  setIgnoreMouseEvents(ignore: boolean, options?: unknown) { this.ignoreMouse = { ignore, options }; }
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() { this.destroyed = true; this.visible = false; }
  async loadURL(url: string) { this.loadedUrl = url; }
  webContents = {
    executeJavaScript: (code: string) => {
      this.scripts.push(code);
      if (!this.holdScripts) return Promise.resolve(undefined);
      return new Promise<unknown>((resolve) => this.pendingScripts.push(() => resolve(undefined)));
    },
    once: (_event: "did-finish-load", listener: Listener) => { this.finishLoad = listener; },
  };
  finishLoading() { this.finishLoad?.(); }
  flushScripts() { for (const r of this.pendingScripts.splice(0)) r(); }
}

const PRIMARY: DisplayLike = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 850 } };
const SECOND: DisplayLike = { id: 2, bounds: { x: 1440, y: 0, width: 2560, height: 1440 }, workArea: { x: 1440, y: 0, width: 2560, height: 1400 } };

function makeBubble(opts: { platform?: string } = {}) {
  const windows: FakeBubbleWindow[] = [];
  const deps: CameraBubbleDeps = {
    createWindow: () => {
      const w = new FakeBubbleWindow();
      windows.push(w);
      return w;
    },
    screen: {
      getAllDisplays: () => [PRIMARY, SECOND],
      getDisplayNearestPoint: () => PRIMARY,
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
    },
    platform: opts.platform ?? "linux",
  };
  return { bubble: new ClipCameraBubble(deps), windows };
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

/* ----------------------- 1. floating camera bubble ----------------------- */

describe("Clips: live floating webcam bubble", () => {
  test("recorder only requests a bubble when a camera is part of the recording", () => {
    expect(cameraBubbleRequest({ mode: "screen", bubbleCorner: "bottom-left" })).toBeUndefined();
    expect(cameraBubbleRequest({ mode: "screen-cam", bubbleCorner: "top-right", sourceDisplayId: "2", sourceKind: "screen" }))
      .toEqual({ mode: "screen-cam", corner: "top-right", displayId: "2", sourceKind: "screen" });
    expect(cameraBubbleRequest({ mode: "camera", bubbleCorner: "bottom-left" })).toEqual({ mode: "camera", corner: "bottom-left" });
  });

  test("screen+camera: opens a content-protected, click-through, always-on-top bubble at the recorded display's corner", () => {
    const { bubble, windows } = makeBubble();
    const res = bubble.show({ mode: "screen-cam", corner: "bottom-right", displayId: "2", sourceKind: "screen" });
    expect(windows).toHaveLength(1);
    const win = windows[0]!;
    expect(win.contentProtection).toBe(true);
    expect(win.alwaysOnTop).toEqual({ flag: true, level: "screen-saver" });
    expect(win.allWorkspaces).toMatchObject({ visible: true, options: { visibleOnFullScreen: true } });
    expect(win.ignoreMouse).toMatchObject({ ignore: true });
    expect(win.loadedUrl.startsWith("data:text/html")).toBe(true);
    expect(decodeURIComponent(win.loadedUrl)).toContain("scaleX(-1)");
    expect(win.visible).toBe(true);
    expect(res).toMatchObject({ ok: true, contentProtected: false, visible: true });
    // Second display, bottom-right, matching the composited bubble on that display.
    expect(res.bounds).toEqual(floatingBubbleBounds(SECOND.bounds, "bottom-right"));
    expect(win.bounds).toEqual(res.bounds);
    expect(win.bounds!.x).toBeGreaterThan(SECOND.bounds.x + SECOND.bounds.width / 2);
    expect(win.bounds!.y).toBeGreaterThan(SECOND.bounds.height / 2);
  });

  test("falls back to the cursor display (work area for window sources) and sanitizes a bogus corner", () => {
    const { bubble } = makeBubble();
    const res = bubble.show({ mode: "screen-cam", corner: "middle" as CameraBubbleCorner, sourceKind: "window" });
    expect(res.bounds).toEqual(floatingBubbleBounds(PRIMARY.workArea, "bottom-left"));
    const unknownDisplay = bubble.show({ mode: "screen-cam", corner: "top-left", displayId: "99", sourceKind: "screen" });
    expect(unknownDisplay.bounds).toEqual(floatingBubbleBounds(PRIMARY.bounds, "top-left"));
    expect(bubble.show({ mode: "screen" as "camera", corner: "top-left" }).ok).toBe(false);
  });

  test("reports content protection as unsupported on Linux (composite covers the window instead)", () => {
    const { bubble } = makeBubble({ platform: "linux" });
    expect(bubble.show({ mode: "screen-cam", corner: "bottom-left" }).contentProtected).toBe(false);
  });

  test("floating bubble always sits concentric and strictly inside the composited circle (no double bubble on capture)", () => {
    const corners: CameraBubbleCorner[] = ["bottom-left", "bottom-right", "top-left", "top-right"];
    for (const area of [PRIMARY.bounds, SECOND.bounds, { x: -1920, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1280, height: 800 }]) {
      for (const corner of corners) {
        const { cx, cy, radius } = bubbleCircle(area.width, area.height, corner);
        const b = floatingBubbleBounds(area, corner);
        expect(b.width).toBe(b.height);
        expect(b.width).toBeLessThan(radius * 2);
        const centerX = b.x + b.width / 2 - area.x;
        const centerY = b.y + b.height / 2 - area.y;
        expect(Math.abs(centerX - cx)).toBeLessThanOrEqual(1);
        expect(Math.abs(centerY - cy)).toBeLessThanOrEqual(1);
        // Any point of the floating circle is within the composite circle (radius + center rounding slack).
        expect(b.width / 2 + Math.hypot(centerX - cx, centerY - cy)).toBeLessThan(radius);
      }
    }
  });

  test("pushes JPEG preview frames once loaded, with back-pressure, and rejects non-frames", async () => {
    const { bubble, windows } = makeBubble();
    expect(bubble.pushFrame(JPEG)).toBe(false); // no session yet
    bubble.show({ mode: "screen-cam", corner: "bottom-left" });
    const win = windows[0]!;
    expect(bubble.pushFrame(JPEG)).toBe(false); // still loading
    win.finishLoading();
    win.holdScripts = true;
    expect(bubble.pushFrame(JPEG)).toBe(true);
    expect(win.scripts.at(-1)).toContain("__helmBubbleFrame");
    expect(win.scripts.at(-1)).toContain(`data:image/jpeg;base64,${Buffer.from(JPEG).toString("base64")}`);
    expect(bubble.pushFrame(JPEG)).toBe(false); // previous frame still painting → dropped
    win.flushScripts();
    await new Promise((r) => setTimeout(r, 0));
    win.holdScripts = false;
    expect(bubble.pushFrame(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false); // PNG, not ours
    expect(bubble.pushFrame("nope")).toBe(false);
    expect(bubble.pushFrame(new Uint8Array())).toBe(false);
    const tooLarge = new Uint8Array(600 * 1024);
    tooLarge.set([0xff, 0xd8]);
    expect(bubble.pushFrame(tooLarge)).toBe(false);
    expect(bubble.pushFrame(JPEG)).toBe(true); // no frame was in flight, so the bytes were what got rejected
  });

  test("hide on stop/cancel/error drops frames and resets; next session reuses the window; dispose destroys it", async () => {
    const { bubble, windows } = makeBubble();
    bubble.show({ mode: "screen-cam", corner: "bottom-left" });
    const win = windows[0]!;
    win.finishLoading();
    bubble.hide();
    expect(win.visible).toBe(false);
    expect(bubble.isActive).toBe(false);
    expect(win.scripts.at(-1)).toContain("__helmBubbleReset");
    expect(bubble.pushFrame(JPEG)).toBe(false);

    bubble.show({ mode: "screen-cam", corner: "top-right" });
    expect(windows).toHaveLength(1);
    expect(win.visible).toBe(true);

    bubble.dispose();
    expect(win.destroyed).toBe(true);
    expect(bubble.isVisible).toBe(false);
  });

  test("camera-only: the bubble stays on screen for the whole recording, as nothing else shows the person", () => {
    const { bubble, windows } = makeBubble();
    expect(bubble.show({ mode: "camera", corner: "bottom-left" }).visible).toBe(true);
    expect(windows[0]!.visible).toBe(true);
    bubble.hide();
    expect(windows[0]!.visible).toBe(false);
  });

  test("bubble page is self-contained (no remote resources) and mirrors the feed", () => {
    expect(CAMERA_BUBBLE_HTML).not.toMatch(/https?:\/\//);
  });
});

describe("ClipsManager wiring of the bubble", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function makeManager() {
    const dir = mkdtempSync(join(tmpdir(), "helm-clips-mgr-"));
    dirs.push(dir);
    const sent: unknown[] = [];
    const page = { isDestroyed: () => false, webContents: { send: (...args: unknown[]) => sent.push(args) } };
    const opened: string[] = [];
    const manager = new ClipsManager(dir, { page: () => page as never, origin: "http://127.0.0.1:1", token: () => undefined, openPanel: () => { opened.push("panel"); } });
    const calls: string[] = [];
    const bubble = manager.cameraBubble as unknown as Record<string, unknown>;
    bubble.show = (input: unknown) => { calls.push(`show:${JSON.stringify(input)}`); return { ok: true, contentProtected: true, visible: true }; };
    bubble.pushFrame = () => { calls.push("frame"); return true; };
    bubble.hide = () => { calls.push("hide"); };
    bubble.dispose = () => { calls.push("dispose"); };
    return { manager, calls, sent, opened };
  }

  test("HUD idle (stop / cancel / error) hides the bubble", () => {
    const { manager, calls } = makeManager();
    expect(manager.showCameraBubble({ mode: "screen-cam", corner: "bottom-left" })).toMatchObject({ ok: true });
    manager.pushCameraBubbleFrame(JPEG);
    manager.updateHud({ phase: "idle" });
    expect(calls).toEqual([`show:${JSON.stringify({ mode: "screen-cam", corner: "bottom-left" })}`, "frame", "hide"]);
    manager.dispose();
    expect(calls.at(-2)).toBe("hide");
    expect(calls.at(-1)).toBe("dispose");
  });

  test("the hotkey opens the panel, and stops a recording under way; it never starts one", () => {
    const { manager, sent, opened } = makeManager();
    const press = mockGlobalShortcuts.get("CommandOrControl+Shift+2")!;
    press();
    expect([opened, sent]).toEqual([["panel"], []]);
    // As if the controls were up.
    (manager as unknown as { pendingHud: unknown }).pendingHud = { phase: "recording" };
    press();
    expect([opened, sent]).toEqual([["panel"], [["helm-clip-hud-command", { action: "stop" }]]]);
    manager.dispose();
    expect(mockGlobalShortcuts.has("CommandOrControl+Shift+2")).toBe(false);
  });

  test("dispose (app quit) tears the bubble down and refuses new sessions", () => {
    const { manager, calls } = makeManager();
    manager.dispose();
    expect(calls).toContain("dispose");
    expect(manager.showCameraBubble({ mode: "screen-cam", corner: "bottom-left" }).ok).toBe(false);
  });
});

/* ------------------------ 2. Hub auto-upload ------------------------ */

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    data,
  };
}

const NOW = "2026-12-11T10:00:00.000Z";
function clipRecord(patch: Partial<ClipRecord> = {}): ClipRecord {
  return {
    id: "clp_01JAAAAAAAAAAAAAAAAAAAAAAA",
    title: "Checkout bug",
    createdAt: NOW,
    updatedAt: NOW,
    durationMs: 4000,
    mimeType: "video/webm",
    sizeBytes: 100,
    hasAudio: false,
    hasCamera: true,
    hasThumbnail: false,
    trimStartMs: 0,
    transcriptStatus: "none",
    actionItems: [],
    chapters: [],
    ...patch,
  };
}

describe("Clip export", () => {
  test("a title becomes a file name that stays in the folder the person picked", () => {
    expect(fileName("Entire screen · Dec 30, 12:31 PM")).toBe("Entire screen · Dec 30, 12.31 PM");
    expect(fileName("../../.ssh/config")).toBe("-..-.ssh-config");
    expect([fileName("  .hidden"), fileName("..."), fileName("हेल्म")]).toEqual(["hidden", "Clip", "हेल्म"]);
  });

  test("a trim is cut at the time shown, and MP4 gets the even size H.264 needs", () => {
    const webm = exportArgs("/in.webm", "/out.webm", "webm", 1000, 3000), mp4 = exportArgs("/in.webm", "/out.mp4", "mp4");
    expect([webm[webm.indexOf("-ss") + 1], webm[webm.indexOf("-t") + 1]]).toEqual(["1", "2"]);
    expect(webm).not.toContain("copy");
    expect(mp4).toContain("scale=trunc(iw/2)*2:trunc(ih/2)*2");
    expect(mp4).not.toContain("-ss");
  });

  test("a trimmed WebM without ffmpeg fails with a clear message instead of saving the untrimmed recording", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-clips-export-"));
    const manager = new ClipsManager(dir, { page: () => undefined, origin: "http://127.0.0.1:1", token: () => undefined, openPanel: () => {}, ffmpeg: join(dir, "none") });
    try {
      await expect(manager.exportClip({ id: "clp_1", format: "webm", trimStartMs: 1000 })).rejects.toThrow("needs ffmpeg");
      await expect(manager.exportClip({ id: "clp_1", format: "webm", trimEndMs: 1000 })).rejects.toThrow("needs ffmpeg");
      await expect(manager.exportClip({ id: "clp_1", format: "mp4" })).rejects.toThrow("needs ffmpeg");
    } finally {
      manager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Clip recorder: cancelling before capture starts", () => {
  const OPTIONS: ClipRecordOptions = {
    mode: "screen-cam", sourceId: "screen:1", includeMic: true, includeSystemAudio: false,
    bubbleCorner: "bottom-left", countdownSec: 3, autoTranscribe: false,
  };
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const g = globalThis as { window?: unknown; document?: unknown };
  const realWindow = g.window;
  const realDocument = g.document;
  let live = 0;
  let opened = 0;

  function install() {
    live = 0;
    opened = 0;
    g.window = { helmDesktop: { clips: { updateHud: () => {}, showCameraBubble: async () => {}, pushCameraBubbleFrame: () => {}, hideCameraBubble: () => {} } } };
    g.document = { createElement: () => ({ play: async () => {}, getContext: () => null }) };
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: async () => {
      live++;
      opened++;
      return { getTracks: () => [{ stop: () => { live--; } }] };
    } } } });
  }
  afterEach(() => {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    g.window = realWindow;
    g.document = realDocument;
  });
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 1)); };

  test("cancel or stop during the countdown releases every device and allows a new recording", async () => {
    install();
    for (const cancel of [cancelClipRecording, stopClipRecording]) {
      opened = 0;
      const run = startClipRecording(OPTIONS);
      await until(() => getClipRecorderState().phase === "countdown");
      expect(getClipRecorderState().phase).toBe("countdown");
      expect(live).toBe(3);
      cancel();
      await run;
      expect(live).toBe(0);
      expect(opened).toBe(3);
      expect(getClipRecorderState()).toMatchObject({ phase: "idle", countdown: 0 });
    }
  });

  test("cancel while devices are still opening stops what was opened and never starts the countdown", async () => {
    install();
    const run = startClipRecording(OPTIONS);
    cancelClipRecording();
    await run;
    await until(() => live === 0);
    expect(live).toBe(0);
    expect(opened).toBe(1);
    expect(getClipRecorderState().phase).toBe("idle");
  });

  test("a camera that never answers can be cancelled, and doesn't stand in the way of the next try", async () => {
    install();
    const media = (navigator as unknown as { mediaDevices: { getUserMedia: (want: { audio: unknown }) => Promise<unknown> } }).mediaDevices, open = media.getUserMedia;
    let late: (() => void) | undefined, calls = 0;
    media.getUserMedia = (want) => ++calls === 2 ? new Promise((done) => { late = () => { void open(want).then(done); }; }) : open(want);
    const stuck = startClipRecording(OPTIONS);
    await until(() => !!late);
    stopClipRecording();
    await stuck;
    expect(live).toBe(0);
    const next = startClipRecording(OPTIONS);
    await until(() => getClipRecorderState().phase === "countdown");
    late!();
    await Bun.sleep(5);
    // The old one let its camera go again and left the new one alone.
    expect([live, getClipRecorderState().phase]).toEqual([3, "countdown"]);
    cancelClipRecording();
    await next;
    expect(live).toBe(0);
  });

  test("the recording in progress is not offered as a recoverable spool", () => {
    const spool = (id: string, status: DesktopClipSpool["status"]) => ({ id, status }) as DesktopClipSpool;
    const spools = [spool("now", "recording"), spool("crashed", "recording"), spool("failed", "error"), spool("done", "uploaded")];
    expect(recoverableSpools(spools, "now").map((s) => s.id)).toEqual(["crashed", "failed"]);
    expect(recoverableSpools(spools, undefined).map((s) => s.id)).toEqual(["now", "crashed", "failed"]);
    // Sent, but a quit came before its transcript.
    expect(recoverableSpools([{ ...spool("half", "uploaded"), autoTranscribe: true }]).map((s) => s.id)).toEqual(["half"]);
  });
});

describe("Clips: default upload to Helm Hub", () => {
  test("defaults ON when Hub is connected, respects explicit opt-out/in, and is OFF when Hub is disconnected", () => {
    expect(resolveClipHubUpload({ hubConnected: true, pref: undefined })).toBe(true);
    expect(resolveClipHubUpload({ hubConnected: true, pref: "on" })).toBe(true);
    expect(resolveClipHubUpload({ hubConnected: true, pref: "off" })).toBe(false);
    expect(resolveClipHubUpload({ hubConnected: false, pref: undefined })).toBe(false);
    expect(resolveClipHubUpload({ hubConnected: false, pref: "on" })).toBe(false);
    expect(isHubConnected({ connected: true })).toBe(true);
    expect(isHubConnected({ connected: false })).toBe(false);
    expect(isHubConnected(null)).toBe(false);
  });

  test("only an explicit toggle is persisted; garbage values read as unset", () => {
    const storage = memoryStorage();
    expect(readClipHubUploadPref(storage)).toBeUndefined();
    saveClipHubUploadPref(false, storage);
    expect(storage.data.get(CLIP_HUB_UPLOAD_PREF_KEY)).toBe("off");
    expect(readClipHubUploadPref(storage)).toBe("off");
    saveClipHubUploadPref(true, storage);
    expect(readClipHubUploadPref(storage)).toBe("on");
    expect(readClipHubUploadPref(memoryStorage({ [CLIP_HUB_UPLOAD_PREF_KEY]: "maybe" }))).toBeUndefined();
    const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(readClipHubUploadPref(throwing)).toBeUndefined();
    expect(() => saveClipHubUploadPref(true, throwing)).not.toThrow();
  });

  test("publish uploads via the pod, returns the Hub link, and copies it", async () => {
    const uploaded = clipRecord({ hubShare: { status: "uploaded", watchUrl: "https://hub.acme.dev/c/tok123", hubClipId: "hcl_1", updatedAt: NOW } });
    const calls: { method: string; params: unknown }[] = [];
    const callSystem = (async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { clip: uploaded };
    }) as unknown as CallSystemFn;
    const notes: string[] = [];
    const copied: string[] = [];
    const res = await publishClipToHub(clipRecord(), { callSystem, notify: (m) => notes.push(m), copy: async (t) => { copied.push(t); } });
    expect(calls).toEqual([{ method: "clips.publishToHub", params: { id: uploaded.id } }]);
    expect(res).toMatchObject({ ok: true, clip: { hubShare: { watchUrl: "https://hub.acme.dev/c/tok123" } } });
    expect(copied).toEqual(["https://hub.acme.dev/c/tok123"]);
    expect(notes[0]).toContain("link copied");
  });

  test("a Hub failure never throws, keeps the pod clip, and surfaces the error state for Retry", async () => {
    const errored = clipRecord({ hubShare: { status: "error", error: "hub POST /api/clips failed (413)", updatedAt: NOW } });
    const callSystem = (async (method: string) => {
      if (method === "clips.publishToHub") throw new Error("hub POST /api/clips failed (413)");
      if (method === "clips.get") return { clip: errored };
      throw new Error(`unexpected ${method}`);
    }) as unknown as CallSystemFn;
    const notes: string[] = [];
    const copied: string[] = [];
    const res = await publishClipToHub(clipRecord(), { callSystem, notify: (m) => notes.push(m), copy: async (t) => { copied.push(t); } });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("413");
    expect(res.clip?.hubShare?.status).toBe("error");
    expect(res.clip?.id).toBe(errored.id);
    expect(copied).toEqual([]);
    expect(notes[0]).toContain("still saved on your pod");
  });

  test("clipboard failure still reports a successful upload", async () => {
    const uploaded = clipRecord({ hubShare: { status: "uploaded", watchUrl: "https://hub.acme.dev/c/x", updatedAt: NOW } });
    const callSystem = (async () => ({ clip: uploaded })) as unknown as CallSystemFn;
    const notes: string[] = [];
    const res = await publishClipToHub(clipRecord(), { callSystem, notify: (m) => notes.push(m), copy: async () => { throw new Error("no focus"); } });
    expect(res.ok).toBe(true);
    expect(notes[0]).toBe(`Uploaded "${uploaded.title}" to Hub`);
  });

  test("finished clip shows Hub link + copy when uploaded, Retry on failure, Upload when connected, nothing when Hub is off", () => {
    const uploaded = renderToStaticMarkup(
      <ClipHubShareBar clip={clipRecord({ hubShare: { status: "uploaded", watchUrl: "https://hub.acme.dev/c/tok", updatedAt: NOW } })} hubConnected onUpdated={() => {}} />,
    );
    expect(uploaded).toContain("Uploaded to Hub");
    expect(uploaded).toContain("https://hub.acme.dev/c/tok");
    expect(uploaded).toContain("Copy Hub link");
    expect(uploaded).toContain('data-clip-hub-share="uploaded"');

    const failed = renderToStaticMarkup(
      <ClipHubShareBar clip={clipRecord({ hubShare: { status: "error", error: "boom", updatedAt: NOW } })} hubConnected onUpdated={() => {}} />,
    );
    expect(failed).toContain("Hub upload failed");
    expect(failed).toContain("safe on your pod");
    expect(failed).toContain("Retry");

    const notYet = renderToStaticMarkup(<ClipHubShareBar clip={clipRecord()} hubConnected onUpdated={() => {}} />);
    expect(notYet).toContain("Upload to Hub");

    expect(renderToStaticMarkup(<ClipHubShareBar clip={clipRecord()} hubConnected={false} onUpdated={() => {}} />)).toBe("");
  });
});
