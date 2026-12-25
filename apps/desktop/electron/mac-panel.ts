/**
 * Keeps Helm's floating macOS panels (Point & Ask, the Dictation Pill, notification banners, the
 * Clips camera bubble) from activating Helm when clicked.
 *
 * Electron 45's `BrowserWindow({ type: "panel" })` is an `ElectronNSPanel`: an `NSWindow` subclass
 * (not `NSPanel`) that only fakes `NSWindowStyleMaskNonactivatingPanel` in `-styleMask`. On macOS 26+
 * the WindowServer never sees that flag, so any click on the panel activates Helm and raises its main
 * window over the app you were in (electron/electron#53889). `helm-mac-panel.node`
 * (`scripts/helm-mac-panel.mm`, built by `scripts/prepare-sidecar.ts`) calls
 * `-[NSWindow _setPreventsActivation:YES]`, which restores the non-activating behaviour while keeping
 * clicks, drags and typing in the panel working.
 *
 * Call {@link preventPanelActivation} right after creating a panel window and before showing it.
 * Everything here is best-effort: no addon, another OS or a failing call only logs and returns false.
 *
 * The same addon answers {@link frontmostAppName} for the Dictation hotkey.
 */
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { diag } from "./diagnostics";

export const MAC_PANEL_ADDON = "helm-mac-panel.node";

export interface MacPanelAddon {
  setPreventsActivation(nativeHandle: Buffer, prevents?: boolean): boolean;
  /** Missing from addons built before it was added. */
  frontmostAppName?(): string | undefined;
}

export type PanelWindowLike = {
  isDestroyed(): boolean;
  /** Optional so window fakes without one are a no-op. */
  getNativeWindowHandle?(): Buffer;
};

/** `dist-electron/` of the running main bundle (never `__dirname`: the bundler inlines it). */
function runtimeDistDir(): string | undefined {
  const main = typeof require === "function" ? require.main?.filename : undefined;
  return main && /main\.cjs$/.test(main) ? dirname(main) : undefined;
}

/** Candidate addon paths, most specific first: packaged `Resources/bin`, `<appRoot>/resources/bin`, next to the bundle. */
export function macPanelAddonCandidates(
  resourcesPath: string | undefined,
  appRoot: string | undefined,
  distDir: string | undefined = runtimeDistDir(),
): string[] {
  const paths = [
    ...(resourcesPath ? [join(resourcesPath, "bin", MAC_PANEL_ADDON)] : []),
    ...(appRoot ? [join(appRoot, "resources", "bin", MAC_PANEL_ADDON)] : []),
    ...(distDir ? [join(distDir, "..", "resources", "bin", MAC_PANEL_ADDON)] : []),
  ];
  return [...new Set(paths)];
}

function isNonEmptyFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** First existing `helm-mac-panel.node`; undefined when this build has none (non-macOS, or dev without `prepare:sidecar`). */
export function findMacPanelAddon(
  appRoot?: string,
  resourcesPath: string | undefined = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  exists: (path: string) => boolean = (path) => existsSync(path) && isNonEmptyFile(path),
): string | undefined {
  return macPanelAddonCandidates(resourcesPath, appRoot).find((path) => exists(path));
}

/**
 * `process.dlopen` rather than `createRequire(import.meta.url)`: the main bundle is CommonJS and Bun inlines
 * `import.meta.url` as the build machine's path, so loading by absolute path is the bundler-proof option.
 */
function defaultLoadAddon(appRoot?: string): MacPanelAddon | undefined {
  const path = findMacPanelAddon(appRoot);
  if (!path) return undefined;
  const module = { exports: {} as unknown };
  process.dlopen(module, path);
  return module.exports as MacPanelAddon;
}

export interface MacPanelOptions {
  /** `app.getAppPath()`, so a dev build finds `apps/desktop/resources/bin/helm-mac-panel.node`. */
  appRoot?: string;
  /** Overrides for tests. */
  platform?: NodeJS.Platform;
  loadAddon?: (appRoot?: string) => MacPanelAddon | undefined;
}

/** Loaded once per process: `undefined` = not tried yet, `null` = missing or failed (retried only if `appRoot` wasn't known on the failed try). */
let cachedAddon: MacPanelAddon | null | undefined;
let cachedWithoutAppRoot = false;

function addon(opts: MacPanelOptions): MacPanelAddon | null {
  if (cachedAddon !== undefined && !(cachedAddon === null && cachedWithoutAppRoot && opts.appRoot)) return cachedAddon;
  try {
    const loaded = (opts.loadAddon ?? defaultLoadAddon)(opts.appRoot);
    if (loaded && typeof loaded.setPreventsActivation === "function") {
      cachedAddon = loaded;
      cachedWithoutAppRoot = false;
    } else {
      cachedAddon = null;
      cachedWithoutAppRoot = !opts.appRoot;
      diag.warn("app", "mac panel addon missing: floating panels may activate Helm when clicked", { found: Boolean(loaded) });
    }
  } catch (error) {
    cachedAddon = null;
    cachedWithoutAppRoot = !opts.appRoot;
    diag.warn("app", "mac panel addon failed to load", { error: error instanceof Error ? error.message : String(error) });
  }
  return cachedAddon;
}

/**
 * macOS: mark a `type: "panel"` window as non-activating for real, so clicking or dragging it never
 * activates Helm or raises its main window. Call before the first `show()` / `showInactive()`.
 * Returns whether it was applied; never throws.
 */
export function preventPanelActivation(win: PanelWindowLike | undefined, opts: MacPanelOptions = {}): boolean {
  if ((opts.platform ?? process.platform) !== "darwin") return false;
  try {
    if (!win || win.isDestroyed() || typeof win.getNativeWindowHandle !== "function") return false;
    const loaded = addon(opts);
    if (!loaded) return false;
    const applied = loaded.setPreventsActivation(win.getNativeWindowHandle(), true) === true;
    if (applied) diag.info("app", "mac panel activation prevented");
    else diag.warn("app", "mac panel: _setPreventsActivation unavailable; panel clicks may activate Helm");
    return applied;
  } catch (error) {
    diag.warn("app", "mac panel: preventing activation failed", { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * macOS: name of the app that receives key events, read in-process (no `osascript`). Undefined when the
 * addon is missing, predates this function, fails or has no answer; callers then ask System Events. Never throws.
 */
export function frontmostAppName(opts: MacPanelOptions = {}): string | undefined {
  if ((opts.platform ?? process.platform) !== "darwin") return undefined;
  try {
    const name = addon(opts)?.frontmostAppName?.();
    return typeof name === "string" ? name.trim() || undefined : undefined;
  } catch (error) {
    diag.warn("app", "mac panel: reading the front app failed", { error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** Tests only: forget the cached addon (or its failure). */
export function resetMacPanelAddonForTests(): void {
  cachedAddon = undefined;
  cachedWithoutAppRoot = false;
}
