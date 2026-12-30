import { expect, test } from "bun:test";
import type { ClipPanelHost } from "../../electron/clip-panel";
import { recordOptions } from "../components/RecorderPanel";
import type { ClipRecordOptions } from "../lib/clip-recorder";
import { installMockElectron } from "./mock-electron";

installMockElectron();
const { ClipPanel, PRESS_GUARD_MS } = await import("../../electron/clip-panel");
const { IPC } = await import("../../electron/channels");

const OPTIONS: ClipRecordOptions = { mode: "screen-cam", sourceId: "screen:1", includeMic: true, includeSystemAudio: false, bubbleCorner: "bottom-left", countdownSec: 0, autoTranscribe: true };

function world(over: Partial<ClipPanelHost> = {}) {
  const log: string[] = [];
  let clock = 1000;
  const w = { log, wait: (ms: number) => { clock += ms; }, recording: false, status: { screen: "granted", microphone: "granted", camera: "granted" } as Record<string, string>, grants: true, fails: "", windows: 0, updating: false };
  const makeWindow = () => {
    w.windows++;
    let visible = false, destroyed = false;
    return {
      webContents: { send: (name: string) => { log.push(name); } }, setAlwaysOnTop: (on: boolean) => { log.push(on ? "top" : "not on top"); }, on() {}, once: (_: string, ready: () => void) => ready(), isVisible: () => visible, isDestroyed: () => destroyed,
      show: () => { visible = true; log.push("show"); }, focus() {}, hide: () => { visible = false; log.push("hide"); }, destroy: () => { destroyed = true; log.push("closed"); },
    };
  };
  const panel = new ClipPanel({
    platform: "linux", createWindow: () => makeWindow() as never, now: () => clock,
    ask: async (method) => { log.push(method); if (w.fails) throw new Error(w.fails); return null; },
    permissions: () => ({ ...w.status }) as never,
    requestPermission: async (kind) => { log.push(`ask macOS: ${kind}`); w.status[kind] = w.grants ? "granted" : "denied"; return { ...w.status } as never; },
    ownSources: () => [], recording: () => w.recording, cancel: () => { log.push("cancel"); }, updating: () => w.updating, ...over,
  });
  // What a person sees: the panel's own moves without the housekeeping around them.
  const seen = () => log.filter((line) => !["top", "not on top", "helm-recorder-shown"].includes(line));
  return { w, panel, log, seen };
}

test("opening the panel records nothing, however often, and it is one panel", () => {
  const { panel, w, log, seen } = world();
  for (let i = 0; i < 3; i++) expect(panel.show()).toEqual({ recording: false });
  expect([w.windows, seen()]).toEqual([1, ["show", "show", "show"]]);
  // Each time, before it gets the keyboard, it takes it off its buttons.
  expect(log.slice(0, 3)).toEqual(["helm-recorder-shown", "top", "show"]);
  w.recording = true;
  expect(panel.show()).toEqual({ recording: true });
  expect(seen()).toHaveLength(3);
});

test("Record puts the panel away before anything is captured, then closes it", async () => {
  const { panel, w, seen } = world();
  panel.show(); w.wait(PRESS_GUARD_MS);
  await panel.start(OPTIONS);
  expect(seen()).toEqual(["show", "hide", "clips.start", "closed"]);
  expect(panel.open).toBe(false);
});

test("a press that lands as the panel appears, or is brought forward by a page, does nothing", async () => {
  const { panel, w, log } = world();
  panel.show(); w.wait(PRESS_GUARD_MS - 1);
  await panel.start(OPTIONS);
  w.wait(PRESS_GUARD_MS * 4); panel.show();
  // Pressing on and on, as in a game drawn under it, never gets through; a pause and one press does.
  for (let i = 0; i < 12; i++) { await panel.start(OPTIONS); w.wait(200); }
  expect(log).not.toContain("clips.start");
  w.wait(PRESS_GUARD_MS);
  await panel.start(OPTIONS);
  expect(log).toContain("clips.start");
});

test("a camera that doesn't answer is given up on, there too: nothing starts by itself later", async () => {
  let answer = () => {}, seenCancel = false;
  const { panel, w, seen } = world({ startMs: 20, ask: () => new Promise((done) => { answer = () => done(null); }), cancel: () => { seenCancel = true; answer(); } });
  panel.show(); w.wait(PRESS_GUARD_MS);
  await expect(panel.start(OPTIONS)).rejects.toThrow("did not answer");
  expect([seenCancel, seen().at(-1), panel.open]).toEqual([true, "show", true]);
});

test("while an update is installed no recording starts, since the app is about to restart", async () => {
  const { panel, w, log } = world();
  panel.show(); w.wait(PRESS_GUARD_MS); w.updating = true;
  await expect(panel.start(OPTIONS)).rejects.toThrow("being updated");
  expect(() => panel.show()).toThrow("being updated");
  expect(log).not.toContain("clips.start");
});

test("a recording that can't start brings the panel back with the reason", async () => {
  const { panel, w, seen } = world(); w.fails = "Requested device not found";
  panel.show(); w.wait(PRESS_GUARD_MS);
  await expect(panel.start(OPTIONS)).rejects.toThrow("Requested device not found");
  expect(seen().slice(-2)).toEqual(["clips.start", "show"]);
  expect(panel.open).toBe(true);
});

test("macOS is asked only for what this clip uses, and a no records nothing", async () => {
  const asked = async (options: Partial<ClipRecordOptions>, grants = true) => {
    const { panel, w, seen } = world({ platform: "darwin" });
    w.status = { screen: "granted", microphone: "not-determined", camera: "not-determined" }; w.grants = grants;
    panel.show(); w.wait(PRESS_GUARD_MS);
    const error = await panel.start({ ...OPTIONS, ...options }).then(() => "", (cause: Error) => cause.message);
    return { log: seen().filter((line) => line !== "show"), error };
  };
  expect((await asked({ mode: "screen", includeMic: false })).log).toEqual(["hide", "clips.start", "closed"]);
  expect((await asked({ mode: "screen" })).log).toEqual(["ask macOS: microphone", "hide", "clips.start", "closed"]);
  expect((await asked({})).log).toEqual(["ask macOS: microphone", "ask macOS: camera", "hide", "clips.start", "closed"]);
  expect(await asked({}, false)).toEqual({ log: ["ask macOS: microphone"], error: "macOS doesn't let Helm use the microphone." });
});

test("without macOS's screen permission no picture of the screen is asked for", async () => {
  const { panel, w } = world({ platform: "darwin" }); w.status.screen = "denied";
  expect(await panel.sources()).toEqual([]);
});

test("only the panel itself is heard", async () => {
  const { panel, seen } = world();
  const answers = new Map<string, (event: { sender: unknown }, input?: unknown) => unknown>();
  panel.registerIpc({ handle: (name: string, answer: never) => { answers.set(name, answer); }, on: (name: string, answer: never) => { answers.set(name, answer); } } as never);
  panel.show();
  const stranger = { sender: {} };
  for (const name of [IPC.recorderGet, IPC.recorderSources, IPC.recorderStart, IPC.recorderPermission]) expect(() => answers.get(name)!(stranger, OPTIONS)).toThrow("Unauthorized");
  answers.get(IPC.recorderClose)!(stranger);
  expect(panel.open).toBe(true);
  expect(seen()).toEqual(["show"]);
});

test("what the panel shows is what is recorded: an unplugged microphone or camera is not asked for", () => {
  const choices = { mode: "screen-cam", mic: true, micId: "usb", camId: "cam", corner: "top-right", sound: true, countdown: 5, transcript: false } as const;
  const source = { id: "screen:1", name: "Display", kind: "screen", thumbnailDataUrl: "", displayId: "7" } as const, all = { microphones: [{ deviceId: "usb", label: "USB" }], cameras: [{ deviceId: "cam", label: "Cam" }], hub: true };
  expect(recordOptions(choices, source, all, true, " Demo ")).toEqual({
    mode: "screen-cam", sourceName: "Display", sourceId: "screen:1", sourceKind: "screen", sourceDisplayId: "7", micDeviceId: "usb", camDeviceId: "cam",
    includeMic: true, includeSystemAudio: true, bubbleCorner: "top-right", countdownSec: 5, autoTranscribe: false, uploadToHub: true, title: "Demo",
  });
  const gone = recordOptions(choices, source, { microphones: [], cameras: [], hub: true }, true, "");
  expect([gone.micDeviceId, gone.camDeviceId, gone.includeMic, gone.title]).toEqual([undefined, undefined, true, undefined]);
  // Only the camera: no screen and no computer sound with it.
  expect(recordOptions({ ...choices, mode: "camera" }, source, all, false, "")).toMatchObject({ sourceName: "Camera", includeSystemAudio: false, uploadToHub: false });
  expect(recordOptions({ ...choices, mode: "camera" }, source, all, false, "").sourceId).toBeUndefined();
});
