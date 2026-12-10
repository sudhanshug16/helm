/**
 * Persistent OS + Per-Origin Site Permissions Manager for Helm Desktop.
 *
 * Fixes three real-world Electron permission failure modes (including Slack Huddles):
 *  1. Persists Allow / Block decisions per origin & capability in `<userData>/permissions.json`
 *     and answers BOTH `setPermissionCheckHandler` (synchronous `navigator.permissions.query`)
 *     AND `setPermissionRequestHandler` from the same store.
 *  2. Checks macOS OS-level permissions (`systemPreferences.getMediaAccessStatus` / `askForMediaAccess`)
 *     BEFORE prompting for site permission so OS denials never trigger an infinite in-app dialog loop.
 *  3. Coalesces concurrent permission requests per `(origin, capabilities)` and applies a cooldown
 *     on "Not now" dismissals so multi-stream calls (audio + video + enumerateDevices) never stack prompts.
 *  4. Keeps a diagnostic ring buffer of recent permission decisions showing BOTH OS status and Site rule.
 */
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
import { PermissionsStore } from "./permissions-store";

export { PermissionsStore };

const DISMISS_COOLDOWN_MS = 10_000;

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
}

export class PermissionsManager {
  readonly store: PermissionsStore;
  private readonly inflightPrompts = new Map<string, Promise<boolean>>();
  private readonly inflightOsAsks = new Map<string, Promise<boolean>>();
  private readonly dismissCooldown = new Map<string, number>();
  private readonly lastOsToast = new Map<string, number>();

  constructor(
    userDataDir: string,
    private readonly getMainWindow: () => BrowserWindow | undefined,
    private readonly hooks: PermissionsManagerHooks = {},
  ) {
    this.store = new PermissionsStore(userDataDir);
  }

  /* ------------------------------- OS layer ------------------------------- */

  getOsPermissions(): OsPermissionsSnapshot {
    const checkedAt = new Date().toISOString();
    const platform = process.platform;
    const notifications = Notification.isSupported() ? "granted" : "unsupported";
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
        await this.openOsPermissionSettings("notifications");
      }
    } else {
      await this.openOsPermissionSettings(kind);
    }
    const snap = this.snapshot();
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
      return true;
    } catch {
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

    const os = this.getOsPermissions();
    for (const cap of mapped) {
      const gate = osGateForCapability(cap);
      if (gate && (os[gate] === "denied" || os[gate] === "restricted")) {
        return false;
      }
      if (this.store.getRule(origin, cap) !== "allow") {
        return false;
      }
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
    const owner = (contents && typeof contents.isDestroyed === "function" && !contents.isDestroyed()
      ? BrowserWindow.fromWebContents(contents)
      : null) ?? this.getMainWindow();
    const host = hostLabelOfOrigin(origin);
    const labelList = capabilities.map((c) => CAPABILITY_LABELS[c]).join(" & ");

    const opts: Electron.MessageBoxOptions = {
      type: "question",
      buttons: ["Allow", "Block", "Not now"],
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

    // "Not now" — deny temporarily with a 10s cooldown so rapid retry loops (like Slack Huddles) don't spam dialogs.
    this.dismissCooldown.set(promptKey, Date.now() + DISMISS_COOLDOWN_MS);
    for (const cap of capabilities) {
      this.record(origin, cap, rawPermission, "granted", "ask", "prompted_dismiss", `Dismissed for ${host} (paused 10s)`);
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
