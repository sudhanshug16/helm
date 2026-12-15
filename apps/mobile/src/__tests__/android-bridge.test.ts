import { beforeEach, expect, test } from "bun:test";
import { android, androidCalls, emitAndroid, resetNative } from "./helpers/native-mocks";

const { AndroidBridge } = await import("../lib/android-bridge");
type Pod = ConstructorParameters<typeof AndroidBridge>[0];

beforeEach(() => {
  resetNative();
  android.isSupported = true;
});

const podWith = (settings?: { url: string; token: string }) =>
  ({ getSettings: () => settings, getSnapshot: () => ({ state: "online" }) }) as unknown as Pod;

test("records the last 12 native voice events and refreshes capabilities on overlay changes", async () => {
  const bridge = new AndroidBridge(podWith());
  bridge.start();
  for (let index = 0; index < 14; index++) emitAndroid("onVoiceEvent", { type: "transcribed", text: `t${index}`, at: new Date().toISOString() });
  const snapshot = bridge.getSnapshot();
  expect(snapshot.voiceEvents).toHaveLength(12);
  expect(snapshot.voiceEvents[0]!.text).toBe("t13");
  expect(snapshot.lastVoiceEvent?.text).toBe("t13");
  androidCalls.length = 0;
  emitAndroid("onVoiceEvent", { type: "overlay_started", at: new Date().toISOString() });
  await Promise.resolve();
  expect(androidCalls.some((call) => call.method === "getCapabilities")).toBe(true);
  bridge.stop();
});

test("syncVoiceConfig merges options with the active pod and clears when unpaired", async () => {
  const bridge = new AndroidBridge(podWith({ url: "https://helm.example", token: "tok" }));
  await bridge.syncVoiceConfig({ agentRoleId: "agt_x", snippets: [{ trigger: "a", replacement: "b" }] });
  await bridge.syncVoiceConfig({ autoPaste: false });
  const configs = androidCalls.filter((call) => call.method === "configureVoice").map((call) => call.args[0]);
  expect(configs.at(-1)).toEqual({
    podOrigin: "https://helm.example", token: "tok", agentRoleId: "agt_x", autoPaste: false,
    snippets: [{ trigger: "a", replacement: "b" }],
  });

  const unpaired = new AndroidBridge(podWith());
  await unpaired.syncVoiceConfig();
  expect(androidCalls.filter((call) => call.method === "configureVoice").at(-1)!.args[0]).toBeNull();
});
