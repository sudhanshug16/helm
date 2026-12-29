import "./helpers/local-storage";
import { afterAll, beforeEach, expect, jest, test } from "bun:test";
import { DictationConfig } from "@helm/protocol";
import { answerAppCall, HOTKEY_PAUSE_MS } from "../lib/ardia-app";
import { setCachedDictationConfig } from "../lib/dictation-recorder";
import { MIC_PROFILES_STORAGE_KEY } from "../lib/mic-profiles";
import { usePointAskPref } from "../lib/point-context";
import { useHelmStore } from "../store/useHelmStore";

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
let keys: [string, boolean, string][], spools: any[], sent: any[], marks: any[], removed: string[];
let config = DictationConfig.parse({ enabled: true, shortcut: "Alt+Space" });
let transcribe: () => Promise<unknown>, online = true;
const inputs = [{ kind: "audioinput", deviceId: "a", label: "Desk Mic" }, { kind: "audioinput", deviceId: "b", label: "Headset" }];
const original = useHelmStore.getState().callSystem;
const saved = ["window", "navigator"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);

beforeEach(() => {
  localStorage.removeItem(MIC_PROFILES_STORAGE_KEY);
  keys = []; sent = []; marks = []; removed = []; online = true;
  spools = [{ id: "bad", status: "failed", error: "offline", createdAt: "2026-12-30T10:00:00Z", durationMs: 4000, audioPath: "/x", mimeType: "audio/webm", bytes: 9, text: "secret" },
    { id: "fine", status: "completed", createdAt: "2026-12-30T09:00:00Z", durationMs: 1, audioPath: "/y", mimeType: "audio/webm", bytes: 9 }];
  transcribe = async () => ({ text: "hello", rawText: "hello" });
  const register = (kind: string) => async (input: { enabled: boolean; shortcut: string }) => { keys.push([kind, input.enabled, input.shortcut]); return { ok: true, registered: input.enabled, shortcut: input.shortcut }; };
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { ...globalThis.window, helmDesktop: {
    platform: "darwin",
    pointAsk: { configure: register("ask") },
    dictation: {
      configureShortcut: register("dictate"), updateHud() {},
      listSpools: async () => spools, readSpoolAudio: async (id: string) => ({ spool: spools.find((s) => s.id === id), audioBase64: "QUJD" }),
      markSpool: async (input: any) => { marks.push(input); spools = spools.map((s) => s.id === input.id ? { ...s, ...input } : s); },
      deleteSpool: async (id: string) => { removed.push(id); return { ok: true }; },
    },
  } } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: { mediaDevices: { enumerateDevices: async () => inputs } } });
  usePointAskPref.getState().setConfig({ ...usePointAskPref.getState().config, enabled: true, shortcut: "Command+J" });
  setCachedDictationConfig(config);
  useHelmStore.setState({ callSystem: (async (method: string, params: unknown) => {
    if (!online) throw new Error("offline");
    if (method === "dictation.get") return { config, status: {}, history: [] };
    sent.push([method, params]);
    return transcribe();
  }) as never });
});
afterAll(() => {
  useHelmStore.setState({ callSystem: original });
  for (const [name, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as any)[name];
});

test("recording a new hotkey rests both live ones, and they come back by themselves even without helmd", async () => {
  jest.useFakeTimers();
  try {
    await answerAppCall("hotkeys.pause", { on: true });
    expect(keys).toEqual([["dictate", false, ""], ["ask", false, "Command+J"]]);
    keys = []; online = false;
    jest.advanceTimersByTime(HOTKEY_PAUSE_MS - 1); await flush();
    expect(keys).toEqual([]);
    jest.advanceTimersByTime(1); await flush();
    expect(keys).toEqual([["dictate", true, "Alt+Space"], ["ask", true, "Command+J"]]);
  } finally { jest.useRealTimers(); }
});

test("a new key saved while the pause ends is the one that stays", async () => {
  await answerAppCall("hotkeys.pause", { on: true });
  const old = config;
  const end = answerAppCall("hotkeys.pause", { on: false });
  config = DictationConfig.parse({ enabled: true, shortcut: "Alt+D" });
  await Promise.all([end, answerAppCall("dictation.sync", {})]);
  expect(keys.filter(([kind]) => kind === "dictate").at(-1)).toEqual(["dictate", true, "Alt+D"]);
  config = old;
});

test("saved recordings: listed without sound or words, retried in the background, and a new failure is said", async () => {
  expect(await answerAppCall("recordings.list", {})).toEqual([{ id: "bad", createdAt: "2026-12-30T10:00:00Z", durationMs: 4000, status: "failed", error: "offline" }]);
  let fail!: (error: Error) => void;
  transcribe = () => new Promise((_, reject) => { fail = reject; });
  expect(await answerAppCall("recordings.retry", { id: "bad" })).toEqual({ ok: true });
  await flush();
  expect(sent).toEqual([["dictation.transcribe", { entryId: "bad", audioBase64: "QUJD", mimeType: "audio/webm", durationMs: 4000, audioPath: "/x" }]]);
  expect(await answerAppCall("recordings.list", {})).toMatchObject([{ id: "bad", busy: true }]);
  await expect(answerAppCall("recordings.retry", { id: "bad" })).rejects.toThrow("already");
  await expect(answerAppCall("recordings.delete", { id: "bad" })).rejects.toThrow("already");
  fail(new Error("no key")); await flush();
  expect(marks).toEqual([{ id: "bad", status: "failed", error: "no key" }]);
  transcribe = async () => ({ text: "hello", rawText: "hello" });
  await answerAppCall("recordings.retry", { id: "bad" }); await flush();
  expect(await answerAppCall("recordings.list", {})).toEqual([]);
  await expect(answerAppCall("recordings.delete", { id: "bad" })).rejects.toThrow("no longer here");
  expect(removed).toEqual([]);
});

test("the preferred microphone is set and forgotten for the devices connected now", async () => {
  const devices = inputs.map(({ deviceId, label }) => ({ deviceId, label }));
  expect(await answerAppCall("microphone.get", {})).toEqual({ devices });
  expect(await answerAppCall("microphone.set", { deviceId: "b" })).toEqual({ devices, chosen: { label: "Headset", deviceId: "b" } });
  expect(await answerAppCall("microphone.get", {})).toMatchObject({ chosen: { deviceId: "b" } });
  await expect(answerAppCall("microphone.set", { deviceId: "gone" })).rejects.toThrow("no longer connected");
  expect(await answerAppCall("microphone.set", { deviceId: null })).toEqual({ devices });
});

test("anything else is unknown", async () => {
  await expect(answerAppCall("dictation.start", {})).rejects.toThrow("Unknown call");
});
