/**
 * Persistent OS + Per-Origin Site Permissions Manager for Helm Desktop.
 *
 * Fixes three real-world Electron permission failure modes (including Slack Huddles):
 *  1. Persists Allow / Block decisions per origin & capability in `<userData>/permissions.json`
 *     and answers BOTH `setPermissionCheckHandler` (synchronous `navigator.permissions.query`)
 *     AND `setPermissionRequestHandler` from the same store. "Ask" never reads as "denied" to pages,
 *     so Huddles / Meet proceed to `getUserMedia()` and reach Helm's Allow/Block prompt.
 *  2. Checks macOS OS-level permissions (`systemPreferences.getMediaAccessStatus` / `askForMediaAccess`)
 *     BEFORE prompting for site permission so OS denials never trigger an infinite in-app dialog loop.
 *  3. Coalesces concurrent permission requests per `(origin, capabilities)` and applies a cooldown
 *     on "Not now" dismissals so multi-stream calls (audio + video + enumerateDevices) never stack prompts.
 *  4. Keeps a diagnostic ring buffer of recent permission decisions showing BOTH OS status and Site rule.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BrowserWindow,
  Notification,
  desktopCapturer,
  dialog,
  shell,
  systemPreferences,
  type DisplayMediaRequestHandlerHandlerRequest,
  type Session,
  type Streams,
  type WebContents,
} from "electron";
import {
  CAPABILITY_LABELS,
  hostLabelOfOrigin,
  mapElectronPermission,
  normalizePermissionOrigin,
  osGateForCapability,
  type OsPermissionKey,
  type OsPermissionStatus,
  type OsPermissionsSnapshot,
  type PermissionActivityEntry,
  type PermissionOutcome,
  type PermissionsSnapshot,
  type SiteCapability,
  type SitePermissionDecision,
} from "../src/lib/permissions";
import { diag, hostSummary } from "./diagnostics";
import { PermissionsStore } from "./permissions-store";

export { PermissionsStore };

/**
 * After "Not now", silently deny repeat requests for this long. Short enough that a deliberate fresh click
 * (e.g. re-pressing Huddle) prompts again, long enough to swallow an app's immediate automatic retry burst.
 */
const DISMISS_COOLDOWN_MS = 2_500;

/**
 * Capabilities whose actual grant always flows through `setPermissionRequestHandler` /
 * `setDisplayMediaRequestHandler`, so the synchronous check handler may report them as available
 * while the site rule is still "ask" (see `handlePermissionCheck`).
 */
const REQUEST_GATED_CAPABILITIES: ReadonlySet<SiteCapability> = new Set(["microphone", "camera", "screen", "location"]);

export function isRequestGatedCapability(capability: SiteCapability): boolean {
  return REQUEST_GATED_CAPABILITIES.has(capability);
}

const MAC_PRIVACY_URLS: Record<OsPermissionKey, string> = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  camera: "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  notifications: "x-apple.systempreferences:com.apple.preference.notifications",
};

const WIN_PRIVACY_URLS: Record<OsPermissionKey, string> = {
  microphone: "ms-settings:privacy-microphone",
  camera: "ms-settings:privacy-webcam",
  screen: "ms-settings:privacy-broadfilesystemaccess",
  accessibility: "ms-settings:easeofaccess",
  notifications: "ms-settings:notifications",
};

export interface PermissionsManagerHooks {
  onChanged?: (snapshot: PermissionsSnapshot) => void;
  onOsBlocked?: (entry: PermissionActivityEntry) => void;
  onSendTestNotification?: () => void;
  /** Resolve the window hosting a tab's `WebContentsView` (pop-out or main) so permission sheets attach there. */
  resolveWindowForContents?: (contents: WebContents) => BrowserWindow | undefined;
}

const HELM_MAC_BUNDLE_ID = "dev.helm.desktop";

/**
 * Inspect macOS Notification Center preferences (`~/Library/Preferences/com.apple.ncprefs.plist`)
 * so Helm reports the real registration / authorization state instead of blindly assuming
 * `Notification.isSupported() === true` means macOS granted permission.
 */
export function parseMacNotificationCenterStatus(ncprefsJson: string, bundleId = HELM_MAC_BUNDLE_ID): OsPermissionStatus {
  try {
    const parsed = JSON.parse(ncprefsJson) as { apps?: Array<Record<string, unknown>> };
    const apps = Array.isArray(parsed?.apps) ? parsed.apps : [];
    const target = bundleId.toLowerCase();
    const entry = apps.find((item) => typeof item?.["bundle-id"] === "string" && item["bundle-id"].toLowerCase() === target);
    if (!entry) return "not-determined";
    if (entry.auth === 1) return "denied";
    const flags = typeof entry.flags === "number" ? entry.flags : undefined;
    // Bit 12 (0x1000) is set when the user explicitly toggles notifications Off for an app in System Settings.
    if (flags !== undefined && (flags === 0 || ((flags & 0x1000) !== 0 && (flags & (1 << 25)) === 0))) {
      return "denied";
    }
    return "granted";
  } catch {
    return "unknown";
  }
}

const MAC_NOTIF_CACHE_TTL_MS = 5_000;
let macNotifCache: { status: OsPermissionStatus; checkedAt: number } | undefined;

function readMacNotificationStatus(forceRefresh = false): OsPermissionStatus {
  if (!Notification.isSupported()) return "unsupported";
  const now = Date.now();
  if (!forceRefresh && macNotifCache && now - macNotifCache.checkedAt < MAC_NOTIF_CACHE_TTL_MS) {
    return macNotifCache.status;
  }
  try {
    const plistPath = join(homedir(), "Library", "Preferences", "com.apple.ncprefs.plist");
    const json = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const status = parseMacNotificationCenterStatus(json);
    macNotifCache = { status, checkedAt: now };
    return status;
  } catch {
    macNotifCache = { status: "not-determined", checkedAt: now };
    return "not-determined";
  }
}

export class PermissionsManager {
  readonly store: PermissionsStore;
  private readonly inflightPrompts = new Map<string, Promise<boolean>>();
  private readonly inflightOsAsks = new Map<string, Promise<boolean>>();
  private readonly dismissCooldown = new Map<string, number>();
  private readonly lastOsToast = new Map<string, number>();
  private nativeNotificationFailed = false;
  private nativeNotificationError?: string;

  constructor(
    userDataDir: string,
    private readonly getMainWindow: () => BrowserWindow | undefined,
    private readonly hooks: PermissionsManagerHooks = {},
  ) {
    this.store = new PermissionsStore(userDataDir);
  }

  /* ------------------------------- OS layer ------------------------------- */

  reportNativeNotificationResult(ok: boolean, error?: string): void {
    macNotifCache = undefined;
    const changed = this.nativeNotificationFailed !== !ok || this.nativeNotificationError !== error;
    this.nativeNotificationFailed = !ok;
    this.nativeNotificationError = ok ? undefined : error;
    if (!ok && changed) {
      this.record(
        "https://helm.local",
        "notifications",
        "notifications",
        "denied",
        "allow",
        "blocked_by_os",
        `macOS Notification Center rejected native notification (${error || "unsigned app"}) — using Helm desktop banners instead`,
      );
    } else if (changed) {
      this.hooks.onChanged?.(this.snapshot());
    }
  }

  getOsPermissions(): OsPermissionsSnapshot {
    const checkedAt = new Date().toISOString();
    const platform = process.platform;
    if (platform === "darwin") {
      const readMedia = (kind: "microphone" | "camera" | "screen"): OsPermissionStatus => {
        try {
          return systemPreferences.getMediaAccessStatus(kind) as OsPermissionStatus;
        } catch {
          return "unknown";
        }
      };
      let accessibility: boolean | "unsupported" = false;
      try {
        accessibility = systemPreferences.isTrustedAccessibilityClient(false);
      } catch {
        accessibility = "unsupported";
      }
      const notifications: OsPermissionStatus = this.nativeNotificationFailed
        ? "denied"
        : readMacNotificationStatus();
      return {
        platform,
        microphone: readMedia("microphone"),
        camera: readMedia("camera"),
        screen: readMedia("screen"),
        accessibility,
        notifications,
        checkedAt,
      };
    }
    const notifications = Notification.isSupported() ? "granted" : "unsupported";
    return {
      platform,
      microphone: "granted",
      camera: "granted",
      screen: "granted",
      accessibility: "unsupported",
      notifications,
      checkedAt,
    };
  }

  async requestOsPermission(kind: OsPermissionKey): Promise<OsPermissionsSnapshot> {
    if (process.platform === "darwin") {
      if (kind === "microphone" || kind === "camera") {
        const current = this.getOsPermissions()[kind];
        if (current === "not-determined") {
          await this.coalescedOsMediaAsk(kind);
        } else if (current !== "granted") {
          await this.openOsPermissionSettings(kind);
        }
      } else if (kind === "screen") {
        // Triggering a 1x1 capture probe registers Helm in macOS Screen Recording list on first run.
        try {
          await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } });
        } catch {
          /* expected if denied */
        }
        if (this.getOsPermissions().screen !== "granted") {
          await this.openOsPermissionSettings("screen");
        }
      } else if (kind === "accessibility") {
        try {
          systemPreferences.isTrustedAccessibilityClient(true);
        } catch {
          /* ignore */
        }
        await this.openOsPermissionSettings("accessibility");
      } else if (kind === "notifications") {
        // Trigger a real test notification (which registers with macOS if signed, or falls back to Helm's floating banner).
        if (this.hooks.onSendTestNotification) {
          this.hooks.onSendTestNotification();
        } else {
          await this.openOsPermissionSettings("notifications");
        }
      }
    } else if (kind === "notifications" && this.hooks.onSendTestNotification) {
      this.hooks.onSendTestNotification();
    } else {
      await this.openOsPermissionSettings(kind);
    }
    const snap = this.snapshot();
    diag.info("permissions", "OS permission requested", { kind, status: snap.os[kind] });
    this.hooks.onChanged?.(snap);
    return snap.os;
  }

  async openOsPermissionSettings(kind: OsPermissionKey): Promise<boolean> {
    const url = process.platform === "darwin"
      ? MAC_PRIVACY_URLS[kind]
      : process.platform === "win32"
        ? WIN_PRIVACY_URLS[kind]
        : undefined;
    if (!url) return false;
    try {
      await shell.openExternal(url);
      diag.info("permissions", "opened OS privacy settings", { kind });
      return true;
    } catch (error) {
      diag.warn("permissions", "could not open OS privacy settings", { kind, error });
      return false;
    }
  }

  private coalescedOsMediaAsk(kind: "microphone" | "camera"): Promise<boolean> {
    const existing = this.inflightOsAsks.get(kind);
    if (existing) return existing;
    const p = systemPreferences.askForMediaAccess(kind).catch(() => false).finally(() => {
      this.inflightOsAsks.delete(kind);
    });
    this.inflightOsAsks.set(kind, p);
    return p;
  }

  private async ensureOsAccess(capability: SiteCapability): Promise<{ ok: boolean; status: OsPermissionStatus }> {
    const gate = osGateForCapability(capability);
    if (!gate) return { ok: true, status: "granted" };
    if (process.platform !== "darwin") return { ok: true, status: "granted" };

    let status = this.getOsPermissions()[gate];
    if (status === "granted") return { ok: true, status };
    if ((gate === "microphone" || gate === "camera") && status === "not-determined") {
      const granted = await this.coalescedOsMediaAsk(gate);
      status = granted ? "granted" : this.getOsPermissions()[gate];
      return { ok: status === "granted", status };
    }
    return { ok: false, status };
  }

  /* ------------------------------ snapshot -------------------------------- */

  snapshot(): PermissionsSnapshot {
    return {
      os: this.getOsPermissions(),
      sites: this.store.listSites(),
      activity: this.store.listActivity(),
    };
  }

  setSiteRule(origin: string, capability: SiteCapability, decision: SitePermissionDecision): PermissionsSnapshot {
    this.store.setRule(origin, capability, decision);
    const snap = this.snapshot();
    this.hooks.onChanged?.(snap);
    return snap;
  }

  resetSite(origin: string): PermissionsSnapshot {
    this.store.resetSite(origin);
    const snap = this.snapshot();
    this.hooks.onChanged?.(snap);
    return snap;
  }

  clearAllSites(): PermissionsSnapshot {
    this.store.clearAllSites();
    const snap = this.snapshot();
    this.hooks.onChanged?.(snap);
    return snap;
  }

  clearActivity(): PermissionsSnapshot {
    this.store.clearActivity();
    const snap = this.snapshot();
    this.hooks.onChanged?.(snap);
    return snap;
  }

  /* --------------------------- session wiring ----------------------------- */

  attachToSession(ses: Session): void {
    ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
      return this.handlePermissionCheck(contents, permission, requestingOrigin, details);
    });

    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      void this.handlePermissionRequest(contents, permission, details)
        .then((allowed) => callback(allowed))
        .catch(() => callback(false));
    });

    ses.setDisplayMediaRequestHandler((request, callback) => {
      void this.handleDisplayMediaRequest(request, callback);
    });
  }

  /**
   * Synchronous `setPermissionCheckHandler` answer (drives `navigator.permissions.query`,
   * `enumerateDevices` labels, and Chromium's pre-flight status checks).
   *
   * Electron's check handler is boolean-only — there is no "prompt" state — so `false` surfaces to the
   * page as `"denied"`. Apps like Slack Huddles / Google Meet read that and bail out with "enable your
   * microphone in the address bar" WITHOUT ever calling `getUserMedia()`, so Helm's Allow/Block prompt
   * and OS-blocked banner never got a chance to run.
   *
   * Request-gated capabilities (mic, camera, screen, location) therefore report `true` unless the site is
   * explicitly blocked: the real grant still always goes through `handlePermissionRequest` /
   * `handleDisplayMediaRequest`, which enforce the OS gate (`ensureOsAccess`), the saved rule, and the
   * interactive prompt before any stream is handed out. OS denial is deliberately NOT short-circuited here
   * so the request path can record `blocked_by_os` and show the "open System Settings" banner.
   *
   * Notifications and clipboard are answered strictly (`allow` only): parts of their Chromium paths
   * consult this check handler alone, with no request-handler round-trip.
   */
  handlePermissionCheck(
    contents: WebContents | null,
    permission: string,
    requestingOrigin: string,
    details?: { mediaType?: string },
  ): boolean {
    const mapped = mapElectronPermission(
      permission,
      details?.mediaType ? { mediaTypes: [details.mediaType] } : undefined,
    );
    if (mapped === "auto-allow") return true;
    if (mapped === "deny") return false;

    const origin = normalizePermissionOrigin(requestingOrigin || contents?.getURL() || "");
    if (!origin) return false;

    for (const cap of mapped) {
      const rule = this.store.getRule(origin, cap);
      if (rule === "block") return false;
      if (rule !== "allow" && !isRequestGatedCapability(cap)) return false;
    }
    return true;
  }

  async handlePermissionRequest(
    contents: WebContents,
    permission: string,
    details?: { requestingUrl?: string; mediaTypes?: string[] },
  ): Promise<boolean> {
    const mapped = mapElectronPermission(permission, details);
    if (mapped === "auto-allow") return true;
    if (mapped === "deny") return false;

    const rawUrl = details?.requestingUrl || contents.getURL();
    const origin = normalizePermissionOrigin(rawUrl);
    if (!origin) return false;

    // 1. Verify OS-level permission FIRST so macOS denials never trigger a looping in-app prompt.
    for (const cap of mapped) {
      const osCheck = await this.ensureOsAccess(cap);
      if (!osCheck.ok) {
        const label = CAPABILITY_LABELS[cap];
        const entry = this.record(
          origin,
          cap,
          permission,
          osCheck.status,
          this.store.getRule(origin, cap),
          "blocked_by_os",
          `${process.platform === "darwin" ? "macOS" : "OS"} ${osCheck.status} ${label} access — enable Helm in Settings → Permissions`,
        );
        this.notifyOsBlocked(entry);
        return false;
      }
    }

    // 2. Check persisted per-origin site rules.
    const rules = mapped.map((cap) => ({ cap, rule: this.store.getRule(origin, cap) }));
    const blocked = rules.find((item) => item.rule === "block");
    if (blocked) {
      this.record(origin, blocked.cap, permission, "granted", "block", "blocked_by_site", `Blocked by site rule for ${hostLabelOfOrigin(origin)}`);
      return false;
    }

    const needsAsk = rules.filter((item) => item.rule === "ask");
    if (needsAsk.length === 0) {
      for (const { cap } of rules) {
        this.record(origin, cap, permission, "granted", "allow", "allowed", `Allowed by saved rule for ${hostLabelOfOrigin(origin)}`);
      }
      return true;
    }

    // 3. Coalesce concurrent prompts for the same (origin, capabilities) and honor short cooldown after "Not now".
    const promptKey = `${origin}|${needsAsk.map((i) => i.cap).sort().join(",")}`;
    const cooldownUntil = this.dismissCooldown.get(promptKey);
    if (cooldownUntil && Date.now() < cooldownUntil) {
      return false;
    }
    const inflight = this.inflightPrompts.get(promptKey);
    if (inflight) return inflight;

    const promptPromise = this.promptUserForSite(contents, origin, needsAsk.map((i) => i.cap), permission)
      .finally(() => {
        this.inflightPrompts.delete(promptKey);
      });
    this.inflightPrompts.set(promptKey, promptPromise);
    return promptPromise;
  }

  private async promptUserForSite(
    contents: WebContents,
    origin: string,
    capabilities: SiteCapability[],
    rawPermission: string,
  ): Promise<boolean> {
    let owner: BrowserWindow | null | undefined;
    try {
      // `WebContentsView` contents (Web App tabs) may not resolve via `fromWebContents` — ask the browser manager first.
      owner = contents && typeof contents.isDestroyed === "function" && !contents.isDestroyed()
        ? (this.hooks.resolveWindowForContents?.(contents) ?? BrowserWindow.fromWebContents(contents))
        : null;
    } catch {
      owner = null;
    }
    owner ??= this.getMainWindow();
    if (owner && !owner.isDestroyed()) {
      // A sheet attached to a hidden/minimized window would be invisible and hang the request forever.
      try {
        if (owner.isMinimized()) owner.restore();
        if (!owner.isVisible()) owner.show();
      } catch {
        /* ignore */
      }
    }
    const host = hostLabelOfOrigin(origin);
    const labelList = capabilities.map((c) => CAPABILITY_LABELS[c]).join(" & ");

    const opts: Electron.MessageBoxOptions = {
      type: "question",
      buttons: [`Allow for ${host}`, "Block", "Not now"],
      defaultId: 0,
      cancelId: 2,
      title: "Site Permission",
      message: `${host} wants to use your ${labelList}`,
      detail: "Your choice is saved for this site and can be changed anytime in Settings → Permissions.",
    };

    let response = 2;
    try {
      const result = owner && !owner.isDestroyed()
        ? await dialog.showMessageBox(owner, opts)
        : await dialog.showMessageBox(opts);
      response = result.response;
    } catch {
      response = 2;
    }

    const promptKey = `${origin}|${[...capabilities].sort().join(",")}`;
    if (response === 0) {
      for (const cap of capabilities) {
        this.store.setRule(origin, cap, "allow");
        this.record(origin, cap, rawPermission, "granted", "allow", "prompted_allow", `Allowed and saved for ${host}`);
      }
      return true;
    }
    if (response === 1) {
      for (const cap of capabilities) {
        this.store.setRule(origin, cap, "block");
        this.record(origin, cap, rawPermission, "granted", "block", "prompted_block", `Blocked and saved for ${host}`);
      }
      return false;
    }

    // "Not now" — deny without saving; a brief cooldown swallows automatic retry bursts so dialogs never stack.
    this.dismissCooldown.set(promptKey, Date.now() + DISMISS_COOLDOWN_MS);
    for (const cap of capabilities) {
      this.record(origin, cap, rawPermission, "granted", "ask", "prompted_dismiss", `Dismissed for ${host} (not saved)`);
    }
    return false;
  }

  private async handleDisplayMediaRequest(
    request: DisplayMediaRequestHandlerHandlerRequest,
    callback: (streams: Streams) => void,
  ): Promise<void> {
    const origin = normalizePermissionOrigin(request.securityOrigin || request.frame?.url || "");
    if (!origin) {
      callback({});
      return;
    }
    // Check OS Screen Recording permission first.
    const osCheck = await this.ensureOsAccess("screen");
    if (!osCheck.ok) {
      const entry = this.record(
        origin,
        "screen",
        "display-capture",
        osCheck.status,
        this.store.getRule(origin, "screen"),
        "blocked_by_os",
        `${process.platform === "darwin" ? "macOS" : "OS"} ${osCheck.status} Screen Recording — enable Helm in Settings → Permissions`,
      );
      this.notifyOsBlocked(entry);
      callback({});
      return;
    }

    // Check site Screen Share rule.
    const rule = this.store.getRule(origin, "screen");
    if (rule === "block") {
      this.record(origin, "screen", "display-capture", "granted", "block", "blocked_by_site", `Screen Share blocked for ${hostLabelOfOrigin(origin)}`);
      callback({});
      return;
    }
    if (rule === "ask") {
      const win = this.getMainWindow();
      const allowed = await this.promptUserForSite(win?.webContents ?? ({} as WebContents), origin, ["screen"], "display-capture");
      if (!allowed) {
        callback({});
        return;
      }
    } else {
      this.record(origin, "screen", "display-capture", "granted", "allow", "allowed", `Screen Share allowed for ${hostLabelOfOrigin(origin)}`);
    }

    try {
      const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 1, height: 1 } });
      const chosen = sources.find((s) => s.id.startsWith("screen:")) ?? sources[0];
      if (!chosen) {
        callback({});
        return;
      }
      callback({
        video: chosen,
        ...(request.audioRequested && process.platform === "win32" ? { audio: "loopback" } : {}),
      });
    } catch {
      callback({});
    }
  }

  private record(
    origin: string,
    capability: SiteCapability,
    rawPermission: string,
    osStatus: OsPermissionStatus,
    siteRule: SitePermissionDecision,
    outcome: PermissionOutcome,
    reason: string,
  ): PermissionActivityEntry {
    const entry = this.store.recordActivity({ origin, capability, rawPermission, osStatus, siteRule, outcome, reason });
    diag[outcome === "allowed" || outcome === "prompted_allow" ? "info" : "warn"]("permissions", "web permission decision", {
      host: hostSummary(origin), capability, permission: rawPermission, osStatus, siteRule, outcome,
    });
    this.hooks.onChanged?.(this.snapshot());
    return entry;
  }

  private notifyOsBlocked(entry: PermissionActivityEntry): void {
    const key = `${entry.origin}|${entry.capability}`;
    const last = this.lastOsToast.get(key) ?? 0;
    if (Date.now() - last < 8_000) return;
    this.lastOsToast.set(key, Date.now());
    this.hooks.onOsBlocked?.(entry);
  }
}
