import type { AndroidControlEvent } from "@helm/protocol/mesh";

export type NotificationEvent = Extract<AndroidControlEvent, { type: "notification_received" }>;
export type SmsEvent = Extract<AndroidControlEvent, { type: "sms_received" }>;

// Notification removal is local lifecycle information. The mesh has no removal frame.
export interface NotificationRemoval {
  notificationKey: string;
  packageName: string;
}

export type VoiceMode = "dictate" | "agent";
export type VoiceSource = "ime" | "overlay" | "app";
export type VoiceEventType =
  | "overlay_started"
  | "overlay_stopped"
  | "mode_changed"
  | "recording_started"
  | "recording_stopped"
  | "recording_cancelled"
  | "recording_limit"
  | "transcribing"
  | "transcribed"
  | "inserted"
  | "copied"
  | "dispatched"
  | "error";

/** Local lifecycle event from Helm Voice (keyboard, floating bubble, in-app capture). Never forwarded to the pod. */
export interface VoiceEvent {
  type: VoiceEventType;
  source?: VoiceSource;
  mode?: VoiceMode;
  /** Final (polished) transcript for transcribed / inserted / copied / dispatched. */
  text?: string;
  provider?: string;
  polished?: boolean;
  latencyMs?: number;
  durationMs?: number;
  /** `run.dispatch` result for Talk-to-Agent handoffs. */
  threadId?: string;
  runId?: string;
  error?: string;
  /** True when the failed recording is spooled on-device for a one-tap retry. */
  retryable?: boolean;
  /** ISO timestamp. */
  at: string;
}

/** Live input level while in-app native recording runs (~15 fps). */
export interface VoiceLevelEvent {
  /** Normalized loudness, 0..1. */
  level: number;
  durationMs: number;
}

export type EventMap = {
  onNotificationReceived: NotificationEvent;
  onNotificationRemoved: NotificationRemoval;
  onSmsReceived: SmsEvent;
  onVoiceEvent: VoiceEvent;
  onVoiceLevel: VoiceLevelEvent;
};

export type PermissionKind = "notification" | "sms" | "accessibility" | "microphone" | "overlay" | "ime";
export type AccessibilityAction = "click" | "setText" | "scrollForward" | "scrollBackward";

export interface AndroidCapabilities {
  isSupported: boolean;
  flavor: "play" | "sideload" | null;
  notificationListener: boolean;
  smsAvailable: boolean;
  smsReceive: boolean;
  smsRead: boolean;
  smsSend: boolean;
  accessibilityAvailable: boolean;
  accessibilityService: boolean;
  /** RECORD_AUDIO granted. */
  microphone: boolean;
  /** "Display over other apps" granted (floating voice bubble). */
  overlayPermission: boolean;
  /** Helm Voice keyboard enabled in Android's keyboard settings. */
  voiceImeEnabled: boolean;
  /** Helm Voice keyboard is the current default keyboard. */
  voiceImeSelected: boolean;
  voiceOverlayRunning: boolean;
  /** Pod origin + token stored for the native voice surfaces. */
  voiceConfigured: boolean;
}

export interface AccessibilityNode {
  ref: string;
  text: string;
  contentDesc: string;
  className: string;
  bounds: { left: number; top: number; right: number; bottom: number };
  clickable: boolean;
  editable: boolean;
  children: AccessibilityNode[];
}

export interface AccessibilityTree {
  packageName: string;
  root: AccessibilityNode;
}

export interface NativeResult {
  ok: boolean;
  error?: string;
}

export interface Subscription {
  remove(): void;
}

export interface EventForwardingSettings {
  /** Absolute helmd /api/events/android URL. */
  endpoint: string;
  token: string;
  notifications: boolean;
  sms: boolean;
  allowedPackages: string[];
}

export interface VoiceSnippet {
  trigger: string;
  replacement: string;
}

/** Native Helm Voice settings, stored encrypted (AndroidKeyStore). */
export interface VoiceSettings {
  /** Pod origin (`https://…` or a private/Tailscale IP over http); `/api/rpc` is accepted and stripped. */
  podOrigin: string;
  token: string;
  mode?: VoiceMode;
  /** Agent for Talk-to-Agent (`run.dispatch` `agent`); empty = the pod's default agent. */
  agentRoleId?: string | null;
  /** Insert dictation into the focused field via the accessibility bridge (else clipboard only). */
  autoPaste?: boolean;
  snippets?: VoiceSnippet[];
}

export type NativeRecordingResult =
  | { ok: true; audioBase64: string; durationMs: number; mimeType: "audio/wav" }
  | { ok: false; error: string };

export interface AndroidControl {
  readonly isSupported: boolean;
  getCapabilities(): Promise<AndroidCapabilities>;
  requestPermissions(kind?: PermissionKind): Promise<AndroidCapabilities>;
  listActiveNotifications(): Promise<NotificationEvent[]>;
  replyToNotification(notificationKey: string, replyText: string): Promise<NativeResult>;
  listRecentSms(limit?: number): Promise<SmsEvent[]>;
  sendSms(address: string, body: string, subscriptionId?: number): Promise<NativeResult>;
  launchIntent(action: string, uri?: string, packageName?: string, extras?: Record<string, string | number | boolean>): Promise<NativeResult>;
  getAccessibilityTree(): Promise<AccessibilityTree | null>;
  performAccessibilityAction(nodeId: string, action: AccessibilityAction, text?: string): Promise<NativeResult>;
  configureEventForwarding(settings: EventForwardingSettings | null): Promise<void>;
  /** Shows Android's keyboard picker (switch to / from Helm Voice). */
  openImePicker(): Promise<NativeResult>;
  /** Stores (or with `null` clears) the native voice settings. Rejects on an invalid origin or token. */
  configureVoice(settings: VoiceSettings | null): Promise<void>;
  startVoiceOverlay(autoRecord?: boolean): Promise<NativeResult>;
  stopVoiceOverlay(): Promise<NativeResult>;
  /** Raw 16 kHz mono WAV capture in-app; emits `onVoiceLevel`. */
  startNativeRecording(): Promise<NativeResult>;
  stopNativeRecording(): Promise<NativeRecordingResult>;
  cancelNativeRecording(): Promise<NativeResult>;
  /** Consumes any pending launch reason set by the Quick Settings tile ("voiceOverlay") or IME ("voiceSetup"). */
  consumeOpenReason(): Promise<string | null>;
  /** Copies plain text directly to Android's system clipboard. */
  copyToClipboard(text: string): Promise<NativeResult>;
  addListener<K extends keyof EventMap>(name: K, callback: (event: EventMap[K]) => void): Subscription;
}
