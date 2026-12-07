import type { AndroidControlEvent } from "@helm/protocol/mesh";

export type NotificationEvent = Extract<AndroidControlEvent, { type: "notification_received" }>;
export type SmsEvent = Extract<AndroidControlEvent, { type: "sms_received" }>;

// Notification removal is local lifecycle information. The mesh has no removal frame.
export interface NotificationRemoval {
  notificationKey: string;
  packageName: string;
}

export type EventMap = {
  onNotificationReceived: NotificationEvent;
  onNotificationRemoved: NotificationRemoval;
  onSmsReceived: SmsEvent;
};

export type PermissionKind = "notification" | "sms" | "accessibility";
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
  addListener<K extends keyof EventMap>(name: K, callback: (event: EventMap[K]) => void): Subscription;
}
