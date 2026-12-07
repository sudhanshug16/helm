import { AndroidControlEvent } from "@helm/protocol/mesh";
import type {
  AccessibilityAction, AccessibilityTree, AndroidCapabilities, AndroidControl, EventForwardingSettings,
  EventMap, NativeResult, PermissionKind, Subscription,
} from "./types";

export interface NativeAndroidControl {
  getCapabilities(): Promise<AndroidCapabilities>;
  requestPermissions(kind: PermissionKind): Promise<AndroidCapabilities>;
  listActiveNotifications(): Promise<unknown[]>;
  replyToNotification(key: string, text: string): Promise<NativeResult>;
  listRecentSms(limit: number): Promise<unknown[]>;
  sendSms(address: string, body: string, subscriptionId: number | null): Promise<NativeResult>;
  launchIntent(action: string, uri: string | null, packageName: string | null, extras: Record<string, string | number | boolean>): Promise<NativeResult>;
  getAccessibilityTree(): Promise<{ packageName: string; tree: string } | null>;
  performAccessibilityAction(ref: string, action: AccessibilityAction, text: string | null): Promise<NativeResult>;
  configureEventForwarding(settings: EventForwardingSettings | null): Promise<void>;
  addListener(name: keyof EventMap, callback: (payload: unknown) => void): Subscription;
}

const unsupported: AndroidCapabilities = {
  isSupported: false, flavor: null, notificationListener: false, smsAvailable: false, smsReceive: false,
  smsRead: false, smsSend: false, accessibilityAvailable: false, accessibilityService: false,
};
const unavailable = (): NativeResult => ({ ok: false, error: "Android Control requires a native Android build" });

const INLINE_REPLY_TTL_MS = 15 * 60_000;

export function isInlineReplyFresh(postedAt: string, now = Date.now()): boolean {
  const age = now - Date.parse(postedAt);
  return age >= 0 && age < INLINE_REPLY_TTL_MS;
}

export function normalizeEvent<K extends keyof EventMap>(name: K, value: unknown): EventMap[K] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const fields = value as Record<string, unknown>;
  if (name === "onNotificationRemoved") {
    const { notificationKey, packageName } = fields;
    if (typeof notificationKey !== "string" || typeof packageName !== "string") return undefined;
    return { notificationKey, packageName } as EventMap[K];
  }
  const notification = name === "onNotificationReceived";
  const type = notification ? "notification_received" : "sms_received";
  const timeKey = notification ? "postedAt" : "receivedAt";
  const stamp = fields[timeKey];
  const date = typeof stamp === "number" || typeof stamp === "string" ? new Date(stamp) : undefined;
  if (!date || !Number.isFinite(date.getTime()) || fields.type !== type) return undefined;
  const result = AndroidControlEvent.safeParse({ ...fields, [timeKey]: date.toISOString() });
  if (!result.success) return undefined;
  if (result.data.type === "notification_received" && !isInlineReplyFresh(result.data.postedAt)) {
    return { ...result.data, canInlineReply: false } as EventMap[K];
  }
  return result.data as EventMap[K];
}

export function createAndroidControl(platform: string, load: () => NativeAndroidControl | null): AndroidControl {
  const native = platform === "android" ? load() : null;
  return {
    isSupported: Boolean(native),
    async getCapabilities() { return native ? native.getCapabilities() : { ...unsupported }; },
    async requestPermissions(kind = "notification") { return native ? native.requestPermissions(kind) : { ...unsupported }; },
    async listActiveNotifications() {
      const items = await native?.listActiveNotifications() ?? [];
      return items.flatMap((item) => normalizeEvent("onNotificationReceived", item) ?? []);
    },
    async replyToNotification(key, text) { return native?.replyToNotification(key, text) ?? unavailable(); },
    async listRecentSms(limit = 20) {
      const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 20;
      const items = await native?.listRecentSms(bounded) ?? [];
      return items.flatMap((item) => normalizeEvent("onSmsReceived", item) ?? []);
    },
    async sendSms(address, body, subscriptionId) { return native?.sendSms(address, body, subscriptionId ?? null) ?? unavailable(); },
    async launchIntent(action, uri, packageName, extras = {}) {
      return native?.launchIntent(action, uri ?? null, packageName ?? null, extras) ?? unavailable();
    },
    async getAccessibilityTree() {
      const result = await native?.getAccessibilityTree();
      return result ? { packageName: result.packageName, root: JSON.parse(result.tree) as AccessibilityTree["root"] } : null;
    },
    async performAccessibilityAction(ref, action, text) {
      return native?.performAccessibilityAction(ref, action, text ?? null) ?? unavailable();
    },
    async configureEventForwarding(settings) { await native?.configureEventForwarding(settings); },
    addListener(name, callback) {
      return native?.addListener(name, (payload) => {
        const event = normalizeEvent(name, payload);
        if (event) callback(event);
      }) ?? { remove() {} };
    },
  };
}
