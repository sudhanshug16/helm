import type { PodBrowserTab, WebApp } from "@helm/protocol";
import type { DesktopWebNotification, WebAppBadge } from "./web-app-routing";

/**
 * The typed API Helm Desktop's Electron preload exposes as `window.helmDesktop`
 * (see `electron/preload.ts`). Absent in a plain browser and in tests, where
 * every caller falls back to web behaviour.
 */

export interface DesktopLocalPodStatus {
  bundled: boolean;
  running: boolean;
  managed: boolean;
  url: string;
  pid?: number;
  binaryPath?: string;
  error?: string;
}

export interface DesktopClientInfo { version: string; os: string; arch: string; canSelfUpdate: boolean }

export interface DesktopUpdateProgress {
  phase: "downloading" | "verifying" | "installing" | "restarting";
  progressPercent?: number;
  detail?: string;
}

export interface DesktopApplyUpdateInput { version: string; assetUrl: string; sha256SumsUrl: string; assetName: string }

export interface DesktopTabOpenInput { url?: string; appId?: string; homeUrl?: string; newTab?: boolean; pinned?: boolean; activate?: boolean }
export interface DesktopTabUpdateInput { tabId: number; pinned?: boolean; active?: boolean; paused?: boolean }
export interface DesktopTabNavigateInput { tabId: number; url?: string; action?: "back" | "forward" | "reload" }
/** Window-relative CSS px rect for the native tab view; `visible: false` hides every tab view. */
export interface DesktopTabBounds { tabId?: number; x: number; y: number; width: number; height: number; visible: boolean }
export interface DesktopAppRouteEvent { appId: string; tabId?: number }
export interface DesktopAppBadgeEvent extends WebAppBadge { appId: string }

export type DesktopBridgeStatus = {
  state: "idle" | "connecting" | "connected" | "auth_failed" | "disconnected";
  origin?: string;
  error?: string;
};

export interface DesktopShortcut { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

export interface DesktopDictationHudState {
  phase: "idle" | "listening" | "transcribing" | "polishing" | "done" | "error";
  level?: number;
  durationMs?: number;
  detail?: string;
}

export interface DesktopDictationSpool {
  id: string;
  status: "recording" | "pending" | "completed" | "failed";
  audioPath: string;
  mimeType: string;
  bytes: number;
  durationMs: number;
  appName?: string;
  text?: string;
  rawText?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DesktopDictationPermissions {
  platform: string;
  microphone: string;
  accessibility: boolean;
}

export interface DesktopDictationApi {
  configureShortcut(input: { enabled: boolean; shortcut: string }): Promise<{ registered: boolean; shortcut: string; error?: string }>;
  updateHud(state: DesktopDictationHudState): void;
  startSpool(input: { id: string; mimeType: string; appName?: string }): Promise<DesktopDictationSpool>;
  appendSpoolChunk(input: { id: string; chunkBase64: string; durationMs: number }): Promise<{ bytes: number }>;
  finishSpool(input: { id: string; durationMs: number }): Promise<{ spool: DesktopDictationSpool; audioBase64: string }>;
  markSpool(input: { id: string; status: DesktopDictationSpool["status"]; text?: string; rawText?: string; error?: string }): Promise<DesktopDictationSpool | undefined>;
  listSpools(): Promise<DesktopDictationSpool[]>;
  readSpoolAudio(id: string): Promise<{ spool: DesktopDictationSpool; audioBase64: string }>;
  deleteSpool(id: string): Promise<{ ok: true }>;
  insertText(input: { text: string; autoPaste: boolean; restoreClipboard: boolean }): Promise<{ mode: "pasted" | "copied"; needsAccessibility?: boolean }>;
  getPermissions(): Promise<DesktopDictationPermissions>;
  requestPermission(kind: "microphone" | "accessibility"): Promise<DesktopDictationPermissions>;
  onToggle(listener: (payload: { appName?: string; helmFocused: boolean }) => void): () => void;
  onCancel(listener: () => void): () => void;
}

export interface DesktopBrowserApi {
  listTabs(): Promise<PodBrowserTab[]>;
  openTab(input: DesktopTabOpenInput): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }>;
  closeTab(tabId: number): Promise<{ tabs: PodBrowserTab[] }>;
  updateTab(input: DesktopTabUpdateInput): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }>;
  navigateTab(input: DesktopTabNavigateInput): Promise<{ tab: PodBrowserTab }>;
  setBounds(bounds: DesktopTabBounds): void;
  openDevTools(tabId: number): Promise<void>;
  /** Sync the user's configured Web Apps so link clicks, preloading & OS tray icons stay up to date. */
  setWebApps?(apps: readonly WebApp[]): void;
  /** Pop a Web App out into its own standalone OS window (or focus it if already popped out). */
  popOutApp?(appId: string): Promise<{ poppedOut: string[] }>;
  /** Dock a popped-out Web App window back inside Helm's main window. */
  dockApp?(appId: string): Promise<{ poppedOut: string[] }>;
  /** Hand every native tab to the pod's agents (`/ws/chrome-ext`). Without a token, a loopback pod uses its owner token. */
  connectPodBridge(input: { origin: string; token?: string }): Promise<DesktopBridgeStatus>;
  disconnectPodBridge(): Promise<void>;
  onTabsChanged(listener: (tabs: PodBrowserTab[]) => void): () => void;
  /** Emitted when a clicked link, deep link, or OS notification switches to a Web App tab. */
  onAppRoute?(listener: (route: DesktopAppRouteEvent) => void): () => void;
  /** Emitted when an embedded Web App fires a notification parsed by Helm. */
  onNotification?(listener: (notification: DesktopWebNotification) => void): () => void;
  /** Emitted when a Web App's live unread badge (from Badging API or title) changes. */
  onAppBadge?(listener: (badge: DesktopAppBadgeEvent) => void): () => void;
  /** Emitted when Web Apps are popped out into standalone windows or docked back. */
  onPopoutChanged?(listener: (appIds: string[]) => void): () => void;
  /** Emitted when the user chooses "Hide from Dock" from an OS Dock icon's right-click menu. */
  onTrayDisabled?(listener: (appId: string) => void): () => void;
  /** Emitted when the user clicks Helm's own Dock icon while already on a Dock-pinned Web App. */
  onReturnMain?(listener: () => void): () => void;
}

export interface HelmDesktopBridge {
  platform: string;
  window: { minimize(): Promise<void>; toggleMaximize(): Promise<void>; close(): Promise<void> };
  /** Set Helm's own OS Dock / app badge count (kept strictly for Helm's Inbox, never mixed with Web Apps). */
  setAppBadge?(count: number): void;
  /** Validate (and optionally open in the system browser) an http(s) URL without credentials. */
  externalUrl(url: string, open: boolean): Promise<void>;
  pods: { read(): Promise<unknown>; write(configJson: string): Promise<void> };
  localPod: { status(): Promise<DesktopLocalPodStatus>; ensure(): Promise<DesktopLocalPodStatus>; stop(): Promise<DesktopLocalPodStatus> };
  updates: {
    clientInfo(): Promise<DesktopClientInfo>;
    apply(input: DesktopApplyUpdateInput): Promise<void>;
    onProgress(listener: (progress: DesktopUpdateProgress) => void): () => void;
  };
  browser: DesktopBrowserApi;
  /** System-wide voice-to-text dictation (global hotkey, floating HUD, crash-safe audio spool, OS paste). */
  dictation?: DesktopDictationApi;
  /** Helm shortcuts (⌘P, ⌘J, ⌘1…) pressed while a native tab had keyboard focus. */
  onShortcut(listener: (shortcut: DesktopShortcut) => void): () => void;
}

declare global {
  interface Window {
    helmDesktop?: HelmDesktopBridge;
  }
}

/** The Electron bridge, when running inside Helm Desktop. */
export function getDesktopBridge(): HelmDesktopBridge | undefined {
  return typeof window !== "undefined" ? window.helmDesktop : undefined;
}

export function isDesktop(): boolean {
  return !!getDesktopBridge();
}

/** The bridge, or an error for code paths that only run in Helm Desktop. */
export function requireDesktopBridge(): HelmDesktopBridge {
  const bridge = getDesktopBridge();
  if (!bridge) throw new Error("This action is only available in Helm Desktop.");
  return bridge;
}

/** `mac` (traffic lights), `desktop` (custom window controls), or `web`. */
export function desktopPlatform(): "mac" | "desktop" | "web" {
  const bridge = getDesktopBridge();
  if (!bridge) return "web";
  return bridge.platform === "darwin" ? "mac" : "desktop";
}
