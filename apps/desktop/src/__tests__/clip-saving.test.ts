import { afterEach, beforeEach, expect, test } from "bun:test";
import { finishClipRecording, getClipRecorderState, recoverClips, startClipRecording, togglePauseClipRecording, type ClipRecordOptions } from "../lib/clip-recorder";
import type { DesktopClipSpool } from "../lib/desktop-bridge";
import { useHelmStore } from "../store/useHelmStore";

const OPTIONS: ClipRecordOptions = { mode: "screen", sourceId: "screen:1", includeMic: false, includeSystemAudio: false, bubbleCorner: "bottom-left", countdownSec: 0, autoTranscribe: true, uploadToHub: true };
const g = globalThis as Record<string, unknown>;
const before: Record<string, PropertyDescriptor | undefined> = {};
let spools: DesktopClipSpool[], log: string[], told: string[], fails = "", ends: (() => void)[], full = "", huds: string[], recorders: { ondataavailable?: (event: unknown) => void }[];
const realCall = useHelmStore.getState().callSystem, realNotify = useHelmStore.getState().notify;

beforeEach(() => {
  spools = []; recorders = []; log = []; told = []; fails = "";
  ends = []; full = ""; huds = [];
  const track = { stop() {}, getSettings: () => ({ width: 1280, height: 720 }), addEventListener: (_: string, heard: () => void) => { ends.push(heard); } };
  class Stream { getTracks() { return [track]; } getVideoTracks() { return [track]; } getAudioTracks() { return []; } }
  class Recorder {
    static isTypeSupported() { return true; }
    constructor() { recorders.push(this as never); }
    state = "inactive"; ondataavailable?: (event: unknown) => void; onstop?: () => void;
    start() { this.state = "recording"; }
    pause() { this.state = "paused"; }
    resume() { this.state = "recording"; }
    stop() { this.state = "inactive"; setTimeout(() => { this.ondataavailable?.({ data: new Blob(["video"]) }); this.onstop?.(); }, 60); }
  }
  const find = (id: string) => spools.find((spool) => spool.id === id)!;
  const clips = {
    startSpool: async (input: object) => { spools.push({ ...input, status: "recording", durationMs: 0 } as DesktopClipSpool); },
    appendChunk: async ({ id, durationMs }: { id: string; durationMs: number }) => { log.push("chunk"); if (full) throw new Error(full); find(id).durationMs = durationMs; return { bytes: 5 }; },
    saveThumbnail: async () => ({ ok: true }), finishSpool: async ({ id, durationMs }: { id: string; durationMs: number }) => { Object.assign(find(id), { status: "saved", durationMs }); },
    markSpool: async ({ id, ...patch }: { id: string }) => { Object.assign(find(id), patch); }, listSpools: async () => spools.map((spool) => ({ ...spool })), deleteSpool: async () => true,
    uploadSpool: async (id: string) => { log = log.filter((line) => line !== "chunk"); log.push(`upload ${id}`); if (fails) throw new Error(fails); Object.assign(find(id), { status: "uploaded", clipId: `clp_${id}` }); return { clip: { id: `clp_${id}`, title: id, hasAudio: true } }; },
    openClip: (id: string) => { log.push(`open ${id}`); }, copyLink: async () => { log.push("copy link"); }, updateHud: ({ phase }: { phase: string }) => { if (huds.at(-1) !== phase) huds.push(phase); }, showCameraBubble: async () => ({}), pushCameraBubbleFrame() {}, hideCameraBubble() {}, onHudCommand: () => () => {},
  };
  const values: Record<string, unknown> = {
    window: { helmDesktop: { clips } }, MediaStream: Stream, MediaRecorder: Recorder,
    document: { createElement: () => ({ play: async () => {}, videoWidth: 0 }) }, fetch: async () => { if (fails === "fetch failed") throw new Error(fails); return Response.json({ service: "helmd" }); },
    navigator: { mediaDevices: { getUserMedia: async () => new Stream() } },
  };
  for (const [name, value] of Object.entries(values)) { before[name] = Object.getOwnPropertyDescriptor(g, name); Object.defineProperty(g, name, { configurable: true, writable: true, value }); }
  useHelmStore.setState({
    notify: (text: string) => { told.push(text); },
    callSystem: (async (method: string, params: { id: string }) => { log.push(`${method} ${params.id}`); return { clip: { id: params.id, title: "x", hubShare: { watchUrl: "https://hub/x" } } }; }) as never,
  });
});
afterEach(() => {
  for (const [name, was] of Object.entries(before)) { if (was) Object.defineProperty(g, name, was); else delete g[name]; }
  useHelmStore.setState({ callSystem: realCall, notify: realNotify });
});

test("a clip is as long as it was recorded: not the pause, nor the time it takes to save", async () => {
  await startClipRecording(OPTIONS);
  await Bun.sleep(300);
  togglePauseClipRecording(); await Bun.sleep(300); togglePauseClipRecording();
  await Bun.sleep(300);
  await finishClipRecording();
  // Chunks were written while it stopped, too: a recording cut off there keeps the same length.
  expect(spools[0]!.durationMs).toBeGreaterThan(550);
  expect(spools[0]!.durationMs).toBeLessThan(700);
});

test("a finished clip is sent, opened, and its transcript and Hub link follow", async () => {
  await startClipRecording(OPTIONS);
  await finishClipRecording(); await Bun.sleep(5);
  const id = spools[0]!.id;
  expect(log.slice(0, 1)).toEqual([`upload ${id}`]);
  expect(log.slice(1).sort()).toEqual([`clips.publishToHub clp_${id}`, `clips.transcribe clp_${id}`, "copy link", `open clp_${id}`].sort());
  expect(getClipRecorderState().phase).toBe("idle");
  // Something shows from the moment devices open, and nothing is left to do.
  expect(huds).toEqual(["starting", "recording", "saving", "idle"]);
  expect([spools[0]!.autoTranscribe, spools[0]!.uploadToHub]).toEqual([false, false]);
});

test("a quit before the transcript came: it is asked for at the next start, without sending the clip again", async () => {
  useHelmStore.setState({ callSystem: (() => new Promise(() => {})) as never });
  await startClipRecording(OPTIONS);
  await finishClipRecording();
  const id = spools[0]!.id;
  spools = [{ ...spools[0]!, id: "after" }]; log = [];
  useHelmStore.setState({ callSystem: (async (method: string, params: { id: string }) => { log.push(`${method} ${params.id}`); return { clip: { id: params.id, title: "x", hasAudio: true } }; }) as never });
  await recoverClips(); await recoverClips();
  expect(log).toEqual([`clips.get clp_${id}`, `clips.transcribe clp_${id}`, `clips.publishToHub clp_${id}`]);
});

test("the window closes, or the person ends the sharing in the system: the recording ends too, with a camera as well", async () => {
  await startClipRecording(OPTIONS);
  ends[0]!();
  await finishClipRecording();
  expect(spools[0]!.status).toBe("uploaded");
});

test("a full disk ends the recording at once and says so; nothing is written after the gap", async () => {
  await startClipRecording(OPTIONS);
  full = "ENOSPC: no space left on device";
  recorders[0]!.ondataavailable!({ data: new Blob(["video"]) });
  await Bun.sleep(150);
  expect(getClipRecorderState().phase).toBe("idle");
  expect(told).toContain("The recording ended early, as it could not be written to this computer: ENOSPC: no space left on device");
  expect(log.filter((line) => line.startsWith("upload"))).toHaveLength(1);
});

test("with helmd away the clip stays here, the person is told, and it goes when helmd is back, as it was chosen", async () => {
  fails = "fetch failed";
  await startClipRecording({ ...OPTIONS, uploadToHub: false });
  await finishClipRecording();
  expect(spools[0]!.status).toBe("error");
  expect(told).toEqual(["The clip is saved on this computer. It goes to Clips as soon as Helm's engine runs again."]);
  fails = ""; log = []; told = [];
  await Promise.all([recoverClips(), recoverClips()]);
  await recoverClips(); await Bun.sleep(5);
  const id = spools[0]!.id;
  // Not on the Hub, as chosen; no tab opens by itself for an older clip; sent once.
  expect(log).toEqual([`upload ${id}`, `clips.transcribe clp_${id}`]);
  expect(told).toEqual(["A recording that was only saved on this computer is now in Clips."]);
});

test("recordings a crash left are sent, but never the one being recorded", async () => {
  spools.push({ id: "crashed", status: "recording" } as DesktopClipSpool);
  await startClipRecording(OPTIONS);
  await recoverClips();
  expect(log.filter((line) => line.startsWith("upload"))).toEqual(["upload crashed"]);
  await finishClipRecording();
});

test("a second recording is refused while one runs, and quitting without one is quick", async () => {
  await finishClipRecording();
  await startClipRecording(OPTIONS);
  await expect(startClipRecording(OPTIONS)).rejects.toThrow("already being recorded");
  await finishClipRecording();
  expect(spools).toHaveLength(1);
});

test("a quit while the screen is still being opened records nothing", async () => {
  const start = startClipRecording(OPTIONS);
  await Promise.all([start, finishClipRecording()]);
  expect([log, getClipRecorderState().phase]).toEqual([[], "idle"]);
});
