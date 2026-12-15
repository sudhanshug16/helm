import { AndroidControlEvent } from "@helm/protocol/mesh";
import type {
  AccessibilityAction, AccessibilityTree, AndroidCapabilities, AndroidControl, EventForwardingSettings,
  EventMap, NativeRecordingResult, NativeResult, PermissionKind, Subscription, VoiceEvent, VoiceEventType,
  VoiceLevelEvent, VoiceSettings,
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
  openImePicker(): Promise<NativeResult>;
  configureVoice(settings: VoiceSettings | null): Promise<void>;
  startVoiceOverlay(autoRecord: boolean): Promise<NativeResult>;
  stopVoiceOverlay(): Promise<NativeResult>;
  startNativeRecording(): Promise<NativeResult>;
  stopNativeRecording(): Promise<NativeRecordingResult | NativeResult>;
  cancelNativeRecording(): Promise<NativeResult>;
  consumeOpenReason?(): Promise<string | null>;
  copyToClipboard?(text: string): Promise<NativeResult>;
  addListener(name: keyof EventMap, callback: (payload: unknown) => void): Subscription;
}

const unsupported: AndroidCapabilities = {
  isSupported: false, flavor: null, notificationListener: false, smsAvailable: false, smsReceive: false,
  smsRead: false, smsSend: false, accessibilityAvailable: false, accessibilityService: false,
  microphone: false, overlayPermission: false, voiceImeEnabled: false, voiceImeSelected: false,
  voiceOverlayRunning: false, voiceConfigured: false,
};
const UNAVAILABLE = "Android Control requires a native Android build";
const unavailable = (): NativeResult => ({ ok: false, error: UNAVAILABLE });

const INLINE_REPLY_TTL_MS = 15 * 60_000;

export function isInlineReplyFresh(postedAt: string, now = Date.now()): boolean {
  const age = now - Date.parse(postedAt);
  return age >= 0 && age < INLINE_REPLY_TTL_MS;
}

const VOICE_EVENT_TYPES: ReadonlySet<string> = new Set<VoiceEventType>([
  "overlay_started", "overlay_stopped", "mode_changed", "recording_started", "recording_stopped", "recording_cancelled",
  "recording_limit", "transcribing", "transcribed", "inserted", "copied", "dispatched", "error",
]);

function normalizeVoiceEvent(fields: Record<string, unknown>): VoiceEvent | undefined {
  const { type, at } = fields;
  if (typeof type !== "string" || !VOICE_EVENT_TYPES.has(type) || typeof at !== "string") return undefined;
  const event: VoiceEvent = { type: type as VoiceEventType, at };
  if (fields.source === "ime" || fields.source === "overlay" || fields.source === "app") event.source = fields.source;
  if (fields.mode === "dictate" || fields.mode === "agent") event.mode = fields.mode;
  for (const key of ["text", "provider", "threadId", "runId", "error"] as const) {
    const value = fields[key];
    if (typeof value === "string") event[key] = value;
  }
  for (const key of ["latencyMs", "durationMs"] as const) {
    const value = fields[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) event[key] = Math.round(value);
  }
  for (const key of ["polished", "retryable"] as const) {
    const value = fields[key];
    if (typeof value === "boolean") event[key] = value;
  }
  return event;
}

function normalizeVoiceLevel(fields: Record<string, unknown>): VoiceLevelEvent | undefined {
  const { level, durationMs } = fields;
  if (typeof level !== "number" || !Number.isFinite(level) || typeof durationMs !== "number" || !Number.isFinite(durationMs)) return undefined;
  return { level: Math.min(1, Math.max(0, level)), durationMs: Math.max(0, Math.round(durationMs)) };
}

function normalizeRecording(value: unknown): NativeRecordingResult {
  const fields = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (fields.ok === true && typeof fields.audioBase64 === "string" && fields.audioBase64.length > 0) {
    const durationMs = typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs) ? Math.max(0, Math.round(fields.durationMs)) : 0;
    return { ok: true, audioBase64: fields.audioBase64, durationMs, mimeType: "audio/wav" };
  }
  return { ok: false, error: typeof fields.error === "string" ? fields.error : "Native recording failed" };
}

export function normalizeEvent<K extends keyof EventMap>(name: K, value: unknown): EventMap[K] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const fields = value as Record<string, unknown>;
  if (name === "onVoiceEvent") return normalizeVoiceEvent(fields) as EventMap[K] | undefined;
  if (name === "onVoiceLevel") return normalizeVoiceLevel(fields) as EventMap[K] | undefined;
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
    async openImePicker() { return native?.openImePicker() ?? unavailable(); },
    async configureVoice(settings) { await native?.configureVoice(settings); },
    async startVoiceOverlay(autoRecord = false) { return native?.startVoiceOverlay(autoRecord) ?? unavailable(); },
    async stopVoiceOverlay() { return native?.stopVoiceOverlay() ?? unavailable(); },
    async startNativeRecording() { return native?.startNativeRecording() ?? unavailable(); },
    async stopNativeRecording() {
      return native ? normalizeRecording(await native.stopNativeRecording()) : { ok: false, error: UNAVAILABLE };
    },
    async cancelNativeRecording() { return native?.cancelNativeRecording() ?? unavailable(); },
    async consumeOpenReason() { return (await native?.consumeOpenReason?.()) ?? null; },
    async copyToClipboard(text) { return (await native?.copyToClipboard?.(text)) ?? unavailable(); },
    addListener(name, callback) {
      return native?.addListener(name, (payload) => {
        const event = normalizeEvent(name, payload);
        if (event) callback(event);
      }) ?? { remove() {} };
    },
  };
}
