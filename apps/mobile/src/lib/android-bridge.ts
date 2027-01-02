import AsyncStorage from "@react-native-async-storage/async-storage";
import androidControl, {
  type AndroidCapabilities, type NativeResult, type PermissionKind, type VoiceEvent, type VoiceSnippet,
} from "@helm/android-control";
import { AndroidCommand, AndroidControlEvent, ulidTime } from "@helm/protocol";
import { Alert } from "react-native";
import { podRoutes } from "./pod-address";
import type { PodClient } from "./pod-client";

export interface BridgePreferences {
  notifications: boolean;
  sms: boolean;
  accessibility: boolean;
  allowedPackages: string[];
}

export interface EventPreview {
  id: string;
  source: string;
  description: string;
  at: string;
}

export interface BridgeSnapshot {
  preferences: BridgePreferences;
  capabilities?: AndroidCapabilities;
  preview: EventPreview[];
  error?: string;
  /** Last 12 local Helm Voice events (keyboard, floating bubble, in-app), newest first. Never forwarded. */
  voiceEvents: VoiceEvent[];
}

/** Native voice options layered on top of the active pod origin + token. */
export interface VoiceSyncOptions {
  autoPaste?: boolean;
  snippets?: VoiceSnippet[];
}

const MAX_VOICE_EVENTS = 12;

type CommandResult = Extract<AndroidControlEvent, { type: "command_result" }>;
const PREFS_KEY = "helm.android.preferences";
const OWNER_HEADERS = { "X-Helm-Scope": "owner" };
const defaultPreferences: BridgePreferences = {
  notifications: false, sms: false, accessibility: false, allowedPackages: [],
};
const appPackage = /^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/;

export function normalizePackages(values: string[]): string[] {
  const packages = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (packages.length > 50 || packages.some((name) => !appPackage.test(name))) {
    throw new Error("Enter up to 50 Android package names, separated by commas or spaces");
  }
  return packages;
}

function confirmDeviceAction(title: string, details: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const abort = () => finish(false);
    const finish = (accepted: boolean) => {
      signal.removeEventListener("abort", abort);
      resolve(accepted && !signal.aborted);
    };
    signal.addEventListener("abort", abort, { once: true });
    Alert.alert(title, details, [
      { text: "Deny", style: "cancel", onPress: () => finish(false) },
      { text: "Allow once", onPress: () => finish(true) },
    ], { cancelable: true, onDismiss: abort });
  });
}

export class AndroidBridge {
  private snapshot: BridgeSnapshot = { preferences: defaultPreferences, preview: [], voiceEvents: [] };
  private voiceOptions: VoiceSyncOptions = {};
  private voiceConfiguration: Promise<void> = Promise.resolve();
  /** Pod the native voice surfaces were last set up for. */
  private voiceOrigin?: string;
  private listeners = new Set<() => void>();
  private configuration: Promise<void> = Promise.resolve();
  private commands?: AbortController;
  private commandTimer?: ReturnType<typeof setTimeout>;
  private subscriptions: { remove(): void }[] = [];
  private previewId = 0;
  private accessibilityCommand?: { packageName: string; refs: Set<string> };

  constructor(private readonly pod: PodClient) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(changes: Partial<BridgeSnapshot>) {
    this.snapshot = { ...this.snapshot, ...changes };
    this.listeners.forEach((listener) => listener());
  }

  async restore() {
    const stored = await AsyncStorage.getItem(PREFS_KEY);
    if (stored) {
      const data = JSON.parse(stored) as Partial<BridgePreferences>;
      this.update({ preferences: {
        notifications: data.notifications === true,
        sms: data.sms === true,
        accessibility: data.accessibility === true,
        allowedPackages: normalizePackages(Array.isArray(data.allowedPackages) ? data.allowedPackages : []),
      } });
    }
    await this.refreshCapabilities();
    await this.syncForwarding();
  }

  start() {
    if (!androidControl.isSupported || this.subscriptions.length) return;
    this.subscriptions = [
      androidControl.addListener("onNotificationReceived", (event) => this.preview(event)),
      androidControl.addListener("onSmsReceived", (event) => this.preview(event)),
      androidControl.addListener("onNotificationRemoved", ({ packageName }) => {
        if (this.snapshot.preferences.notifications && this.allowed(packageName)) {
          this.addPreview(packageName, "Notification removed", new Date().toISOString());
        }
      }),
      androidControl.addListener("onVoiceEvent", (event) => this.recordVoiceEvent(event)),
    ];
  }

  private recordVoiceEvent(event: VoiceEvent) {
    this.update({ voiceEvents: [event, ...this.snapshot.voiceEvents].slice(0, MAX_VOICE_EVENTS) });
    if (event.type === "overlay_started" || event.type === "overlay_stopped") void this.refreshCapabilities().catch(() => undefined);
  }

  /**
   * Pushes the active pod origin + token and voice options to the native Helm Voice keyboard and floating
   * bubble (stored encrypted on-device). Options merge with the last synced ones; unpaired clears them.
   */
  syncVoiceConfig(options: VoiceSyncOptions = {}): Promise<void> {
    this.voiceOptions = { ...this.voiceOptions, ...options };
    const settings = this.pod.getSettings();
    const voice = this.voiceOptions;
    const desired = settings ? {
      podOrigin: settings.url,
      token: settings.token,
      ...(voice.autoPaste !== undefined && { autoPaste: voice.autoPaste }),
      ...(voice.snippets && { snippets: voice.snippets }),
    } : null;
    const run = this.voiceConfiguration.catch(() => undefined).then(async () => {
      if (!androidControl.isSupported) return;
      const previous = this.voiceOrigin;
      this.voiceOrigin = desired?.podOrigin;
      // Only `null` deletes the failed recording that the bubble and keyboard keep. It must not outlive a forgotten pod.
      if (desired && previous && !this.pod.getPods().some((pod) => pod.url === previous)) await androidControl.configureVoice(null);
      await androidControl.configureVoice(desired);
      await this.refreshCapabilities();
    });
    this.voiceConfiguration = run;
    return run;
  }

  openImePicker(): Promise<NativeResult> {
    return androidControl.openImePicker();
  }

  async startVoiceOverlay(): Promise<NativeResult> {
    const result = await androidControl.startVoiceOverlay(false);
    await this.refreshCapabilities().catch(() => undefined);
    return result;
  }

  async stopVoiceOverlay(): Promise<NativeResult> {
    const result = await androidControl.stopVoiceOverlay();
    await this.refreshCapabilities().catch(() => undefined);
    return result;
  }

  /** Launch reason set by the Quick Settings tile (`voiceOverlay`) or the voice keyboard (`voiceSetup`). */
  consumeOpenReason(): Promise<string | null> {
    return androidControl.consumeOpenReason();
  }

  stop() {
    this.setForeground(false);
    for (const subscription of this.subscriptions) subscription.remove();
    this.subscriptions = [];
  }

  private allowed(packageName: string) {
    return this.snapshot.preferences.allowedPackages.includes(packageName);
  }

  private preview(event: AndroidControlEvent) {
    const preferences = this.snapshot.preferences;
    if (event.type === "notification_received" && preferences.notifications && this.allowed(event.packageName)) {
      this.addPreview(event.appName, event.title || event.text, event.postedAt);
    }
    if (event.type === "sms_received" && preferences.sms) {
      this.addPreview("SMS", `Message from ${event.from}`, event.receivedAt);
    }
  }

  private addPreview(source: string, description: string, at: string) {
    this.update({ preview: [{ id: String(++this.previewId), source, description, at }, ...this.snapshot.preview].slice(0, 8) });
  }

  async refreshCapabilities() {
    this.update({ capabilities: await androidControl.getCapabilities() });
  }

  async requestPermission(kind: PermissionKind) {
    this.update({ capabilities: await androidControl.requestPermissions(kind) });
  }

  async savePreferences(value: BridgePreferences) {
    const allowedPackages = normalizePackages(value.allowedPackages);
    const preferences = { ...value, allowedPackages };
    const previous = this.snapshot.preferences;
    this.update({ preferences, preview: [], error: undefined });
    this.accessibilityCommand = undefined;
    try {
      await this.syncForwarding();
      await AsyncStorage.setItem(PREFS_KEY, JSON.stringify(preferences));
    } catch (error) {
      this.update({ preferences: previous });
      await this.syncForwarding().catch(() => undefined);
      throw error;
    }
  }

  syncForwarding() {
    const settings = this.pod.getSettings();
    const prefs = this.snapshot.preferences;
    const desired = settings && (prefs.notifications || prefs.sms) ? {
      endpoint: settings.url + podRoutes.androidEvents,
      token: settings.token,
      notifications: prefs.notifications,
      sms: prefs.sms,
      allowedPackages: prefs.allowedPackages,
    } : null;
    this.configuration = this.configuration.catch(() => undefined)
      .then(() => androidControl.configureEventForwarding(desired));
    return this.configuration;
  }

  async pauseForwarding() {
    this.setForeground(false);
    this.configuration = this.configuration.catch(() => undefined)
      .then(() => androidControl.configureEventForwarding(null));
    await this.configuration;
    this.accessibilityCommand = undefined;
  }

  /** Clears notification/SMS previews, voice events, and (on full sign-out/disconnect) native forwarding & voice cache. */
  async clearSessionData(opts: { full?: boolean } = {}) {
    this.accessibilityCommand = undefined;
    if (this.snapshot.preview.length || this.snapshot.voiceEvents.length || this.snapshot.error) {
      this.update({ preview: [], voiceEvents: [], error: undefined });
    }
    if (!opts.full) return;
    this.voiceOptions = {};
    this.voiceOrigin = undefined;
    await this.pauseForwarding().catch(() => undefined);
    if (androidControl.isSupported) {
      await androidControl.stopVoiceOverlay().catch(() => undefined);
      await androidControl.configureVoice(null).catch(() => undefined);
    }
  }

  setForeground(active: boolean) {
    if (!active || !androidControl.isSupported) {
      this.commands?.abort();
      this.commands = undefined;
      clearTimeout(this.commandTimer);
      return;
    }
    if (this.commands) return;
    const controller = new AbortController();
    this.commands = controller;
    void this.poll(controller.signal);
  }

  private async poll(signal: AbortSignal) {
    const prefs = this.snapshot.preferences;
    let delay = 5_000;
    try {
      if (this.pod.getSnapshot().state !== "online" || (!prefs.notifications && !prefs.sms && !prefs.accessibility && prefs.allowedPackages.length === 0)) return;
      const response = await this.pod.request(podRoutes.androidCommands, { signal, headers: OWNER_HEADERS });
      if (response.status === 204 || response.status === 404 || response.status === 405) {
        if (response.status !== 204) delay = 30_000;
        return;
      }
      if (!response.ok) throw new Error(`Android command endpoint returned HTTP ${response.status}`);
      const command = AndroidCommand.parse(await response.json());
      if (!signal.aborted) await this.handle(command, signal);
      if (this.snapshot.error) this.update({ error: undefined });
    } catch (error) {
      if (!signal.aborted) this.update({ error: error instanceof Error ? error.message : "Android command failed" });
      delay = 15_000;
    } finally {
      if (!signal.aborted) this.commandTimer = setTimeout(() => void this.poll(signal), delay);
    }
  }

  private async handle(command: AndroidCommand, signal: AbortSignal) {
    const origin = this.pod.getSettings()?.url;
    if (!origin || signal.aborted) return;
    const key = `helm.android.commands.${origin}`;
    const status = JSON.parse(await AsyncStorage.getItem(key) ?? "{}") as Record<string, CommandResult>;
    const { commandId } = command;
    const prior = status[commandId];
    let result = prior;
    const failed = (error: string): CommandResult => ({ type: "command_result", commandId, ok: false, error });
    const age = Date.now() - ulidTime(commandId);
    if (!prior) {
      if (signal.aborted) return;
      // Persist the claim before invoking a native side effect.
      status[commandId] = failed("A prior app session may have handled this command");
      const save = () => AsyncStorage.setItem(key, JSON.stringify(
        Object.fromEntries(Object.entries(status).slice(-100)),
      ));
      await save();
      try {
        if (age > 10 * 60_000 || age < -2 * 60_000) throw new Error("Command expired");
        if (signal.aborted) throw new Error("Device session changed");
        const outcome = await this.execute(command, signal);
        result = { type: "command_result", commandId, ...outcome };
      } catch (error) {
        result = failed(error instanceof Error ? error.message : "Android command failed");
      }
      status[commandId] = result;
      await save();
    }
    if (!signal.aborted && this.pod.getSettings()?.url === origin) await this.report(result!, signal);
  }

  private async report(event: AndroidControlEvent, signal: AbortSignal) {
    const wire = AndroidControlEvent.parse(event);
    const response = await this.pod.request(podRoutes.androidEvents, {
      signal, method: "POST", body: JSON.stringify(wire),
      headers: {
        ...OWNER_HEADERS,
        "Idempotency-Key": `${"commandId" in wire ? wire.commandId : "event"}:${wire.type}`,
      },
    });
    if (!response.ok && response.status !== 409) throw new Error(`Android ingress returned HTTP ${response.status}`);
  }

  private async authorize(title: string, details: string, signal: AbortSignal) {
    if (!await confirmDeviceAction(title, details, signal)) throw new Error("Device owner declined the command");
    if (signal.aborted) throw new Error("Device session changed");
  }

  private async execute(command: AndroidCommand, signal: AbortSignal): Promise<{ ok: boolean; error?: string }> {
    const prefs = this.snapshot.preferences;
    switch (command.type) {
      case "inline_reply": {
        if (!prefs.notifications) throw new Error("Notification Bridge is off");
        const notifications = await androidControl.listActiveNotifications();
        const target = notifications.find((notification) => notification.notificationKey === command.notificationKey);
        if (!target || !target.canInlineReply || !this.allowed(target.packageName)) {
          throw new Error("The notification is unavailable for an inline reply");
        }
        await this.authorize(`Reply in ${target.appName}?`, command.text, signal);
        if (!this.snapshot.preferences.notifications || !this.allowed(target.packageName)) throw new Error("Bridge permissions changed");
        return androidControl.replyToNotification(command.notificationKey, command.text);
      }
      case "sms_send":
        if (!prefs.sms) throw new Error("SMS Bridge is off");
        await this.authorize(`Send SMS to ${command.to}?`, command.body, signal);
        if (!this.snapshot.preferences.sms) throw new Error("SMS Bridge is off");
        return androidControl.sendSms(command.to, command.body);
      case "launch_intent": {
        const packageName = command.packageName;
        if (!packageName || !this.allowed(packageName)) throw new Error("Intent requires an allowlisted Android package");
        await this.authorize(`Open ${packageName}?`, [command.action, command.data, command.extras && JSON.stringify(command.extras)].filter(Boolean).join("\n"), signal);
        if (!this.allowed(packageName)) throw new Error("Bridge permissions changed");
        return androidControl.launchIntent(command.action, command.data, packageName, command.extras);
      }
      case "accessibility_snapshot": {
        if (!prefs.accessibility) throw new Error("Accessibility Bridge is off");
        const snapshot = await androidControl.getAccessibilityTree();
        if (!snapshot || !this.allowed(snapshot.packageName) ||
            (command.packageName && command.packageName !== snapshot.packageName)) {
          throw new Error("The active app is not in the accessibility allowlist");
        }
        const refs = new Set<string>();
        const stack = [snapshot.root];
        for (let node = stack.pop(); node; node = stack.pop()) {
          if (node.clickable) refs.add(node.ref);
          stack.push(...node.children);
        }
        await this.report({
          type: "accessibility_snapshot", commandId: command.commandId, packageName: snapshot.packageName, tree: JSON.stringify(snapshot.root),
        }, signal);
        this.accessibilityCommand = { packageName: snapshot.packageName, refs };
        return { ok: true };
      }
      case "accessibility_tap":
        if (!prefs.accessibility || !("ref" in command.target) || !this.accessibilityCommand ||
            !this.allowed(this.accessibilityCommand.packageName) || !this.accessibilityCommand.refs.has(command.target.ref)) {
          throw new Error("Tap requires a current reference from an allowed app");
        }
        return androidControl.performAccessibilityAction(command.target.ref);
    }
  }
}
