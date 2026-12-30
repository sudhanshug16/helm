import type { DiagLogEntry } from "@helm/protocol";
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

export interface DesktopClientInfo { version: string; os: string; arch: string; canSelfUpdate: boolean }

export interface DesktopUpdateProgress {
  phase: "downloading" | "verifying" | "installing" | "restarting";
  progressPercent?: number;
  detail?: string;
}

export interface DesktopApplyUpdateInput { version: string; assetUrl: string; sha256SumsUrl: string; assetName: string }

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

export type DesktopProcessKind = "main" | "gpu" | "network" | "shell" | "hud" | "renderer" | "utility";

export interface DesktopProcessMemoryEntry {
  pid: number;
  kind: DesktopProcessKind;
  /** Chromium process type (`Browser`, `GPU`, `Tab`, `Utility`, …). */
  type: string;
  /** Human-readable label ("Helm in the background", "Setup window", …). */
  label: string;
  /** Safe for exported diagnostics bundles. */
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
  /** A newer Helm this app can install by itself, for the menu bar item. */
  setUpdate(update: AppUpdate | undefined): void;
  /** How many chats have something new; shown on the menu bar item. */
  setAppBadge(count: number): void;
  pods: { read(): Promise<unknown>; write(configJson: string): Promise<void> };
  localPod: { status(): Promise<DesktopLocalPodStatus>; ensure(): Promise<DesktopLocalPodStatus>; stop(): Promise<DesktopLocalPodStatus>; forceRestart(): Promise<DesktopLocalPodStatus> };
  /** Link the bundled `helm` CLI into `/usr/local/bin` and `~/.local/bin`. */
  cli?: { status(): Promise<DesktopCliInstallStatus>; install(): Promise<DesktopCliInstallStatus> };
  updates: {
    clientInfo(): Promise<DesktopClientInfo>;
    apply(input: DesktopApplyUpdateInput): Promise<void>;
    onProgress(listener: (progress: DesktopUpdateProgress) => void): () => void;
  };
  /** System-wide voice-to-text dictation (global hotkey, floating HUD, crash-safe audio spool, OS paste). */
  dictation?: DesktopDictationApi;
  /** OS & per-site browser permissions manager (with live OS-vs-Site diagnostic log). */
  permissions?: DesktopPermissionsApi;
  /** Crash-safe local-first screen & camera Clip recorder (Loom alternative). */
  clips?: DesktopClipsApi;
  /** Crash & error reporting opt-in / opt-out. */
  telemetry?: DesktopTelemetryApi;
  /** Helm inside the Ardia browser. */
  ardia?: DesktopArdiaApi;
  /** A line for the person, as a system notification: the hidden page has nowhere else to say it. */
  notice?(text: string): void;
  /** Point & Ask: point at anything on screen and ask an agent about it. */
  pointAsk?: DesktopPointAskApi;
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

export interface AppUpdate { version: string; installing: boolean }

/** What `electron/preload.ts` gives the hidden page: no part of `localPod` and `cli`, nor the site rules of `permissions`. */
export type HiddenPageBridge = Omit<HelmDesktopBridge, "localPod" | "cli" | "permissions">
  & { permissions: Pick<DesktopPermissionsApi, "getSnapshot" | "requestOs" | "openOsSettings"> };
