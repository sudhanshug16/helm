import type { MicrophoneChoice } from "@helm/protocol";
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
  expect(await answerAppCall("microphone.get", {})).toEqual({ devices, setups: [] });
  expect(await answerAppCall("microphone.set", { deviceId: "b" })).toEqual({ devices, setups: [], chosen: { label: "Headset", deviceId: "b" } });
  expect(await answerAppCall("microphone.get", {})).toMatchObject({ chosen: { deviceId: "b" } });
  await expect(answerAppCall("microphone.set", { deviceId: "gone" })).rejects.toThrow("no longer connected");
  expect(await answerAppCall("microphone.set", { deviceId: null })).toEqual({ devices, setups: [] });
});

test("anything else is unknown", async () => {
  await expect(answerAppCall("dictation.start", {})).rejects.toThrow("Unknown call");
});

test("a named microphone is chosen by name, stays when the devices change, and one name means one microphone", async () => {
  const devices = [{ deviceId: "a", label: "Desk Mic" }, { deviceId: "b", label: "Headset" }];
  const live = [...devices];
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { enumerateDevices: async () => live.map((device) => ({ ...device, kind: "audioinput" })) } });
  const named = await answerAppCall("microphone.name", { name: "Home", deviceId: "a" }) as MicrophoneChoice;
  const home = named.setups[0]!.id;
  expect(named).toEqual({ devices, setups: [{ id: home, name: "Home", label: "Desk Mic" }], chosen: { label: "Desk Mic", deviceId: "a", setup: home } });
  // Unplugged: still chosen, and said to be away.
  live.shift();
  expect((await answerAppCall("microphone.get", {}) as MicrophoneChoice).chosen).toEqual({ label: "Desk Mic", setup: home });
  live.unshift(devices[0]!);
  // Another choice ends it, but the name stays to go back to.
  const other = await answerAppCall("microphone.set", { deviceId: "b" }) as MicrophoneChoice;
  expect([other.chosen, other.setups.length]).toEqual([{ label: "Headset", deviceId: "b" }, 1]);
  expect((await answerAppCall("microphone.set", { setup: home }) as MicrophoneChoice).chosen?.setup).toBe(home);
  const again = await answerAppCall("microphone.name", { name: "home", deviceId: "b" }) as MicrophoneChoice;
  expect(again.setups.map(({ name, label }) => [name, label])).toEqual([["home", "Headset"]]);
  await expect(answerAppCall("microphone.set", { setup: home })).rejects.toThrow("no longer here");
  expect((await answerAppCall("microphone.forget", { setup: again.setups[0]!.id }) as MicrophoneChoice).setups).toEqual([]);
});

test("a check for updates says what there is, and keeps it for the menu and the settings", async () => {
  const before = useHelmStore.getState(), status = (latestVersion?: string, desktopPlatforms?: string[], checkedAt?: string) => ({ repo: "a/b", autoUpdate: false, pods: [], clients: [], ...(latestVersion && { latestVersion }), ...(desktopPlatforms && { desktopPlatforms }), ...(checkedAt && { checkedAt }) });
  let answer: unknown; const asked: [string, unknown][] = [];
  useHelmStore.setState({ updateClient: { clientId: "c", clientKind: "desktop", version: "0.2.1", platform: "darwin-arm64", canSelfUpdate: true } as never, callSystem: (async (method: string, params: unknown) => { asked.push([method, params]); return answer; }) as never });
  const check = async (next: unknown, params: Record<string, unknown> = {}) => { answer = next; return answerAppCall("update.check", params); };
  expect(await check(status("0.2.1"))).toEqual({ latest: "0.2.1", newer: false, fits: false });
  expect(await check(status("0.2.2", undefined, new Date().toISOString()))).toEqual({ latest: "0.2.2", newer: true, fits: true });
  expect(useHelmStore.getState().updateStatus?.latestVersion).toBe("0.2.2");
  // Quiet check skips RPC while the last check is fresh, and checks again once stale.
  const beforeQuiet = asked.length;
  expect(await check(status("0.2.9"), { maxAgeMs: 5 * 60_000 })).toEqual({ latest: "0.2.2", newer: true, fits: true });
  expect(asked.length).toBe(beforeQuiet);
  useHelmStore.setState({ updateStatus: status("0.2.2", undefined, new Date(Date.now() - 6 * 60_000).toISOString()) as never });
  expect(await check(status("0.2.3", ["linux-x64"]), { maxAgeMs: 5 * 60_000 })).toEqual({ latest: "0.2.3", newer: true, fits: false });
  expect(asked.length).toBe(beforeQuiet + 1);
  // Installing never pins the remembered version: helmd picks the newest at that moment.
  answer = { started: true, targetVersion: "0.2.4", targets: [], clientCommandsSent: 1 };
  expect(await answerAppCall("update.install", {})).toEqual(answer);
  expect(asked.at(-1)).toEqual(["system.update_apply", { scope: "client" }]);
  useHelmStore.setState({ updateClient: before.updateClient, updateStatus: before.updateStatus });
});

test("Mark All as Read leaves a chat alone that waits for an answer", async () => {
  const before = useHelmStore.getState(), thread = (id: string) => ({ id, title: id, status: "active", kind: "side_chat", unreadCount: 1, updatedAt: "2026-01-01" });
  const calls: unknown[] = [];
  useHelmStore.setState({ threads: [thread("a"), thread("b"), thread("w")] as never, secretRequests: [{ status: "pending", threadId: "w", title: "Key" }] as never, bulkUpdateThreads: (async (...input: unknown[]) => { calls.push(input); return { updated: 2, threadIds: [] }; }) as never });
  await answerAppCall("news.read", {});
  expect(calls).toEqual([[["b", "a"], "mark_read"]]);
  useHelmStore.setState({ threads: [] }); await answerAppCall("news.read", {}); expect(calls).toHaveLength(1);
  useHelmStore.setState({ threads: before.threads, secretRequests: before.secretRequests, bulkUpdateThreads: before.bulkUpdateThreads });
});
