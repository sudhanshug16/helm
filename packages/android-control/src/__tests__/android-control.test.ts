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
