import { describe, expect, test } from "bun:test";
import { AndroidControlEvent } from "@helm/protocol/mesh";
import { createAndroidControl, isInlineReplyFresh, normalizeEvent } from "../adapter";

const notification = {
  type: "notification_received",
  notificationKey: "0|com.chat|1|null|1234",
  packageName: "com.chat",
  appName: "Chat",
  title: "Conversation",
  text: "A new message",
  canInlineReply: true,
  postedAt: "2026-12-07T08:00:00+05:30",
};

describe("Android event normalization", () => {
  test("normalizes a notification timestamp and preserves the protocol shape", () => {
    const value = normalizeEvent("onNotificationReceived", { ...notification, nativeHandle: 3 });
    expect(AndroidControlEvent.parse(value)).toMatchObject({ postedAt: "2026-12-07T02:30:00.000Z" });
    expect(value).not.toHaveProperty("nativeHandle");
  });
  test("normalizes SMS dates, rejects mismatched types and drops malformed events", () => {
    const sms = { type: "sms_received" as const, from: "+15551234567", body: "Hi", receivedAt: 0 };
    expect(normalizeEvent("onSmsReceived", sms)).toEqual({ ...sms, receivedAt: "1970-01-01T00:00:00.000Z" });
    expect(normalizeEvent("onNotificationReceived", sms)).toBeUndefined();
    expect(normalizeEvent("onNotificationReceived", { ...notification, notificationKey: null })).toBeUndefined();
    expect(normalizeEvent("onSmsReceived", { ...sms, receivedAt: "yesterday" })).toBeUndefined();
  });
  test("keeps removal events local", () => {
    const event = normalizeEvent("onNotificationRemoved", notification);
    expect(event).toEqual({ notificationKey: notification.notificationKey, packageName: notification.packageName });
    expect(AndroidControlEvent.safeParse(event).success).toBe(false);
  });
});

describe("Inline reply expiry", () => {
  test("expires at the deadline and rejects future timestamps", () => {
    const posted = Date.parse(notification.postedAt);
    expect(isInlineReplyFresh(notification.postedAt, posted + 899_999)).toBe(true);
    expect(isInlineReplyFresh(notification.postedAt, posted + 900_000)).toBe(false);
    expect(isInlineReplyFresh(notification.postedAt, posted - 1)).toBe(false);
    expect(isInlineReplyFresh("invalid", posted)).toBe(false);
  });
  test("suppresses expired reply capability", () => {
    const postedAt = new Date(Date.now() - 16 * 60_000).toISOString();
    expect(normalizeEvent("onNotificationReceived", { ...notification, postedAt })?.canInlineReply).toBe(false);
  });
});

test.each(["ios", "web", "android"])("native fallback is safe on %s", async (platform) => {
  let loaded = false;
  const control = createAndroidControl(platform, () => { loaded = true; return null; });
  expect(loaded).toBe(platform === "android");
  expect(control.isSupported).toBe(false);
  expect((await control.getCapabilities()).isSupported).toBe(false);
  expect(await control.requestPermissions("sms")).toEqual(await control.getCapabilities());
  expect(await control.listActiveNotifications()).toEqual([]);
  expect(await control.getAccessibilityTree()).toBeNull();
  expect(await control.sendSms("+15551234567", "Hi")).toMatchObject({ ok: false });
  expect(() => control.addListener("onSmsReceived", () => { throw new Error("Unexpected event"); }).remove()).not.toThrow();
});

describe("Helm Voice fallbacks", () => {
  test.each(["ios", "web", "android"])("voice API degrades safely on %s without the native module", async (platform) => {
    const control = createAndroidControl(platform, () => null);
    const capabilities = await control.getCapabilities();
    expect(capabilities).toMatchObject({
      microphone: false, overlayPermission: false, voiceImeEnabled: false, voiceImeSelected: false,
      voiceOverlayRunning: false, voiceConfigured: false,
    });
    expect(await control.requestPermissions("microphone")).toEqual(capabilities);
    expect(await control.openImePicker()).toMatchObject({ ok: false });
    expect(await control.startVoiceOverlay(true)).toMatchObject({ ok: false });
    expect(await control.stopVoiceOverlay()).toMatchObject({ ok: false });
    expect(await control.startNativeRecording()).toMatchObject({ ok: false });
    expect(await control.stopNativeRecording()).toEqual({ ok: false, error: expect.any(String) });
    expect(await control.cancelNativeRecording()).toMatchObject({ ok: false });
    await expect(control.configureVoice({ podOrigin: "https://pod.example", token: "t" })).resolves.toBeUndefined();
    expect(() => control.addListener("onVoiceEvent", () => { throw new Error("Unexpected event"); }).remove()).not.toThrow();
  });
});

describe("Helm Voice native bridge", () => {
  type Listener = (payload: unknown) => void;
  function fakeNative() {
    const calls: unknown[][] = [];
    const listeners = new Map<string, Listener>();
    const record = (name: string, result: unknown) => async (...args: unknown[]) => { calls.push([name, ...args]); return result; };
    const capabilities = {
      isSupported: true, flavor: "sideload", notificationListener: false, smsAvailable: true, smsReceive: false, smsRead: false,
      smsSend: false, accessibilityAvailable: true, accessibilityService: true, microphone: true, overlayPermission: true,
      voiceImeEnabled: true, voiceImeSelected: false, voiceOverlayRunning: false, voiceConfigured: true,
    };
    const native = {
      getCapabilities: record("getCapabilities", capabilities),
      requestPermissions: record("requestPermissions", capabilities),
      listActiveNotifications: record("listActiveNotifications", []),
      replyToNotification: record("replyToNotification", { ok: true }),
      listRecentSms: record("listRecentSms", []),
      sendSms: record("sendSms", { ok: true }),
      launchIntent: record("launchIntent", { ok: true }),
      getAccessibilityTree: record("getAccessibilityTree", null),
      performAccessibilityAction: record("performAccessibilityAction", { ok: true }),
      configureEventForwarding: record("configureEventForwarding", undefined),
      openImePicker: record("openImePicker", { ok: true }),
      configureVoice: record("configureVoice", undefined),
      startVoiceOverlay: record("startVoiceOverlay", { ok: true }),
      stopVoiceOverlay: record("stopVoiceOverlay", { ok: true }),
      startNativeRecording: record("startNativeRecording", { ok: true }),
      stopNativeRecording: record("stopNativeRecording", { ok: true, audioBase64: "UklGRg==", durationMs: 1234.4, mimeType: "audio/wav" }),
      cancelNativeRecording: record("cancelNativeRecording", { ok: true }),
      addListener(name: string, callback: Listener) {
        listeners.set(name, callback);
        return { remove: () => listeners.delete(name) };
      },
    };
    return { native, calls, listeners };
  }

  test("exposes voice capabilities and permission kinds", async () => {
    const { native, calls } = fakeNative();
    const control = createAndroidControl("android", () => native as never);
    expect(control.isSupported).toBe(true);
    expect(await control.getCapabilities()).toMatchObject({ microphone: true, overlayPermission: true, voiceImeEnabled: true, voiceConfigured: true });
    for (const kind of ["microphone", "overlay", "ime"] as const) await control.requestPermissions(kind);
    expect(calls.filter(([name]) => name === "requestPermissions")).toEqual([
      ["requestPermissions", "microphone"], ["requestPermissions", "overlay"], ["requestPermissions", "ime"],
    ]);
  });

  test("passes voice settings, overlay and IME calls through", async () => {
    const { native, calls } = fakeNative();
    const control = createAndroidControl("android", () => native as never);
    const settings = { podOrigin: "https://pod.example", token: "secret", mode: "agent" as const, agentRoleId: "main", snippets: [{ trigger: "sig", replacement: "Thanks!" }] };
    await control.configureVoice(settings);
    await control.configureVoice(null);
    expect(await control.startVoiceOverlay()).toEqual({ ok: true });
    await control.startVoiceOverlay(true);
    expect(await control.stopVoiceOverlay()).toEqual({ ok: true });
    expect(await control.openImePicker()).toEqual({ ok: true });
    expect(calls).toEqual([
      ["configureVoice", settings], ["configureVoice", null], ["startVoiceOverlay", false], ["startVoiceOverlay", true],
      ["stopVoiceOverlay"], ["openImePicker"],
    ]);
  });

  test("normalizes native recording results", async () => {
    const { native } = fakeNative();
    const control = createAndroidControl("android", () => native as never);
    expect(await control.startNativeRecording()).toEqual({ ok: true });
    expect(await control.stopNativeRecording()).toEqual({ ok: true, audioBase64: "UklGRg==", durationMs: 1234, mimeType: "audio/wav" });
    native.stopNativeRecording = async () => ({ ok: false, error: "Helm is not recording" }) as never;
    expect(await control.stopNativeRecording()).toEqual({ ok: false, error: "Helm is not recording" });
    native.stopNativeRecording = async () => ({ ok: true, audioBase64: "" }) as never;
    expect(await control.stopNativeRecording()).toEqual({ ok: false, error: "Native recording failed" });
    expect(await control.cancelNativeRecording()).toEqual({ ok: true });
  });

  test("delivers normalized voice and level events and drops malformed ones", () => {
    const { native, listeners } = fakeNative();
    const control = createAndroidControl("android", () => native as never);
    const events: unknown[] = [];
    const levels: unknown[] = [];
    const voice = control.addListener("onVoiceEvent", (event) => events.push(event));
    control.addListener("onVoiceLevel", (event) => levels.push(event));
    const at = "2026-12-16T10:00:00.000Z";
    listeners.get("onVoiceEvent")?.({ type: "dispatched", source: "overlay", mode: "agent", text: "Plan my day", threadId: "t1", runId: "r1", at, token: "nope" });
    listeners.get("onVoiceEvent")?.({ type: "error", source: "ime", error: "Can't reach your Helm pod", retryable: true, durationMs: 1500.6, at });
    listeners.get("onVoiceEvent")?.({ type: "unknown", at });
    listeners.get("onVoiceEvent")?.({ type: "inserted" });
    listeners.get("onVoiceLevel")?.({ level: 1.7, durationMs: 640 });
    listeners.get("onVoiceLevel")?.({ level: "loud", durationMs: 640 });
    expect(events).toEqual([
      { type: "dispatched", source: "overlay", mode: "agent", text: "Plan my day", threadId: "t1", runId: "r1", at },
      { type: "error", source: "ime", error: "Can't reach your Helm pod", retryable: true, durationMs: 1501, at },
    ]);
    expect(levels).toEqual([{ level: 1, durationMs: 640 }]);
    voice.remove();
    expect(listeners.has("onVoiceEvent")).toBe(false);
  });

  test("voice events never parse as mesh Android events", () => {
    const event = normalizeEvent("onVoiceEvent", { type: "transcribed", text: "hi", at: "2026-12-16T10:00:00.000Z" });
    expect(event).toBeDefined();
    expect(AndroidControlEvent.safeParse(event).success).toBe(false);
  });
});
