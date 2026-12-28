/**
 * OS Default Browser integration for Helm Desktop (macOS, Linux, Windows) +
 * incoming `http://` / `https://` OS link handling (`open-url`, `second-instance`, cold-start argv).
 *
 * Pure dependency-injected helpers (zero Electron runtime imports) so every platform path
 * can be unit-tested cleanly on CI.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WEB_PROTOCOLS = ["http", "https"] as const;
export const LINUX_DESKTOP_ID = "helm.desktop";

export interface DefaultBrowserStatus {
  isDefault: boolean;
  supported: boolean;
  platform: NodeJS.Platform;
  /** True when the OS requires user confirmation inside System Settings / Default Apps. */
  requiresOsSettings?: boolean;
  reason?: string;
}

export interface SetDefaultBrowserResult extends DefaultBrowserStatus {
  openedOsSettings?: boolean;
  message?: string;
}

export interface DefaultBrowserAppLike {
  isPackaged: boolean;
  isDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean;
  setAsDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean;
}

export interface ExecCommandResult {
  ok: boolean;
  stdout: string;
}

export interface DefaultBrowserDeps {
  app: DefaultBrowserAppLike;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  homeDir?: string;
  /** Open an OS Settings URI (`ms-settings:defaultapps`, `x-apple.systempreferences:...`). */
  openExternal?: (url: string) => Promise<void> | void;
  /** Run a short local OS helper (`xdg-settings`, `xdg-mime`, `update-desktop-database`). */
  exec?: (cmd: string, args: readonly string[]) => ExecCommandResult;
  fileExists?: (path: string) => boolean;
  ensureDir?: (dir: string) => void;
  writeFile?: (path: string, content: string) => void;
}

const MAX_INCOMING_WEB_URL_CHARS = 8_192;

/**
 * Validate an incoming OS-delivered web URL (`http://` or `https://`).
 * Rejects non-HTTP(S) schemes, URLs with embedded credentials, empty hosts, and oversized strings.
 */
export function normalizeIncomingWebUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (!text || text.length > MAX_INCOMING_WEB_URL_CHARS) return undefined;
  if (!/^https?:\/\//i.test(text)) return undefined;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname || parsed.username || parsed.password) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Extract the first valid `http://` or `https://` URL passed on the process command line
 * (Linux / Windows default-browser launches and `second-instance` activations).
 * Skips executable path (`argv[0]`) and option flags (`--...`).
 */
export function webUrlFromArgv(argv: readonly string[]): string | undefined {
  let seenDoubleDash = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (!seenDoubleDash && arg === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith("-")) continue;
    const url = normalizeIncomingWebUrl(arg);
    if (url) return url;
  }
  return undefined;
}

/**
 * Buffers OS-delivered `http://` / `https://` links until both `BrowserManager` and the main shell
 * renderer are ready to display tabs, then delivers new links immediately.
 */
export class IncomingWebUrlQueue {
  private pending: string[] = [];
  private ready = false;

  constructor(private readonly deliver: (url: string) => boolean) {}

  push(raw: unknown): boolean {
    const url = normalizeIncomingWebUrl(raw);
    if (!url) return false;
    if (this.ready && this.deliver(url)) return true;
    this.pending.push(url);
    if (this.pending.length > 10) this.pending.splice(0, this.pending.length - 10);
    return true;
  }

  /** Shell and BrowserManager are ready: flush buffered URLs and switch to live delivery. */
  flush(): number {
    this.ready = true;
    if (this.pending.length === 0) return 0;
    const queued = this.pending;
    this.pending = [];
    let delivered = 0;
    for (const url of queued) {
      if (this.deliver(url)) delivered++;
      else this.pending.push(url);
    }
    return delivered;
  }

  /** Renderer reloaded or closed: buffer incoming URLs again until the next `flush()`. */
  reset(): void {
    this.ready = false;
  }

  size(): number {
    return this.pending.length;
  }
}

function escapeDesktopExecArg(bin: string): string {
  // Desktop Entry spec: quote paths containing whitespace or reserved characters.
  if (!/[\s"'`\\$<>~|&;()*?#]/.test(bin)) return bin;
  return `"${bin.replace(/(["`\\$])/g, "\\$1")}"`;
}

/** Build a freedesktop.org `.desktop` entry so Linux `xdg-settings` recognizes Helm (incl. AppImage) as a WebBrowser. */
export function buildLinuxDesktopEntry(execBinary: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Helm",
    "Comment=Helm Browser & AI Workspace",
    `Exec=${escapeDesktopExecArg(execBinary)} %U`,
    "Terminal=false",
    "Icon=helm",
    "Categories=Network;WebBrowser;Utility;",
    "MimeType=x-scheme-handler/http;x-scheme-handler/https;x-scheme-handler/helm;text/html;",
    "StartupWMClass=Helm",
    "",
  ].join("\n");
}

function isHelmDesktopId(raw: string): boolean {
  const cleaned = raw.trim().toLowerCase();
  return cleaned === LINUX_DESKTOP_ID || cleaned === "dev.helm.desktop.desktop" || /^helm[-_].*\.desktop$/.test(cleaned);
}

/** Check whether Helm is currently the OS default HTTP/HTTPS browser. */
export function getDefaultBrowserStatus(deps: DefaultBrowserDeps): DefaultBrowserStatus {
  const platform = deps.platform ?? process.platform;
  const allowUnpackaged = deps.env?.HELM_ALLOW_DEFAULT_BROWSER_DEV === "1";
  if (!deps.app.isPackaged && !allowUnpackaged) {
    return {
      isDefault: false,
      supported: false,
      platform,
      reason: "Setting default browser is available in the installed Helm Desktop app.",
    };
  }

  if (platform === "linux") {
    const xdg = deps.exec?.("xdg-settings", ["get", "default-web-browser"]);
    if (xdg?.ok && xdg.stdout.trim()) {
      return {
        isDefault: isHelmDesktopId(xdg.stdout),
        supported: true,
        platform,
      };
    }
  }

  const httpDefault = safeProtocolCall(() => deps.app.isDefaultProtocolClient("http"));
  const httpsDefault = safeProtocolCall(() => deps.app.isDefaultProtocolClient("https"));
  return {
    isDefault: httpDefault && httpsDefault,
    supported: platform === "darwin" || platform === "linux" || platform === "win32",
    platform,
    ...(platform === "win32" && !(httpDefault && httpsDefault) ? { requiresOsSettings: true } : {}),
  };
}

/** Open the OS Settings pane for choosing the default web browser. */
export async function openDefaultBrowserOsSettings(deps: Pick<DefaultBrowserDeps, "platform" | "openExternal" | "exec">): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  if (platform === "darwin" && deps.openExternal) {
    try {
      await deps.openExternal("x-apple.systempreferences:com.apple.Desktop-Settings.extension");
      return true;
    } catch {
      try {
        await deps.openExternal("x-apple.systempreferences:com.apple.preference.general");
        return true;
      } catch {
        return false;
      }
    }
  }
  if (platform === "win32" && deps.openExternal) {
    try {
      await deps.openExternal("ms-settings:defaultapps");
      return true;
    } catch {
      return false;
    }
  }
  if (platform === "linux" && deps.exec) {
    return deps.exec("gnome-control-center", ["default-apps"]).ok;
  }
  return false;
}

/**
 * Request the OS to set Helm as the default HTTP/HTTPS browser.
 *  - macOS: registers `http`/`https` via `setAsDefaultProtocolClient` (triggers macOS confirmation alert).
 *  - Linux: ensures `helm.desktop` exists (for AppImage too) and runs `xdg-settings` + `xdg-mime`.
 *  - Windows: registers `http`/`https` and opens Windows Default Apps (`ms-settings:defaultapps`) if needed.
 */
export async function setAsDefaultBrowser(deps: DefaultBrowserDeps): Promise<SetDefaultBrowserResult> {
  const platform = deps.platform ?? process.platform;
  const current = getDefaultBrowserStatus(deps);
  if (!current.supported) {
    return { ...current, message: current.reason ?? "Default browser registration is not supported on this platform." };
  }
  if (current.isDefault) {
    return { ...current, message: "Helm is already your default browser." };
  }

  if (platform === "linux") {
    const home = deps.homeDir ?? homedir();
    const fileExists = deps.fileExists ?? existsSync;
    const ensureDir = deps.ensureDir ?? ((dir) => mkdirSync(dir, { recursive: true }));
    const writeFile = deps.writeFile ?? ((path, content) => writeFileSync(path, content, "utf8"));
    const userAppsDir = join(home, ".local", "share", "applications");
    const userDesktopPath = join(userAppsDir, LINUX_DESKTOP_ID);
    const systemDesktopPath = join("/usr/share/applications", LINUX_DESKTOP_ID);
    const appImagePath = deps.env?.APPIMAGE?.trim();
    const targetBinary = appImagePath || deps.execPath || process.execPath;

    // AppImages (and manual unpacks) don't install a system `.desktop` file; create/refresh the user entry.
    if (appImagePath || (!fileExists(systemDesktopPath) && !fileExists(userDesktopPath))) {
      try {
        ensureDir(userAppsDir);
        writeFile(userDesktopPath, buildLinuxDesktopEntry(targetBinary));
        deps.exec?.("update-desktop-database", [userAppsDir]);
      } catch {
        /* continue and still try xdg-settings / protocol registration */
      }
    }

    deps.exec?.("xdg-settings", ["set", "default-web-browser", LINUX_DESKTOP_ID]);
    deps.exec?.("xdg-mime", ["default", LINUX_DESKTOP_ID, "x-scheme-handler/http", "x-scheme-handler/https"]);
    safeProtocolCall(() => deps.app.setAsDefaultProtocolClient("http"));
    safeProtocolCall(() => deps.app.setAsDefaultProtocolClient("https"));

    const after = getDefaultBrowserStatus(deps);
    return {
      ...after,
      message: after.isDefault
        ? "Helm is now your default browser."
        : "Requested Linux default browser switch — check your desktop environment's Default Applications settings if unchanged.",
    };
  }

  safeProtocolCall(() => deps.app.setAsDefaultProtocolClient("http"));
  safeProtocolCall(() => deps.app.setAsDefaultProtocolClient("https"));

  const after = getDefaultBrowserStatus(deps);
  if (after.isDefault) {
    return { ...after, message: "Helm is now your default browser." };
  }

  if (platform === "win32") {
    const openedOsSettings = await openDefaultBrowserOsSettings(deps);
    return {
      ...after,
      requiresOsSettings: true,
      openedOsSettings,
      message: openedOsSettings
        ? "Opened Windows Default Apps — select Helm and click Set default."
        : "Open Windows Settings → Apps → Default apps and choose Helm.",
    };
  }

  // macOS Ventura/Sonoma/Sequoia+ shows a system prompt asynchronously (or requires Desktop & Dock settings).
  return {
    ...after,
    requiresOsSettings: true,
    message: "Confirm the macOS prompt, or choose Helm in System Settings → Desktop & Dock → Default web browser.",
  };
}

function safeProtocolCall(fn: () => boolean): boolean {
  try {
    return !!fn();
  } catch {
    return false;
  }
}
