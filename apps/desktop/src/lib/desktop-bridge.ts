import type { DiagLogEntry, PodBrowserTab, WebApp } from "@helm/protocol";
import type {
  BrowserBookmark,
  BrowserDownloadItem,
  BrowserExtensionInfo,
  BrowserFindResult,
  BrowserHistoryEntry,
  BrowserPrefs,
  BrowserTabMeta,
  ClosedTabEntry,
} from "./browser-features";
import type { DesktopOverlayActionEvent, DesktopOverlayInput, TabMenuAction } from "./browser-overlays";
import type { DesktopWebNotification, WebAppBadge } from "./web-app-routing";
import type { NavCommandSource, NavDirection } from "./nav-history";
import type { PopoutKey, PopoutSectionId } from "./popout";
import type { PointAgentOption, PointChatSnapshot, PointScreenshot, PointTarget } from "./point-context";
import type {
  OsPermissionKey,
  OsPermissionsSnapshot,
  PermissionActivityEntry,
  PermissionsSnapshot,
  SiteCapability,
  SitePermissionDecision,
} from "./permissions";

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
  unresponsive?: boolean;
  otherService?: boolean;
  blockingPid?: number;
  blockingCommand?: string;
}

export interface DesktopCliInstallStatus {
  supported: boolean;
  installed: boolean;
  installedPath?: string;
  linkedPaths: string[];
  binaryPath?: string;
  inSystemPath: boolean;
  conflictPath?: string;
  detail?: string;
}

/** A right-click menu for the OS to draw, at a point in the window. */
export interface DesktopMenuInput {
  items: ({ id: string; label: string; enabled?: boolean } | { type: "separator" })[];
  x: number;
  y: number;
}

export interface DesktopClientInfo { version: string; os: string; arch: string; canSelfUpdate: boolean }

export interface DesktopUpdateProgress {
  phase: "downloading" | "verifying" | "installing" | "restarting";
  progressPercent?: number;
  detail?: string;
}

export interface DesktopApplyUpdateInput { version: string; assetUrl: string; sha256SumsUrl: string; assetName: string }

export interface DesktopTabOpenInput { url?: string; appId?: string; homeUrl?: string; newTab?: boolean; pinned?: boolean; activate?: boolean }
export interface DesktopDefaultBrowserStatus {
  isDefault: boolean;
  supported: boolean;
  platform: string;
  requiresOsSettings?: boolean;
  reason?: string;
}

export interface DesktopSetDefaultBrowserResult extends DesktopDefaultBrowserStatus {
  openedOsSettings?: boolean;
  message?: string;
}

export interface DesktopTabUpdateInput {
  tabId: number;
  pinned?: boolean;
  active?: boolean;
  paused?: boolean;
  /** Adopt a live browser tab in-place into a Web App (zero reload). */
  appId?: string;
  /** Optional home URL to set when adopting a tab into a Web App. */
  homeUrl?: string;
}
export interface DesktopTabNavigateInput { tabId: number; url?: string; action?: "back" | "forward" | "reload" | "hard-reload" | "stop" }
/** Window-relative CSS px rect for a native tab view; `visible: false` hides that pane's (or every) tab view. */
export interface DesktopTabBounds {
  tabId?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /** Optional split-pane slot (`"main"` default, or `"left"` / `"right"` in Split Tabs so two native tabs stay visible side by side). */
  paneId?: string;
  /** When true in a multi-pane layout, marks this pane's tab as the host's active/focused tab. */
  active?: boolean;
}
export interface DesktopAppRouteEvent { appId: string; tabId?: number }
/** Main → shell: switch to a section (`tabId` selects a Browser tab). */
export interface DesktopOpenSectionTarget { section: PopoutSectionId | "settings-browser" | "settings-permissions"; tabId?: number }
export interface DesktopAppBadgeEvent extends WebAppBadge { appId: string }

export type DesktopBridgeStatus = {
  state: "idle" | "connecting" | "connected" | "auth_failed" | "disconnected";
  origin?: string;
  error?: string;
};

export interface DesktopShortcut {
  key: string;
  /** Physical DOM `KeyboardEvent.code` (e.g. `"KeyS"`), preserved so macOS Option+<key> custom shortcuts match cleanly. */
  code?: string;
  metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean;
  /** `"keyup"` for a released ⌘ / Ctrl forwarded from a native tab; absent = `"keydown"`. */
  kind?: "keydown" | "keyup";
  /**
   * Only on a forwarded ⌘ / Ctrl `"keyup"`: that modifier hold was used with another key (⌘C, ⌘A… that the tab keeps)
   * or a click, or the window blurred. The shell must not count it as a bare tap toward double-tap ⌘ / Ctrl.
   */
  chorded?: boolean;
}

export interface DesktopDictationHudState {
  phase: "idle" | "listening" | "transcribing" | "polishing" | "done" | "error";
  level?: number;
  durationMs?: number;
  detail?: string;
  /** Microphone switcher on the pill (connected mics, active one, temporary override). */
  mic?: DesktopDictationMicState;
}

export interface DesktopDictationMicDevice {
  deviceId: string;
  label: string;
}

export interface DesktopDictationMicState {
  /** Device currently captured (or to be captured next). */
  activeId?: string;
  activeLabel?: string;
  /** The saved setup default's device (tagged "Default" in the pill's list). */
  defaultId?: string;
  /** Using a temporary in-memory override instead of the saved setup default. */
  isTemporary?: boolean;
  /** A mid-recording switch is opening the new mic. */
  switching?: boolean;
  /** Short non-fatal note (e.g. the new mic failed to open; still on the previous one). */
  error?: string;
  devices: DesktopDictationMicDevice[];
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

export interface DesktopShortcutRegistration {
  registered: boolean;
  shortcut: string;
  error?: string;
  /** `permission_denied` (Accessibility / Input Monitoring), `unsupported_platform`, `missing_helper`, … */
  errorCode?: string;
  /** True when the hotkey registered or is empty (older builds omit it). */
  ok?: boolean;
}

export interface DesktopDictationApi {
  /** `shortcut` is an Electron accelerator or a single-modifier token like `RightOption` (macOS). */
  configureShortcut(input: { enabled: boolean; shortcut: string }): Promise<DesktopShortcutRegistration>;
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
  /** `action`: `toggle` (default), or `start` / `stop` for push-to-talk holds of a single-modifier hotkey. */
  onToggle(listener: (payload: { appName?: string; helmFocused: boolean; action?: "toggle" | "start" | "stop" }) => void): () => void;
  onCancel(listener: () => void): () => void;
  /** A mic picked in the Dictation Pill (`null` = back to the saved setup default). Older builds lack it. */
  onSelectMic?(listener: (payload: { deviceId: string | null }) => void): () => void;
  /** The pill's mic list opened: re-enumerate inputs and push a fresh `mic` state. */
  onRequestMics?(listener: () => void): () => void;
}

export interface DesktopBrowserApi {
  listTabs(): Promise<PodBrowserTab[]>;
  openTab(input: DesktopTabOpenInput): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }>;
  /** Route an HTTP(S) or `slack://` URL into a matching Web App (via `urlPatterns` / domain) or Helm's built-in Browser. */
  openUrl?(url: string, opts?: { background?: boolean }): Promise<void>;
  closeTab(tabId: number): Promise<{ tabs: PodBrowserTab[] }>;
  updateTab(input: DesktopTabUpdateInput): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }>;
  navigateTab(input: DesktopTabNavigateInput): Promise<{ tab: PodBrowserTab }>;
  setBounds(bounds: DesktopTabBounds): void;
  /** Capture a JPEG data URL freeze-frame of the visible native tab so shell overlays float over it without reflowing the page. */
  captureSnapshot?(tabId: number): Promise<string | null>;
  /** Give the on-screen tab keyboard focus (e.g. re-clicking the active Web App). No-op for hidden tabs; never re-routes. */
  focusTab?(tabId: number): void;
  /** Give the calling shell window's renderer keyboard focus (e.g. ⌘⌘ focusing the sidebar from a native tab). */
  focusShell?(): void;
  openDevTools(tabId: number): Promise<void>;
  /** Sync the user's configured Web Apps so link clicks and background preloading stay up to date. */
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
  /** Emitted after ⇧⌘C / Ctrl+Shift+C in a focused main-window tab copied its URL (the main process owns the clipboard write). */
  onUrlCopied?(listener: (event: { url: string }) => void): () => void;
  /** Emitted when the user chooses "Hide from status bar" from a menu bar icon's right-click menu. */
  onTrayDisabled?(listener: (appId: string) => void): () => void;

  /* --- basic browser controls (Find, Zoom, Audio, Tabs, Bookmarks, History, Downloads, Prefs, Extensions) --- */
  findInPage?(input: { tabId: number; text: string; forward?: boolean; findNext?: boolean; matchCase?: boolean }): Promise<void>;
  stopFindInPage?(tabId: number): Promise<void>;
  setZoom?(input: { tabId: number; action: "in" | "out" | "reset" | number }): Promise<{ zoomFactor: number }>;
  toggleMute?(tabId: number): Promise<{ muted: boolean }>;
  duplicateTab?(tabId: number): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }>;
  reopenClosedTab?(): Promise<{ tab?: PodBrowserTab; tabs: PodBrowserTab[] }>;
  closeOtherTabs?(tabId: number): Promise<{ tabs: PodBrowserTab[] }>;
  closeTabsToRight?(tabId: number): Promise<{ tabs: PodBrowserTab[] }>;
  /** Discard a single background tab's renderer & GPU memory (reloads on click). */
  sleepTab?(tabId: number): Promise<{ slept: boolean }>;
  /** Sleep all eligible background tabs immediately to reclaim RAM. */
  sleepIdleTabs?(): Promise<{ slept: number; frozen?: number }>;
  /** Auto-tidy idle regular browser tabs past the inactivity timeout (respecting min-tabs floor and pinned/audible/agent/visible protections). */
  wrangleIdleTabs?(): Promise<{ wrangled: number; tabs: PodBrowserTab[] }>;
  /** List recently closed and auto-tidied browser tabs persisted on disk. */
  listClosedTabs?(input?: { query?: string; limit?: number }): Promise<ClosedTabEntry[]>;
  /** Restore a specific closed/wrangled tab by ID and remove it from the closed-tabs list. */
  restoreClosedTab?(id: string): Promise<{ tab?: PodBrowserTab; tabs: PodBrowserTab[]; closedTabs: ClosedTabEntry[] }>;
  /** Dismiss one entry from the closed-tabs list. */
  removeClosedTab?(id: string): Promise<ClosedTabEntry[]>;
  /** Clear all closed/wrangled tab entries. */
  clearClosedTabs?(): Promise<ClosedTabEntry[]>;
  printTab?(tabId: number): Promise<void>;
  getTabMeta?(): Promise<Record<number, BrowserTabMeta>>;
  listBookmarks?(): Promise<BrowserBookmark[]>;
  toggleBookmark?(input: { url: string; title?: string; favIconUrl?: string }): Promise<{ bookmarked: boolean; bookmarks: BrowserBookmark[] }>;
  updateBookmark?(input: { id: string; title?: string; url?: string }): Promise<BrowserBookmark[]>;
  removeBookmark?(idOrUrl: string): Promise<BrowserBookmark[]>;
  listHistory?(input?: { query?: string; limit?: number }): Promise<BrowserHistoryEntry[]>;
  deleteHistory?(url: string): Promise<BrowserHistoryEntry[]>;
  clearHistory?(): Promise<BrowserHistoryEntry[]>;
  listDownloads?(): Promise<BrowserDownloadItem[]>;
  downloadAction?(input: { id?: string; action: "pause" | "resume" | "cancel" | "open" | "reveal" | "clear" }): Promise<BrowserDownloadItem[]>;
  getPrefs?(): Promise<BrowserPrefs>;
  setPrefs?(patch: Partial<BrowserPrefs>): Promise<BrowserPrefs>;
  /** Check whether Helm Desktop is currently the OS default HTTP/HTTPS browser. */
  getDefaultBrowserStatus?(): Promise<DesktopDefaultBrowserStatus>;
  /** Request the OS to set Helm Desktop as the default HTTP/HTTPS browser. */
  setAsDefaultBrowser?(): Promise<DesktopSetDefaultBrowserResult>;
  /** Open the OS System Settings / Default Apps pane for default browser selection. */
  openDefaultBrowserSettings?(): Promise<boolean>;
  listExtensions?(tabId?: number): Promise<BrowserExtensionInfo[]>;
  loadUnpackedExtension?(): Promise<{ added?: BrowserExtensionInfo; extensions: BrowserExtensionInfo[] }>;
  setExtensionEnabled?(input: { id: string; enabled: boolean }): Promise<BrowserExtensionInfo[]>;
  removeExtension?(id: string): Promise<BrowserExtensionInfo[]>;
  openExtensionPopup?(input: { id: string; tabId?: number; anchorRect: { x: number; y: number; width: number; height: number } }): Promise<void>;
  openExtensionOptions?(input: { id: string; page?: string }): Promise<void>;
  openExtensionMenu?(input: { id: string; anchorRect: { x: number; y: number; width: number; height: number } }): Promise<void>;
  onFindResult?(listener: (result: BrowserFindResult) => void): () => void;
  onTabMetaChanged?(listener: (meta: Record<number, BrowserTabMeta>) => void): () => void;
  onBookmarksChanged?(listener: (bookmarks: BrowserBookmark[]) => void): () => void;
  onDownloadsChanged?(listener: (downloads: BrowserDownloadItem[]) => void): () => void;
  onClosedTabsChanged?(listener: (closedTabs: ClosedTabEntry[]) => void): () => void;
  onPrefsChanged?(listener: (prefs: BrowserPrefs) => void): () => void;
  onExtensionsChanged?(listener: (extensions: BrowserExtensionInfo[]) => void): () => void;
  onTargetUrl?(listener: (payload: { tabId: number; url: string }) => void): () => void;
  /** Show a section (a Browser tab, Settings → Browser / Permissions, or a section docked back from a pop-out). */
  onOpenSection?(listener: (target: DesktopOpenSectionTarget) => void): () => void;

  /* --- floating chrome overlays over the native viewport (zero layout shift; see `lib/browser-overlays.ts`) --- */
  /** Show / move / update / hide a floating Omnibox / Find / status overlay `WebContentsView` above the tabs. */
  setOverlay?(input: DesktopOverlayInput): void;
  /** A user action inside an overlay (pick a suggestion, type in Find, Take over…). */
  onOverlayAction?(listener: (event: DesktopOverlayActionEvent) => void): () => void;
  /* --- Slack workspace session (for Helm's native Slack tools) --- */
  /** Read the signed-in Slack session (d cookie + xoxc workspace tokens) from open Slack tabs; null when not signed in. */
  extractSlackSession?(): Promise<DesktopSlackSession | null>;
  /** Emitted when a Slack tab's session appears or changes (new login, workspace added, token rotated). */
  onSlackSession?(listener: (session: DesktopSlackSession) => void): () => void;

  /** Emitted when a user clicks/focuses one of the visible native tabs (syncs active split-pane highlight in the shell). */
  onTabFocused?(listener: (payload: { tabId: number }) => void): () => void;
  /** Emitted when the user picks "Open Link in Split Tab" from a webpage context menu. */
  onOpenSplit?(listener: (payload: { sourceTabId: number; sourceAppId?: string; targetTabId: number }) => void): () => void;
  /** Pop up the native tab right-click menu at window coordinates. */
  showTabContextMenu?(input: { tabId: number; x: number; y: number }): void;
  /** An item chosen from the native tab right-click menu. */
  onTabContextAction?(listener: (event: { tabId: number; action: TabMenuAction }) => void): () => void;
}

/** One Slack workspace signed in inside Helm's browser. `token` is a secret (`xoxc-…`). */
export interface DesktopSlackWorkspace {
  teamId: string;
  name?: string;
  domain?: string;
  url?: string;
  token: string;
}

/** The owner's Slack web session: the `d` cookie (`xoxd-…`, secret) and every signed-in workspace. */
export interface DesktopSlackSession {
  cookieD: string;
  workspaces: DesktopSlackWorkspace[];
}

export interface DesktopPermissionsApi {
  getSnapshot(): Promise<PermissionsSnapshot>;
  requestOs(kind: OsPermissionKey): Promise<OsPermissionsSnapshot>;
  openOsSettings(kind: OsPermissionKey): Promise<boolean>;
  setSiteRule(input: { origin: string; capability: SiteCapability; decision: SitePermissionDecision }): Promise<PermissionsSnapshot>;
  resetSite(origin: string): Promise<PermissionsSnapshot>;
  clearAllSites(): Promise<PermissionsSnapshot>;
  clearActivity(): Promise<PermissionsSnapshot>;
  onChanged?(listener: (snapshot: PermissionsSnapshot) => void): () => void;
  onOsBlocked?(listener: (entry: PermissionActivityEntry) => void): () => void;
}

export interface DesktopClipSource {
  id: string;
  name: string;
  kind: "screen" | "window";
  thumbnailDataUrl: string;
  displayId?: string;
}

export interface DesktopClipSpool {
  id: string;
  title: string;
  createdAt: string;
  durationMs: number;
  width?: number;
  height?: number;
  mimeType: string;
  bytes: number;
  status: "recording" | "saved" | "uploaded" | "error";
  sourceName?: string;
  hasCamera: boolean;
  hasAudio: boolean;
  hasThumbnail: boolean;
  videoPath: string;
  /** Still to be done once the clip is saved, as the person chose. Each goes away when it is done, so a quit or crash in between loses neither. */
  autoTranscribe?: boolean;
  uploadToHub?: boolean;
  clipId?: string;
  error?: string;
}

export interface DesktopClipHudState {
  /** `starting`: devices are being opened. `saving`: nothing is recorded any more and no controls are shown. */
  phase: "idle" | "starting" | "countdown" | "recording" | "paused" | "saving";
  countdown?: number;
  durationMs?: number;
  level?: number;
}

export interface DesktopCameraBubbleInput {
  mode: "screen-cam" | "camera";
  corner: "bottom-left" | "bottom-right" | "top-left" | "top-right";
  displayId?: string;
  sourceKind?: "screen" | "window";
}

export interface DesktopCameraBubbleResult {
  ok: boolean;
  contentProtected: boolean;
  visible: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface DesktopClipSpoolStart {
  id: string; title: string; mimeType: string; sourceName?: string; hasCamera?: boolean; hasAudio?: boolean; autoTranscribe?: boolean; uploadToHub?: boolean;
}

export interface DesktopClipsApi {
  startSpool(input: DesktopClipSpoolStart): Promise<DesktopClipSpool>;
  appendChunk(input: { id: string; videoBase64?: string; audioPcmBase64?: string; durationMs?: number }): Promise<{ bytes: number }>;
  saveThumbnail(input: { id: string; pngBase64: string }): Promise<{ ok: true }>;
  finishSpool(input: { id: string; durationMs: number; width?: number; height?: number }): Promise<DesktopClipSpool>;
  markSpool(input: { id: string; status?: DesktopClipSpool["status"]; error?: string; autoTranscribe?: false; uploadToHub?: false }): Promise<DesktopClipSpool | undefined>;
  listSpools(): Promise<DesktopClipSpool[]>;
  /** To this computer's own helmd. */
  uploadSpool(id: string): Promise<{ clip: unknown }>;
  deleteSpool(id: string): Promise<boolean>;
  /** Shows a saved clip in Ardia. */
  openClip(id: string): void;
  copyLink(url: string): Promise<void>;
  updateHud(state: DesktopClipHudState): void;
  /** Show the live floating webcam bubble (excluded from screen capture) for this recording session. */
  showCameraBubble(input: DesktopCameraBubbleInput): Promise<DesktopCameraBubbleResult>;
  /** One small JPEG preview frame (from the recorder's open camera stream) for the floating bubble. */
  pushCameraBubbleFrame(frame: Uint8Array): void;
  hideCameraBubble(): void;
  onHudCommand(listener: (cmd: { action: string }) => void): () => void;
}

export type DesktopProcessKind = "main" | "gpu" | "network" | "shell" | "tab" | "extension" | "overlay" | "hud" | "renderer" | "utility";

export interface DesktopProcessMemoryEntry {
  pid: number;
  kind: DesktopProcessKind;
  /** Chromium process type (`Browser`, `GPU`, `Tab`, `Utility`, …). */
  type: string;
  /** Human-readable label (Web App name, host, shell window, overlay, extension, …). */
  label: string;
  /** Redacted hostname(s) only, safe for exported diagnostics bundles. */
  redactedLabel: string;
  /** Working set memory in MB (rounded to 1 decimal place). */
  memoryMB: number;
  /** Recent CPU usage percent, if reported. */
  cpuPercent?: number;
  /** Number of live WebContents sharing this OS process. */
  webContentsCount?: number;
}

export interface DesktopMemorySnapshot {
  capturedAt: string;
  totalMB: number;
  mainMB: number;
  gpuMB: number;
  rendererMB: number;
  processCount: number;
  rendererCount: number;
  liveTabCount: number;
  frozenTabCount?: number;
  sleepingTabCount: number;
  processes: DesktopProcessMemoryEntry[];
}

/** `helm:diagnostics:bundle`: the Electron main half of the 1-click Diagnostics bundle (already redacted). */
export interface DesktopDiagnosticsBundle {
  generatedAt: string;
  appVersion: string;
  electronVersion: string;
  chromeVersion?: string;
  platform: string;
  arch: string;
  osRelease?: string;
  osPermissions: OsPermissionsSnapshot | null;
  /** Redacted process memory breakdown at bundle capture time. */
  memory?: DesktopMemorySnapshot | null;
  /** `<userData>/logs` with the user name stripped. */
  logDir: string | null;
  /** Newest lines of `main.jsonl` (+ `.prev`), oldest first. */
  mainEntries: DiagLogEntry[];
}

export interface DesktopDiagnosticsApi {
  bundle(): Promise<DesktopDiagnosticsBundle>;
  /** Reveal `<userData>/logs` in Finder / Explorer / the file manager. */
  openLogs(): Promise<{ ok: boolean; error?: string }>;
  /** Live process & memory breakdown for Helm Desktop. */
  memory?(): Promise<DesktopMemorySnapshot>;
}

export interface DesktopCloudFolderApi {
  /** Create (if missing) and open the local synced Cloud folder in Finder / Windows Explorer / file manager. */
  open(input?: { path?: string }): Promise<{ ok: boolean; path: string; error?: string }>;
}

/** Crash & error reporting state (`electron/telemetry.ts`). */
export interface DesktopTelemetryStatus {
  /** This build has a Sentry DSN. */
  configured: boolean;
  /** The user's preference (default on). */
  enabled: boolean;
  /** `configured && enabled`. */
  active: boolean;
  environment: "development" | "production";
  release: string;
}

export interface DesktopTelemetryApi {
  get(): Promise<DesktopTelemetryStatus>;
  set(enabled: boolean): Promise<DesktopTelemetryStatus>;
}

/** A hotkey another Helm feature already owns (collision check). */
export interface DesktopReservedShortcut { label: string; shortcut: string }

export interface DesktopPointAskConfigureInput {
  enabled: boolean;
  /** Electron accelerator; empty = no global hotkey. */
  shortcut: string;
  /** Dictate & Paste hotkey: Point & Ask refuses to share it. */
  reserved?: DesktopReservedShortcut[];
  agents?: PointAgentOption[];
  /** Pre-selected agent in the composer. */
  agentRoleId?: string;
  /** Show the composer's mic button (Dictation is set up). */
  dictationAvailable?: boolean;
  theme?: "dark" | "light";
}

export interface DesktopPointAskRegistration {
  ok: boolean;
  registered: boolean;
  shortcut: string;
  error?: string;
  /** `conflict` (another Helm hotkey), `taken` (another app), `unsupported` (bare modifier), … */
  errorCode?: string;
}

/** Main → shell: one question from the floating composer / mini-chat. */
export interface DesktopPointAskSubmit {
  sessionId: string;
  text: string;
  target?: PointTarget;
  /** `bytes`: the PNG itself, on a session's first question, so it can be stored on the pod. */
  screenshot?: Omit<PointScreenshot, "thumbDataUrl"> & { bytes?: Uint8Array<ArrayBuffer> };
  agentRoleId?: string;
  /** Follow-ups reuse the session's thread. */
  threadId?: string;
}

export interface DesktopPointAskApi {
  configure(input: DesktopPointAskConfigureInput): Promise<DesktopPointAskRegistration>;
  /** Open the floating composer on the display under the cursor and attach what is on screen. */
  start(): Promise<{ ok: boolean; error?: string }>;
  /** Push the live mini-chat state (or dictated text) to the open popover. */
  update(input: { sessionId: string; chat?: PointChatSnapshot; insertText?: string }): void;
  onSubmit(listener: (payload: DesktopPointAskSubmit) => void): () => void;
  onOpenThread(listener: (payload: { threadId: string }) => void): () => void;
  onDictate(listener: (payload: { sessionId: string }) => void): () => void;
  onClosed(listener: (payload: { sessionId: string }) => void): () => void;
}

/** What Helm's pages in Ardia learn about it from the app. */
export interface DesktopArdiaStatus {
  /** Ardia is on this computer. */
  installed: boolean;
  /** Helm's plugin is switched on in Ardia and talking to Helm. */
  connected: boolean;
}

export interface DesktopArdiaApi {
  /** A call from a Helm page in Ardia that only the hidden page can answer. */
  onCall(listener: (call: { id: string; method: string; params: unknown }) => void): () => void;
  answer(input: { id: string; ok: boolean; result?: unknown; error?: string }): void;
}

export interface HelmDesktopBridge {
  platform: string;
  window: {
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isFullScreen?(): Promise<boolean>;
    onFullScreenChange?(listener: (fullScreen: boolean) => void): () => void;
  };
  /** A newer Helm this app can install by itself, for the menu bar item. */
  setUpdate?(update: AppUpdate | undefined): void;
  /** How many chats have something new; shown on the menu bar item. */
  setAppBadge?(count: number): void;
  /** Validate (and optionally open in the system browser) an http(s) URL without credentials. */
  externalUrl(url: string, open: boolean): Promise<void>;
  /** Pop up an OS menu; resolves to the picked item's id, or `null` when dismissed. */
  showMenu?(input: DesktopMenuInput): Promise<string | null>;
  pods: { read(): Promise<unknown>; write(configJson: string): Promise<void> };
  localPod: { status(): Promise<DesktopLocalPodStatus>; ensure(): Promise<DesktopLocalPodStatus>; stop(): Promise<DesktopLocalPodStatus>; forceRestart(): Promise<DesktopLocalPodStatus> };
  /** Link the bundled `helm` CLI into `/usr/local/bin` and `~/.local/bin`. */
  cli?: { status(): Promise<DesktopCliInstallStatus>; install(): Promise<DesktopCliInstallStatus> };
  updates: {
    clientInfo(): Promise<DesktopClientInfo>;
    apply(input: DesktopApplyUpdateInput): Promise<void>;
    onProgress(listener: (progress: DesktopUpdateProgress) => void): () => void;
  };
  browser: DesktopBrowserApi;
  /** System-wide voice-to-text dictation (global hotkey, floating HUD, crash-safe audio spool, OS paste). */
  dictation?: DesktopDictationApi;
  /** OS & per-site browser permissions manager (with live OS-vs-Site diagnostic log). */
  permissions?: DesktopPermissionsApi;
  /** Crash-safe local-first screen & camera Clip recorder (Loom alternative). */
  clips?: DesktopClipsApi;
  /** Local rotating diagnostic logs + redacted Diagnostics bundle. */
  diagnostics?: DesktopDiagnosticsApi;
  /** Open the locally synced `~/Helm/Cloud` folder in Finder / Windows Explorer / file manager. */
  cloudFolder?: DesktopCloudFolderApi;
  /** Crash & error reporting opt-in / opt-out. */
  telemetry?: DesktopTelemetryApi;
  /** Helm inside the Ardia browser. */
  ardia?: DesktopArdiaApi;
  /** A line for the person, as a system notification: the hidden page has nowhere else to say it. */
  notice?(text: string): void;
  /** Point & Ask: point at anything on screen and ask an agent about it. */
  pointAsk?: DesktopPointAskApi;
  /** Helm shortcuts (⌘P, ⌘J, ⌘1…) pressed while a native tab had keyboard focus. */
  onShortcut(listener: (shortcut: DesktopShortcut) => void): () => void;
  /** Register user-configured in-app navigation accelerators so focused native browser tabs & overlays forward them to the shell. */
  setNavShortcuts?(accelerators: readonly string[]): void;
  /** Back / Forward routing between the app stack and tab page history (see `lib/nav-history.ts`). */
  navHistory?: DesktopNavHistoryApi;
  /** Pop-out windows for Web Apps and Helm sections (see `lib/popout.ts`). Older builds lack it. */
  popout?: DesktopPopoutApi;
  /** `helm://chat/...` deep links opened from the OS (macOS `open-url`, Linux / Windows argv). */
  deepLinks?: DesktopDeepLinkApi;
}

export interface DesktopPopoutApi {
  /** Pop a target out into its own window (or bring its existing window to the front). */
  open(key: PopoutKey): Promise<{ poppedOut: PopoutKey[] }>;
  /** Close a target's pop-out window and show it in the main window again. */
  dock(key: PopoutKey): Promise<{ poppedOut: PopoutKey[] }>;
  list(): Promise<PopoutKey[]>;
  /** Every shell window hears about every pop-out opening or closing. */
  onChanged(listener: (keys: PopoutKey[]) => void): () => void;
}

export interface DesktopDeepLinkApi {
  /** Call once subscribed: returns links that arrived before the shell was ready (cold start). */
  take(): Promise<string[]>;
  onLink(listener: (payload: { url: string }) => void): () => void;
}

/** Main → shell: step the app stack (never a tab's page history; main steps those itself). */
export interface DesktopNavHistoryCommand {
  direction: NavDirection;
}

export interface DesktopNavHistoryApi {
  /**
   * A mouse Back / Forward button or BrowserBack / BrowserForward key on the shell (contextual scope). Goes through
   * the main process, which drops the window's matching `app-command` twin, then steps the page on screen's own
   * history (no-op at its end) or, with no page on screen, sends `onCommand` back for the app stack.
   */
  input(direction: NavDirection, source: NavCommandSource): void;
  /** Main → shell: step the app stack (⌘[ / ⌘] in a page, or a contextual input with no page on screen). */
  onCommand(listener: (command: DesktopNavHistoryCommand) => void): () => void;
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

/** `mac` (traffic lights), `desktop` (custom window controls), or `web`. */
export function desktopPlatform(): "mac" | "desktop" | "web" {
  const bridge = getDesktopBridge();
  if (!bridge) return "web";
  return bridge.platform === "darwin" ? "mac" : "desktop";
}

export interface AppUpdate { version: string; installing: boolean }

/** The parts the hidden page has (`electron/preload.ts`). The others belonged to the window Helm had before Ardia. */
export type HiddenPageBridge = Pick<HelmDesktopBridge, "platform" | "pods" | "updates" | "dictation" | "clips" | "telemetry" | "ardia" | "pointAsk" | "notice" | "setAppBadge" | "setUpdate">
  & { permissions: Pick<DesktopPermissionsApi, "getSnapshot" | "requestOs" | "openOsSettings"> };
