import { beforeEach, expect, test } from "bun:test";
import { android, androidCalls, emitAndroid, resetNative } from "./helpers/native-mocks";

const { AndroidBridge } = await import("../lib/android-bridge");
type Pod = ConstructorParameters<typeof AndroidBridge>[0];

beforeEach(() => {
  resetNative();
  android.isSupported = true;
});

const podWith = (settings?: { url: string; token: string }) =>
  ({ getSettings: () => settings, getPods: () => settings ? [settings] : [], getSnapshot: () => ({ state: "online" }) }) as unknown as Pod;

test("records the last 12 native voice events and refreshes capabilities on overlay changes", async () => {
  const bridge = new AndroidBridge(podWith());
  bridge.start();
  for (let index = 0; index < 14; index++) emitAndroid("onVoiceEvent", { type: "transcribed", text: `t${index}`, at: new Date().toISOString() });
  const snapshot = bridge.getSnapshot();
  expect(snapshot.voiceEvents).toHaveLength(12);
  expect(snapshot.voiceEvents[0]!.text).toBe("t13");
  androidCalls.length = 0;
  emitAndroid("onVoiceEvent", { type: "overlay_started", at: new Date().toISOString() });
  await Promise.resolve();
  expect(androidCalls.some((call) => call.method === "getCapabilities")).toBe(true);
  bridge.stop();
});

test("syncVoiceConfig merges options with the active pod and clears when unpaired", async () => {
  const bridge = new AndroidBridge(podWith({ url: "https://helm.example", token: "tok" }));
  await bridge.syncVoiceConfig({ snippets: [{ trigger: "a", replacement: "b" }] });
  await bridge.syncVoiceConfig({ autoPaste: false });
  const configs = androidCalls.filter((call) => call.method === "configureVoice").map((call) => call.args[0]);
  expect(configs.at(-1)).toEqual({
    podOrigin: "https://helm.example", token: "tok", autoPaste: false,
    snippets: [{ trigger: "a", replacement: "b" }],
  });

  const unpaired = new AndroidBridge(podWith());
  await unpaired.syncVoiceConfig();
  expect(androidCalls.filter((call) => call.method === "configureVoice").at(-1)!.args[0]).toBeNull();
});

test("the bubble's and keyboard's failed recording is deleted with a forgotten pod, and survives a switch", async () => {
  const [a, b] = [{ url: "https://a.example", token: "a" }, { url: "https://b.example", token: "b" }];
  let active = a;
  let pods = [a, b];
  const bridge = new AndroidBridge({ getSettings: () => active, getPods: () => pods, getSnapshot: () => ({ state: "online" }) } as unknown as Pod);
  const origins = () => androidCalls.filter((call) => call.method === "configureVoice").map((call) => (call.args[0] as { podOrigin: string } | null)?.podOrigin ?? null);
  await bridge.syncVoiceConfig();
  active = b;
  await bridge.syncVoiceConfig();
  expect(origins()).toEqual([a.url, b.url]);
  active = a;
  pods = [a];
  await bridge.syncVoiceConfig();
  // `null` is what makes the native side delete the recording.
  expect(origins()).toEqual([a.url, b.url, null, a.url]);
});
