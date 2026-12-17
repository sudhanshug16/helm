import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMockElectron } from "./mock-electron";
import {
  MIC_PROFILES_STORAGE_KEY, rememberMicForCurrentSetup, resolveActiveDictationMic, readMicProfiles, shortMicLabel,
} from "../lib/mic-profiles";
import type { DesktopDictationHudState } from "../lib/desktop-bridge";

installMockElectron();

/* ------------------------------ shared fakes ------------------------------ */

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  },
});

const MACBOOK = { deviceId: "mic_mb", label: "MacBook Air Microphone" };
const AIRPODS = { deviceId: "mic_ap", label: "AirPods Pro (Bluetooth)" };
const YETI = { deviceId: "mic_yeti", label: "Blue Yeti USB" };

describe("temporary microphone override (mic-profiles)", () => {
  afterEach(() => storage.clear());

  test("a connected temporary mic wins without touching the saved setup default; a disconnected one falls back", () => {
    const desk = [MACBOOK, AIRPODS];
    rememberMicForCurrentSetup(desk, MACBOOK);
    const saved = storage.get(MIC_PROFILES_STORAGE_KEY);

    const base = resolveActiveDictationMic(desk, readMicProfiles(), null);
    expect(base).toMatchObject({ device: MACBOOK, defaultDevice: MACBOOK, isTemporary: false, override: null });

    const temp = resolveActiveDictationMic(desk, readMicProfiles(), { deviceId: AIRPODS.deviceId, label: AIRPODS.label });
    expect(temp).toMatchObject({ device: AIRPODS, defaultDevice: MACBOOK, isTemporary: true, override: { deviceId: "mic_ap" } });
    expect(storage.get(MIC_PROFILES_STORAGE_KEY)).toBe(saved);

    // Headphones back in the case: override dropped, setup default used.
    const gone = resolveActiveDictationMic([MACBOOK], readMicProfiles(), { deviceId: AIRPODS.deviceId, label: AIRPODS.label });
    expect(gone).toMatchObject({ device: MACBOOK, isTemporary: false, override: null, overrideDisconnected: true });

    // Picking the setup default is a reset.
    const same = resolveActiveDictationMic(desk, readMicProfiles(), { deviceId: MACBOOK.deviceId, label: MACBOOK.label });
    expect(same).toMatchObject({ device: MACBOOK, isTemporary: false, override: null, overrideDisconnected: false });

    // A rotated deviceId still matches by label.
    const rotated = resolveActiveDictationMic([MACBOOK, { ...AIRPODS, deviceId: "mic_ap_2" }], readMicProfiles(), { deviceId: "mic_ap", label: AIRPODS.label });
    expect(rotated.device?.deviceId).toBe("mic_ap_2");
  });

  test("a temporary mic bypasses a disconnected pinned profile, and short labels drop OS suffixes", () => {
    rememberMicForCurrentSetup([MACBOOK, YETI, AIRPODS], YETI);
    const noYeti = [MACBOOK, AIRPODS];
    // Different hardware fingerprint: no saved setup → first mic is the default.
    expect(resolveActiveDictationMic(noYeti, readMicProfiles(), null).device).toEqual(MACBOOK);
    expect(resolveActiveDictationMic(noYeti, readMicProfiles(), { deviceId: "mic_ap", label: "" }).isTemporary).toBe(true);
    expect(shortMicLabel("AirPods Pro (Bluetooth)")).toBe("AirPods Pro");
    expect(shortMicLabel("Default - MacBook Air Microphone (Built-in)")).toBe("MacBook Air Microphone");
    expect(shortMicLabel("Jabra Evolve2 Hands-Free AG Audio")).toBe("Jabra Evolve2");
    expect(shortMicLabel("")).toBe("Microphone");
  });
});

/* ------------------------ live mid-recording hot-swap ------------------------ */

class FakeTrack {
  stopped = false;
  private ended: Array<() => void> = [];
  constructor(readonly deviceId: string, readonly label: string) {}
  stop() { this.stopped = true; }
  getSettings() { return { deviceId: this.deviceId }; }
  addEventListener(type: string, cb: () => void) { if (type === "ended") this.ended.push(cb); }
  end() { for (const cb of this.ended) cb(); }
}

class FakeStream {
  readonly tracks: FakeTrack[];
  constructor(readonly deviceId: string, label: string) { this.tracks = [new FakeTrack(deviceId, label)]; }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks; }
}

class FakeNode {
  connections: unknown[] = [];
  disconnected = false;
  constructor(readonly stream?: FakeStream) {}
  connect(node: unknown) { this.connections.push(node); }
  disconnect() { this.disconnected = true; this.connections = []; }
}

class FakeAnalyser extends FakeNode {
  fftSize = 2048;
  getByteTimeDomainData(arr: Uint8Array) { arr.fill(140); }
}

class FakeDestination extends FakeNode {
  channelCount = 2;
  channelCountMode = "max";
  constructor() { super(new FakeStream("destination", "Web Audio")); }
}

const contexts: FakeAudioContext[] = [];
class FakeAudioContext {
  state = "running";
  sources: FakeNode[] = [];
  analyser = new FakeAnalyser();
  destination = new FakeDestination();
  options: unknown;
  constructor(options?: unknown) { this.options = options; contexts.push(this); }
  createMediaStreamSource(stream: FakeStream) { const node = new FakeNode(stream); this.sources.push(node); return node; }
  createAnalyser() { return this.analyser; }
  createMediaStreamDestination() { return this.destination; }
  async resume() {}
  async close() { this.state = "closed"; }
}

const recorders: FakeRecorder[] = [];
class FakeRecorder {
  static isTypeSupported() { return true; }
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  private stopListeners: Array<() => void> = [];
  constructor(readonly stream: unknown, readonly options?: unknown) { recorders.push(this); }
  start() { this.state = "recording"; }
  stop() { this.state = "inactive"; for (const cb of this.stopListeners) cb(); }
  addEventListener(type: string, cb: () => void) { if (type === "stop") this.stopListeners.push(cb); }
  emit(text: string) { this.ondataavailable?.({ data: new Blob([text]) }); }
}

class FakeFileReader {
  result: string | null = null;
  error: Error | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((buf) => {
      this.result = `data:application/octet-stream;base64,${Buffer.from(buf).toString("base64")}`;
      this.onloadend?.();
    });
  }
}

describe("Dictation Pill mic switch while recording (Web Audio graph)", () => {
  const live = [MACBOOK, AIRPODS];
  let devices = [...live];
  const failing = new Set<string>();
  const opened: Array<{ deviceId?: string; stream: FakeStream }> = [];
  const chunks: string[] = [];
  const hud: DesktopDictationHudState[] = [];
  const deviceListeners = new Set<() => void>();
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const g = globalThis as Record<string, unknown>;

  beforeAll(() => {
    for (const key of ["window", "MediaRecorder", "AudioContext", "FileReader", "navigator"]) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    const bridge = {
      dictation: {
        updateHud: (state: DesktopDictationHudState) => { hud.push(state); },
        startSpool: async (input: { id: string }) => ({ id: input.id, audioPath: `/tmp/${input.id}.webm` }),
        appendSpoolChunk: async (input: { chunkBase64: string }) => { chunks.push(Buffer.from(input.chunkBase64, "base64").toString()); return { bytes: 0 }; },
        deleteSpool: async () => ({ ok: true }),
      },
    };
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { helmDesktop: bridge } });
    Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, writable: true, value: FakeRecorder });
    Object.defineProperty(globalThis, "AudioContext", { configurable: true, writable: true, value: FakeAudioContext });
    Object.defineProperty(globalThis, "FileReader", { configurable: true, writable: true, value: FakeFileReader });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          enumerateDevices: async () => devices.map((d) => ({ ...d, kind: "audioinput", groupId: "" })),
          getUserMedia: async ({ audio }: { audio: MediaTrackConstraints }) => {
            const exact = (audio.deviceId as { exact?: string } | undefined)?.exact;
            if (exact && failing.has(exact)) throw Object.assign(new Error("Could not start audio source"), { name: "NotReadableError" });
            const device = devices.find((d) => d.deviceId === exact) ?? devices[0]!;
            const stream = new FakeStream(device.deviceId, device.label);
            opened.push({ deviceId: exact, stream });
            return stream;
          },
          addEventListener: (type: string, cb: () => void) => { if (type === "devicechange") deviceListeners.add(cb); },
          removeEventListener: (type: string, cb: () => void) => { if (type === "devicechange") deviceListeners.delete(cb); },
        },
      },
    });
  });

  afterAll(() => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete g[key];
    }
    storage.clear();
  });

  const flush = () => new Promise((r) => setTimeout(r, 10));

  test("switches to a temporary mic mid-recording without stopping MediaRecorder or the spool, and survives a failed switch", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ rawCapture: true } as never);
    rememberMicForCurrentSetup(live, MACBOOK);
    const savedProfiles = storage.get(MIC_PROFILES_STORAGE_KEY);

    await rec.startDictation();
    const recorder = recorders.at(-1)!;
    const ctx = contexts.at(-1)!;
    expect(rec.isDictationRecording()).toBe(true);
    // Records the Web Audio destination, not the raw mic, so the mic can change underneath it.
    expect(recorder.stream).toBe(ctx.destination.stream);
    expect(ctx.options).toEqual({ sinkId: { type: "none" } });
    expect(ctx.destination.channelCount).toBe(1);
    expect(opened.at(-1)!.deviceId).toBe("mic_mb");
    const first = ctx.sources[0]!;
    expect(first.connections).toEqual([ctx.analyser, ctx.destination]);
    expect(rec.getDictationState().mic).toMatchObject({ activeId: "mic_mb", defaultId: "mic_mb", isTemporary: false });
    expect(deviceListeners.size).toBe(1);

    recorder.emit("chunk-1");
    await rec.switchDictationMic("mic_ap");
    recorder.emit("chunk-2");
    await flush();

    expect(recorder.state).toBe("recording");
    expect(recorders.at(-1)).toBe(recorder);
    expect(opened.at(-1)!.deviceId).toBe("mic_ap");
    expect(first.disconnected).toBe(true);
    expect(opened.at(-2)!.stream.tracks[0]!.stopped).toBe(true);
    expect(ctx.sources[1]!.connections).toEqual([ctx.analyser, ctx.destination]);
    expect(chunks).toEqual(["chunk-1", "chunk-2"]);
    expect(rec.getTemporaryMic()).toMatchObject({ deviceId: "mic_ap" });
    expect(rec.getDictationState().mic).toMatchObject({ activeId: "mic_ap", defaultId: "mic_mb", isTemporary: true });
    expect(hud.at(-1)!.mic).toMatchObject({ activeId: "mic_ap", isTemporary: true });
    // Saved setup default untouched.
    expect(storage.get(MIC_PROFILES_STORAGE_KEY)).toBe(savedProfiles);

    // A mic that will not open: stay on AirPods, report a non-fatal note.
    devices = [...live, YETI];
    failing.add("mic_yeti");
    const before = opened.length;
    await rec.switchDictationMic("mic_yeti");
    expect(opened.length).toBe(before);
    expect(recorder.state).toBe("recording");
    expect(ctx.sources[1]!.disconnected).toBe(false);
    expect(rec.getTemporaryMic()).toMatchObject({ deviceId: "mic_ap" });
    expect(rec.getDictationState().mic).toMatchObject({ activeId: "mic_ap", isTemporary: true, error: "Couldn't open Blue Yeti USB" });

    // Headphones back in the case mid-recording: the track ends and the setup default takes over, still recording.
    devices = [MACBOOK];
    opened.at(-1)!.stream.tracks[0]!.end();
    await flush();
    expect(recorder.state).toBe("recording");
    expect(opened.at(-1)!.deviceId).toBe("mic_mb");
    expect(rec.getTemporaryMic()).toBeNull();
    expect(rec.getDictationState().mic).toMatchObject({ activeId: "mic_mb", isTemporary: false });

    await rec.cancelDictation();
    expect(deviceListeners.size).toBe(0);
    expect(ctx.state).toBe("closed");
  });

  test("the temporary mic persists across dictations, resets via null or the setup default, and never writes profiles", async () => {
    const rec = await import("../lib/dictation-recorder");
    devices = [...live];
    failing.clear();
    rememberMicForCurrentSetup(live, MACBOOK);
    const savedProfiles = storage.get(MIC_PROFILES_STORAGE_KEY);

    await rec.switchDictationMic("mic_ap");
    expect(rec.getTemporaryMic()).toMatchObject({ deviceId: "mic_ap" });
    for (let i = 0; i < 2; i++) {
      await rec.startDictation();
      expect(opened.at(-1)!.deviceId).toBe("mic_ap");
      await rec.cancelDictation();
    }
    expect(rec.setTemporaryMic("mic_mb")).toBeNull();
    expect(rec.setTemporaryMic("mic_ap")).toMatchObject({ deviceId: "mic_ap" });
    expect(rec.setTemporaryMic(null)).toBeNull();

    // Disconnected between dictations: the next one falls back to the setup default.
    rec.setTemporaryMic("mic_ap");
    devices = [MACBOOK];
    await rec.startDictation();
    expect(opened.at(-1)!.deviceId).toBe("mic_mb");
    expect(rec.getTemporaryMic()).toBeNull();
    await rec.cancelDictation();
    expect(storage.get(MIC_PROFILES_STORAGE_KEY)).toBe(savedProfiles);
  });

  test("without MediaStreamAudioDestinationNode it records the mic directly and applies a switch next time", async () => {
    const rec = await import("../lib/dictation-recorder");
    devices = [...live];
    rec.setTemporaryMic(null);
    const original = FakeAudioContext.prototype.createMediaStreamDestination;
    (FakeAudioContext.prototype as { createMediaStreamDestination?: unknown }).createMediaStreamDestination = undefined;
    try {
      await rec.startDictation();
      const recorder = recorders.at(-1)!;
      expect(recorder.stream).toBe(opened.at(-1)!.stream);
      const count = opened.length;
      await rec.switchDictationMic("mic_ap");
      expect(opened.length).toBe(count);
      expect(recorder.state).toBe("recording");
      expect(rec.getTemporaryMic()).toMatchObject({ deviceId: "mic_ap" });
      await rec.cancelDictation();
    } finally {
      FakeAudioContext.prototype.createMediaStreamDestination = original;
      rec.setTemporaryMic(null);
    }
  });
});

/* ----------------------------- HUD geometry ----------------------------- */

describe("Dictation Pill geometry & drag", () => {
  test("the mic list opens down when it fits, else up, with the pill row at the exact same screen point", async () => {
    const { dictationHudBounds, dictationHudAnchor, dictationHudPopoverHeight, HUD_PILL_HEIGHT, HUD_WIDTH } = await import("../../electron/dictation-hud-html");
    const work = { x: 0, y: 24, width: 1280, height: 800 };
    const pop = dictationHudPopoverHeight(3, false);
    expect(pop).toBeGreaterThan(90);
    expect(dictationHudPopoverHeight(40, true)).toBe(dictationHudPopoverHeight(6, true));
    expect(dictationHudPopoverHeight(0, false)).toBe(dictationHudPopoverHeight(1, false));

    const top = dictationHudBounds({ x: 400, y: 100 }, work, pop);
    expect(top).toEqual({ x: 400, y: 100, width: HUD_WIDTH, height: HUD_PILL_HEIGHT + pop, direction: "down" });
    expect(dictationHudAnchor(top, { direction: top.direction, popoverHeight: pop })).toEqual({ x: 400, y: 100 });

    const bottom = dictationHudBounds({ x: 460, y: 746 }, work, pop);
    expect(bottom).toEqual({ x: 460, y: 746 - pop, width: HUD_WIDTH, height: HUD_PILL_HEIGHT + pop, direction: "up" });
    expect(dictationHudAnchor(bottom, { direction: "up", popoverHeight: pop })).toEqual({ x: 460, y: 746 });

    // Neither side fits: the roomier side, pill still anchored.
    const tiny = dictationHudBounds({ x: 0, y: 60 }, { x: 0, y: 0, width: 800, height: 150 }, 200);
    expect(tiny.direction).toBe("up");
    expect(dictationHudAnchor(tiny, { direction: tiny.direction, popoverHeight: 200 })).toEqual({ x: 0, y: 60 });
    expect(dictationHudBounds({ x: 5, y: 6 }, work, 0)).toEqual({ x: 5, y: 6, width: HUD_WIDTH, height: HUD_PILL_HEIGHT, direction: "down" });
  });

  test("drags start only on the pill outside [data-no-drag]; no Chromium drag region except on Wayland", async () => {
    const { dictationHudCanDrag, dictationHudDragMode, hudHtml } = await import("../../electron/dictation-hud-html");
    const layout = { pill: { x: 10, y: 8, width: 300, height: 40 }, noDrag: [{ x: 270, y: 13, width: 30, height: 30 }] };
    expect(dictationHudCanDrag(40, 20, layout)).toBe(true);
    expect(dictationHudCanDrag(280, 20, layout)).toBe(false);
    expect(dictationHudCanDrag(5, 20, layout)).toBe(false);
    expect(dictationHudCanDrag(40, 20, undefined)).toBe(false);

    expect(dictationHudDragMode("darwin", { waylandDisplay: "wayland-0" })).toBe("pointer");
    expect(dictationHudDragMode("win32", {})).toBe("pointer");
    expect(dictationHudDragMode("linux", {})).toBe("pointer");
    expect(dictationHudDragMode("linux", { waylandDisplay: "wayland-0", ozonePlatform: "x11" })).toBe("pointer");
    expect(dictationHudDragMode("linux", { waylandDisplay: "wayland-0" })).toBe("native");

    const page = hudHtml(false);
    expect(page).not.toContain("app-region");
    expect(page).toContain("data-no-drag");
    expect(page).toContain("helmDictationHud");
    expect(page).not.toContain("executeJavaScript");
    // ASCII only (unicode goes in as escapes).
    expect(/^[\x00-\x7f]*$/.test(page)).toBe(true);
    expect(hudHtml(true)).toContain("-webkit-app-region: drag");
  });

  test("parseHudLayout rejects malformed layouts", async () => {
    const { parseHudLayout } = await import("../../electron/dictation");
    expect(parseHudLayout({ pill: { x: 1, y: 2, width: 3, height: 4 }, noDrag: [{ x: 1, y: 1, width: 1, height: 1 }, { x: "a" }] }))
      .toEqual({ pill: { x: 1, y: 2, width: 3, height: 4 }, noDrag: [{ x: 1, y: 1, width: 1, height: 1 }] });
    expect(parseHudLayout({ pill: { x: Number.NaN, y: 0, width: 1, height: 1 }, noDrag: [] })).toBeUndefined();
    expect(parseHudLayout({ pill: { x: 0, y: 0, width: 1, height: 1 } })).toBeUndefined();
    expect(parseHudLayout(null)).toBeUndefined();
  });
});

/* ------------------- DictationManager HUD (electron mocked) ------------------- */

describe("DictationManager pill: never focuses Helm, drags itself, mic list in-panel", () => {
  const work = { x: 0, y: 24, width: 1280, height: 800 };
  const display = { id: 7, workArea: work, bounds: { x: 0, y: 0, width: 1280, height: 832 } };
  let cursor = { x: 0, y: 0 };
  const screenApi = {
    getAllDisplays: () => [display],
    getCursorScreenPoint: () => cursor,
    getDisplayNearestPoint: () => display,
    getDisplayMatching: () => display,
  };

  const fakeHud = () => {
    const wcHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    let bounds = { x: 0, y: 0, width: 360, height: 56 };
    let visible = false;
    const calls = { focus: 0, show: 0, showInactive: 0, moves: 0 };
    let options: Electron.BrowserWindowConstructorOptions | undefined;
    const webContents = {
      on: (event: string, cb: (...args: unknown[]) => void) => { (wcHandlers[event] ??= []).push(cb); },
      setWindowOpenHandler: () => {},
      send: (channel: string, payload: Record<string, unknown>) => { sent.push({ channel, payload }); },
      isDestroyed: () => false,
      executeJavaScript: async () => {},
    };
    const win = {
      webContents,
      isDestroyed: () => false,
      isVisible: () => visible,
      showInactive: () => { visible = true; calls.showInactive++; },
      show: () => { visible = true; calls.show++; },
      focus: () => { calls.focus++; },
      hide: () => { visible = false; },
      destroy: () => {},
      on: () => {},
      setAlwaysOnTop: () => {},
      setVisibleOnAllWorkspaces: () => {},
      loadURL: async () => {},
      getPosition: () => [bounds.x, bounds.y],
      getBounds: () => ({ ...bounds }),
      setPosition: (x: number, y: number) => { bounds = { ...bounds, x, y }; calls.moves++; },
      setBounds: (b: typeof bounds) => { bounds = { ...b }; },
    };
    return {
      create: (opts: Electron.BrowserWindowConstructorOptions) => { options = opts; return win as never; },
      options: () => options,
      webContents,
      fire: (event: string, ...args: unknown[]) => { for (const cb of wcHandlers[event] ?? []) cb(...args); },
      bounds: () => bounds,
      sent,
      calls,
    };
  };

  const fakeMain = () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    let focused = 0;
    const win = {
      isDestroyed: () => false,
      isFocused: () => false,
      focus: () => { focused++; },
      show: () => { focused++; },
      webContents: { send: (channel: string, payload: unknown) => { sent.push({ channel, payload }); } },
    };
    return { win, sent, focused: () => focused };
  };

  const mic = { activeId: "mic_mb", defaultId: "mic_mb", isTemporary: false, devices: [MACBOOK, AIRPODS, YETI] };
  const listening: DesktopDictationHudState = { phase: "listening", level: 0.3, durationMs: 1000, mode: "dictate", mic };
  const mouse = (type: string, x: number, y: number, button: string | undefined = "left") => ({ type, x, y, button, modifiers: [] });
  let spoolDir = "";
  afterEach(() => { if (spoolDir) rmSync(spoolDir, { recursive: true, force: true }); });

  test("non-activating panel; pointer drag skips the mic button; list opens upward near the bottom; saves the pill anchor", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const { EVENTS } = await import("../../electron/channels");
    const { dictationHudPopoverHeight } = await import("../../electron/dictation-hud-html");
    spoolDir = mkdtempSync(join(tmpdir(), "helm-hud-"));
    const hud = fakeHud();
    const main = fakeMain();
    const manager = new DictationManager(main.win as never, {
      platform: "darwin",
      spoolDir,
      screen: screenApi as never,
      createHudWindow: hud.create,
      hudPreloadPath: join(import.meta.dir, "..", "..", "electron/dictation-hud-preload.ts"),
    });

    cursor = { x: 600, y: 400 };
    manager.updateHud(listening);
    expect(hud.options()).toMatchObject({ type: "panel", focusable: false, acceptFirstMouse: true, show: false, frame: false });
    expect(hud.options()!.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false });
    expect(hud.options()!.webPreferences!.preload).toContain("dictation-hud-preload");
    expect(hud.calls.showInactive).toBe(1);
    expect(hud.bounds()).toEqual({ x: 460, y: 746, width: 360, height: 56 });

    hud.fire("did-finish-load");
    expect(hud.sent.at(-1)).toMatchObject({ channel: EVENTS.dictationHudState, payload: { phase: "listening", picker: { open: false }, mic } });

    // Only the HUD's own page may act.
    manager.handleHudAction({} as never, { op: "toggle-mics" });
    expect(hud.bounds().height).toBe(56);
    manager.handleHudAction(hud.webContents as never, { op: "layout", pill: { x: 10, y: 8, width: 300, height: 40 }, noDrag: [{ x: 270, y: 13, width: 30, height: 30 }] });

    // Mouse down on the mic button: no drag.
    cursor = { x: 740, y: 766 };
    hud.fire("before-mouse-event", {}, mouse("mouseDown", 280, 20));
    cursor = { x: 640, y: 700 };
    hud.fire("before-mouse-event", {}, mouse("mouseMove", 180, -46));
    hud.fire("before-mouse-event", {}, mouse("mouseUp", 180, -46));
    expect(hud.calls.moves).toBe(0);

    // A 1px jitter click on the pill does not nudge it.
    cursor = { x: 510, y: 766 };
    hud.fire("before-mouse-event", {}, mouse("mouseDown", 50, 20));
    cursor = { x: 511, y: 767 };
    hud.fire("before-mouse-event", {}, mouse("mouseMove", 51, 21));
    expect(hud.calls.moves).toBe(0);
    // Real drag: the window follows the cursor, keeping the grab offset.
    cursor = { x: 410, y: 786 };
    hud.fire("before-mouse-event", {}, mouse("mouseMove", -50, 40));
    hud.fire("before-mouse-event", {}, mouse("mouseUp", -50, 40));
    expect(hud.bounds()).toMatchObject({ x: 360, y: 766 });
    cursor = { x: 600, y: 600 };
    hud.fire("before-mouse-event", {}, mouse("mouseMove", 0, 0, undefined));
    expect(hud.bounds()).toMatchObject({ x: 360, y: 766 });

    // Open the mic list near the bottom of the screen: grows upward, pill stays at (360, 766).
    manager.handleHudAction(hud.webContents as never, { op: "toggle-mics" });
    const pop = dictationHudPopoverHeight(3, false);
    expect(main.sent.at(-1)).toEqual({ channel: EVENTS.dictationRequestMics, payload: {} });
    expect(hud.bounds()).toEqual({ x: 360, y: 766 - pop, width: 360, height: 56 + pop });
    expect(hud.sent.at(-1)!.payload).toMatchObject({ picker: { open: true, direction: "up" } });

    // A drag while open still tracks the pill, not the expanded window's top-left (the page re-reports
    // its layout with the pill now at the bottom of the window).
    manager.handleHudAction(hud.webContents as never, { op: "layout", pill: { x: 10, y: pop + 8, width: 300, height: 40 }, noDrag: [{ x: 30, y: 4, width: 300, height: pop - 8 }] });
    cursor = { x: 400, y: 790 };
    hud.fire("before-mouse-event", {}, mouse("mouseDown", 40, pop + 24));
    cursor = { x: 420, y: 790 };
    hud.fire("before-mouse-event", {}, mouse("mouseMove", 60, pop + 24));
    hud.fire("before-mouse-event", {}, mouse("mouseUp", 60, pop + 24));
    expect(hud.bounds()).toMatchObject({ x: 380, y: 766 - pop });

    // Hidden while expanded: saves the pill's anchor and collapses back around it.
    manager.updateHud({ phase: "idle" });
    expect(JSON.parse(readFileSync(join(spoolDir, ".hud-position"), "utf8"))).toEqual({ displayId: 7, left: 380, top: 742 });
    expect(hud.bounds()).toEqual({ x: 380, y: 766, width: 360, height: 56 });

    // Next show lands on the saved pill position.
    manager.updateHud(listening);
    expect(hud.bounds()).toEqual({ x: 380, y: 766, width: 360, height: 56 });

    // Picking a mic: sent to the shell, list collapses.
    manager.handleHudAction(hud.webContents as never, { op: "toggle-mics" });
    expect(hud.bounds().height).toBeGreaterThan(56);
    manager.handleHudAction(hud.webContents as never, { op: "select-mic", deviceId: "mic_ap" });
    expect(main.sent.at(-1)).toEqual({ channel: EVENTS.dictationSelectMic, payload: { deviceId: "mic_ap" } });
    expect(hud.bounds()).toEqual({ x: 380, y: 766, width: 360, height: 56 });
    manager.handleHudAction(hud.webContents as never, { op: "select-mic", deviceId: null });
    expect(main.sent.at(-1)).toEqual({ channel: EVENTS.dictationSelectMic, payload: { deviceId: null } });
    const count = main.sent.length;
    manager.handleHudAction(hud.webContents as never, { op: "select-mic", deviceId: 42 });
    expect(main.sent.length).toBe(count);

    // Recording stops while the list is open: it closes.
    manager.handleHudAction(hud.webContents as never, { op: "toggle-mics" });
    expect(hud.bounds().height).toBeGreaterThan(56);
    manager.updateHud({ phase: "transcribing", mode: "dictate" });
    expect(hud.bounds()).toEqual({ x: 380, y: 766, width: 360, height: 56 });
    manager.handleHudAction(hud.webContents as never, { op: "toggle-mics" });
    expect(hud.bounds().height).toBe(56);

    // Nothing here ever focused, showed (activated) the HUD or Helm's main window.
    expect(hud.calls.focus).toBe(0);
    expect(hud.calls.show).toBe(0);
    expect(main.focused()).toBe(0);
    manager.dispose();
  });

  test("pill follows a focused Helm window's display and re-joins the current macOS Space on each new recording", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const primary = { id: 1, workArea: { x: 0, y: 24, width: 1280, height: 800 }, bounds: { x: 0, y: 0, width: 1280, height: 832 } };
    const secondary = { id: 2, workArea: { x: 1280, y: 0, width: 1920, height: 1080 }, bounds: { x: 1280, y: 0, width: 1920, height: 1080 } };
    const contains = (d: typeof primary, p: { x: number; y: number }) => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width && p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height;
    const multiScreen = {
      getAllDisplays: () => [primary, secondary],
      getCursorScreenPoint: () => cursor,
      getDisplayNearestPoint: (p: { x: number; y: number }) => (contains(secondary, p) ? secondary : primary),
      getDisplayMatching: (r: { x: number; y: number }) => (contains(secondary, r) ? secondary : primary),
    };
    spoolDir = mkdtempSync(join(tmpdir(), "helm-hud-"));
    writeFileSync(join(spoolDir, ".hud-position"), JSON.stringify({ displayId: 1, left: 100, top: 100 }));
    const hud = fakeHud();
    const workspaces: unknown[] = [];
    const onTop: unknown[] = [];
    let focused: unknown = null;
    let hudWin: { setPosition: (x: number, y: number) => void } | undefined;
    const main = fakeMain();
    const manager = new DictationManager(main.win as never, {
      platform: "darwin",
      spoolDir,
      screen: multiScreen as never,
      createHudWindow: (opts) => {
        const win = hud.create(opts) as unknown as Record<string, unknown>;
        win.setVisibleOnAllWorkspaces = (...args: unknown[]) => { workspaces.push(args); };
        win.setAlwaysOnTop = (...args: unknown[]) => { onTop.push(args); };
        hudWin = win as never;
        return win as never;
      },
      getFocusedWindow: () => focused as never,
    });

    // Cursor on primary, but a focused Helm window on the secondary display wins.
    cursor = { x: 300, y: 300 };
    focused = { isDestroyed: () => false, getBounds: () => ({ x: 1500, y: 100, width: 1200, height: 800 }) };
    manager.updateHud(listening);
    expect(hud.bounds()).toEqual({ x: 1280 + 780, y: 1002, width: 360, height: 56 });

    // No focused Helm window: cursor display, using the drag saved on display 1.
    manager.updateHud({ phase: "done", mode: "dictate" });
    manager.updateHud({ phase: "idle" });
    focused = null;
    manager.updateHud(listening);
    expect(hud.bounds()).toEqual({ x: 100, y: 124, width: 360, height: 56 });

    // Pill still visible from the `done` timer when the next recording starts on display 2's Space:
    // re-positioned there and re-joined to all workspaces before showInactive.
    manager.updateHud({ phase: "done", mode: "dictate" });
    workspaces.length = 0;
    onTop.length = 0;
    const shows = hud.calls.showInactive;
    cursor = { x: 2000, y: 500 };
    manager.updateHud(listening);
    expect(hud.bounds()).toEqual({ x: 1280 + 780, y: 1002, width: 360, height: 56 });
    expect(workspaces).toEqual([[true, { visibleOnFullScreen: true, skipTransformProcessType: true }]]);
    expect(onTop).toEqual([[true, "screen-saver"]]);
    expect(hud.calls.showInactive).toBe(shows + 1);

    // Level updates while listening never re-position (a drag in progress is never snapped back).
    hud.calls.moves = 0;
    cursor = { x: 300, y: 300 };
    manager.updateHud({ ...listening, level: 0.9 });
    expect(hud.bounds()).toEqual({ x: 1280 + 780, y: 1002, width: 360, height: 56 });
    expect(workspaces.length).toBe(1);

    // A 1-2px rounding delta on hide never saves a spurious drag position.
    hudWin!.setPosition(2062, 1001);
    manager.updateHud({ phase: "idle" });
    expect(JSON.parse(readFileSync(join(spoolDir, ".hud-position"), "utf8"))).toEqual({ displayId: 1, left: 100, top: 100 });
    manager.dispose();
  });

  test("Windows / Linux X11 builds a plain non-focusable window with pointer drag", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const hud = fakeHud();
    const main = fakeMain();
    const manager = new DictationManager(main.win as never, { platform: "win32", spoolDir: "/nonexistent", screen: screenApi as never, createHudWindow: hud.create });
    manager.updateHud(listening);
    expect(hud.options()).toMatchObject({ focusable: false, acceptFirstMouse: true });
    expect(hud.options()!.type).toBeUndefined();
    expect(hud.options()!.webPreferences!.preload).toBeUndefined();
    manager.dispose();
  });

  test("source guards: no app-region drag, focus() or native menus in the HUD path", () => {
    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/dictation.ts"), "utf8");
    const hudSection = main
      .slice(main.indexOf("/* ---------------------------- floating HUD"), main.indexOf("/* --------------------- crash-safe local audio spool"))
      .replace(/\/\/.*$/gm, "");
    expect(hudSection).not.toMatch(/\bhud\.(focus|show|moveTop)\(/);
    expect(hudSection).not.toContain("this.win.focus(");
    expect(hudSection).not.toContain("this.win.show(");
    expect(hudSection).not.toContain("Menu");
    expect(hudSection).not.toContain("app-region");
    expect(hudSection).toContain("showInactive()");
    expect(hudSection).toContain("skipTransformProcessType: true");
    const pkg = readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8");
    expect(pkg).toContain("electron/dictation-hud-preload.ts --target=node --external=electron --outfile=dist-electron/dictation-hud-preload.cjs");
  });

  test("prevents display sleep across listening/transcribing/polishing and releases on finish or dispose", async () => {
    const { DictationManager } = await import("../../electron/dictation");
    const hud = fakeHud();
    const main = fakeMain();
    let nextId = 10;
    const active = new Map<number, string>();
    const started: string[] = [];
    const stopped: number[] = [];
    const blocker = {
      start: (type: "prevent-app-suspension" | "prevent-display-sleep") => {
        const id = ++nextId;
        active.set(id, type);
        started.push(type);
        return id;
      },
      stop: (id: number) => {
        const existed = active.delete(id);
        stopped.push(id);
        return existed;
      },
      isStarted: (id: number) => active.has(id),
    };

    const manager = new DictationManager(main.win as never, {
      platform: "darwin",
      spoolDir: "/nonexistent",
      screen: screenApi as never,
      createHudWindow: hud.create,
      powerSaveBlocker: blocker,
    });

    // Repeated 15fps listening updates acquire only one prevent-display-sleep blocker.
    manager.updateHud({ phase: "listening", mode: "dictate", level: 0.2, durationMs: 100 });
    manager.updateHud({ phase: "listening", mode: "dictate", level: 0.8, durationMs: 500 });
    expect(started).toEqual(["prevent-display-sleep"]);
    expect(active.size).toBe(1);

    // Stays held through transcribing & polishing so the screen doesn't lock before paste lands.
    manager.updateHud({ phase: "transcribing", mode: "dictate", durationMs: 4200 });
    manager.updateHud({ phase: "polishing", mode: "dictate", durationMs: 4200 });
    expect(started).toEqual(["prevent-display-sleep"]);
    expect(active.size).toBe(1);

    // Released immediately on done (without waiting for HUD fade-out timer).
    manager.updateHud({ phase: "done", mode: "dictate" });
    expect(active.size).toBe(0);
    expect(stopped).toEqual([11]);

    // Starts a fresh blocker on the next dictation and releases on error.
    manager.updateHud({ phase: "listening", mode: "agent", level: 0.4, durationMs: 200 });
    expect(started).toEqual(["prevent-display-sleep", "prevent-display-sleep"]);
    expect(active.size).toBe(1);
    manager.updateHud({ phase: "error", mode: "agent", detail: "Network error" });
    expect(active.size).toBe(0);
    expect(stopped).toEqual([11, 12]);

    // Releases cleanly if disposed mid-dictation.
    manager.updateHud({ phase: "listening", mode: "dictate", level: 0.3, durationMs: 300 });
    expect(active.size).toBe(1);
    manager.dispose();
    expect(active.size).toBe(0);
    expect(stopped).toEqual([11, 12, 13]);
  });
});
