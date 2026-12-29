/**
 * Helm Desktop (Electron main process): the main window hosting the React shell
 * (plus pop-out shell windows for Web Apps / sections), native `WebContentsView`
 * browser tabs, the managed `helmd` sidecar, shared pod config, and the native
 * self-updater.
 */
import { flushMainSentry, initMainSentry } from "./sentry";
import { popUpMenu } from "./native-menu";
import type { DesktopArdiaStatus, DesktopMenuInput } from "../src/lib/desktop-bridge";
import { hasModifier } from "../src/lib/shortcut-recorder";
import { BrowserWindow, Menu, app, dialog, ipcMain, screen, session, shell, webContents, type IpcMainInvokeEvent } from "electron";
import { execFileSync } from "node:child_process";
import { homedir, release } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { BrowserManager, type PopoutWindowRequest } from "./browser-manager";
import { convertSlackDeepLink, externalAppUrl } from "../src/lib/web-app-routing";
import { parsePopoutKey, POPOUT_QUERY_PARAM, type PopoutSectionId } from "../src/lib/popout";
import { NAV_COMMAND_SOURCES, navAppCommand, navSwipe, type NavCommandSource } from "../src/lib/nav-history";
import { scrubUserAgent } from "./browser-core";
import { EVENTS, IPC } from "./channels";
import { AppLinkClient, type AppCallHandlers } from "./app-link";
import { ArdiaSetup, findArdiaApp, hasArdia, openArdiaCommand, runOpenCommand } from "./ardia-setup";
import { ArdiaTray } from "./ardia-tray";
import { ClipsManager } from "./clips";
import { DeepLinkQueue, deepLinkFromArgv, normalizeDeepLink, registerHelmProtocol } from "./deep-links";
import {
  IncomingWebUrlQueue, getDefaultBrowserStatus, normalizeIncomingWebUrl, openDefaultBrowserOsSettings, setAsDefaultBrowser, webUrlFromArgv,
  type DefaultBrowserDeps,
} from "./default-browser";
import { buildDesktopDiagnostics, diag, diagnosticsLogDir, hostSummary, initDiagnostics, urlSummary } from "./diagnostics";
import { collectProcessMemory, redactMemorySnapshot, type WebContentsProcessInfo } from "./process-memory";
import { DictationManager } from "./dictation";
import { PermissionsManager } from "./permissions-manager";
import { createQuitGuard, interceptQuitShortcut, type QuitGuardController } from "./quit-guard";
import { readOwnerToken, readSharedPodConfig, writeSharedPodConfig } from "./pods";
import { ensureCliInPathAuto, getCliInstallStatus, installCliInPath } from "./cli-install";
import { LOCAL_PORT, Sidecar, findBundledHelmdBinary, findHelmdBinary, localUrl, type LocalPodStatus } from "./sidecar";
import { ScreenPointManager } from "./screen-point";
import { registerTelemetryIpc } from "./telemetry";
import { applySelfUpdate, createQuitHold, getClientInfo, type ApplyInput } from "./updater";
import {
  DEFAULT_WINDOW, attachWindowStatePersistence, loadPopoutWindowState, loadWindowState, resolveInitialWindowState,
  savePopoutWindowState, type WindowStatePersistence,
} from "./window-state";

// Crash & error reporting first, before anything else can throw (no-op without a DSN or when the user opted out).
const telemetry = initMainSentry();

const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
/** Origin presented to helmd for the packaged `file://` shell (helmd allows loopback origins). */
const SHELL_ORIGIN = "http://localhost";

let mainWindow: BrowserWindow | undefined;
let browserManager: BrowserManager | undefined;
let dictationManager: DictationManager | undefined;
let permissionsManager: PermissionsManager | undefined;
let clipsManager: ClipsManager | undefined;
let screenPointManager: ScreenPointManager | undefined;
let windowState: WindowStatePersistence | undefined;
/** Double-tap ⌘Q guard ("Warn Before Quitting"); created once the app is ready. */
let quitGuard: QuitGuardController<Electron.BaseWindow> | undefined;
/** Per-window size / position / maximized / fullscreen persistence for live pop-out windows. */
const popoutWindowStates = new Map<BrowserWindow, WindowStatePersistence>();
/** Pop-out shell windows (the same React shell with `?popout=<key>`); the main window is `mainWindow`. */
const shellWindows = new Set<BrowserWindow>();
/** webContents ids of every shell window, main included (IPC trust, origin rewrite, media permissions). */
const shellWebContentsIds = new Set<number>();
/**
 * App root: `apps/desktop` in development, `resources/app.asar` when packaged.
 * (Never `__dirname`: the bundler inlines it at build time.)
 */
const appRoot = () => app.getAppPath();
/** `helm://chat/...` links, buffered until the shell has subscribed (`IPC.deepLinkTake`). */
const deepLinks = new DeepLinkQueue((url) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send(EVENTS.deepLink, { url });
  return true;
});

/** OS-delivered `http://` / `https://` URLs (when Helm is default browser), buffered until shell + BrowserManager are ready. */
const incomingWebUrls = new IncomingWebUrlQueue((url) => {
  if (!browserManager || !mainWindow || mainWindow.isDestroyed()) return false;
  diag.info("browser", "opening OS web URL", { host: hostSummary(url) });
  if (ardiaMode()) {
    void openArdia(url).then((opened) => {
      if (opened) return;
      showMainWindow();
      browserManager?.openUrl(url, { background: false });
    });
    return true;
  }
  showMainWindow();
  return browserManager.openUrl(url, { background: false });
});

function defaultBrowserDeps(): DefaultBrowserDeps {
  return {
    app,
    platform: process.platform,
    env: process.env,
    execPath: process.execPath,
    openExternal: (url) => shell.openExternal(url),
    exec: (cmd, args) => {
      try {
        const stdout = execFileSync(cmd, [...args], { encoding: "utf8", timeout: 4_000, stdio: ["ignore", "pipe", "ignore"] });
        return { ok: true, stdout };
      } catch {
        return { ok: false, stdout: "" };
      }
    },
  };
}

/** Helm in the Ardia browser; created once the app's data folder is known. */
let ardia: ArdiaSetup | undefined;
let ardiaTray: ArdiaTray | undefined;
let appLink: AppLinkClient | undefined;
let helmdRunning: boolean | undefined;
const ardiaMode = () => ardia?.mode ?? false;
const pageUrl = `http://helm.localhost:${LOCAL_PORT}`;

const ardiaStatus = (): DesktopArdiaStatus => ({
  ...(ardia?.status() ?? { supported: false, installed: false, added: false, missing: false, changed: false, current: false, connected: false, mode: false }),
  windowShown: !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible(),
});

function ardiaChanged(): void {
  broadcastToShells(EVENTS.ardiaChanged, ardiaStatus());
  ardiaTray?.refresh();
}

/** Bring Ardia to the front, on an address when given. */
async function openArdia(url?: string): Promise<boolean> {
  const opened = await runOpenCommand(openArdiaCommand(findArdiaApp(homedir()), url));
  if (!opened) diag.warn("app", "could not open Ardia");
  return opened;
}

/** Open Ardia, or show Helm's own window when there is no Ardia to open: the person must never be left with nothing. */
async function openArdiaOrWindow(url?: string): Promise<void> {
  if (!(await openArdia(url))) showMainWindow();
}

/** The plugin opens the chat's tab; without it Ardia opens the address. Either way Ardia comes to the front. */
async function showChatInArdia(threadId: string): Promise<void> {
  await app.whenReady();
  // Helm may have been started by this very link: its pages answer only once helmd is up.
  for (let i = 0; i < 40 && !(await pagesServed()); i++) await new Promise((done) => setTimeout(done, 500));
  // Just started, the plugin is about to join: opening the address now would add a second tab for a chat that has one.
  for (let i = 0; i < 25 && !ardia?.connected && process.uptime() < 20; i++) await new Promise((done) => setTimeout(done, 200));
  const shown = await appLink?.showChat(threadId) ?? false;
  diag.info("app", "chat opened in Ardia", { byPlugin: shown });
  if (await openArdia(shown ? undefined : `${pageUrl}/app/?popout=section:agents&bare=1#thread=${encodeURIComponent(threadId)}`)) return;
  showMainWindow();
  mainWindow?.webContents.send(EVENTS.pointAskOpenThread, { threadId });
}

/** Ardia mode has no window and no Dock icon, only the menu bar item. Without it the app is as it always was. */
function applyArdiaMode(): void {
  const on = ardiaMode();
  if (on && !ardiaTray) {
    ardiaTray = new ArdiaTray({
      appRoot: appRoot(),
      helmdRunning: () => helmdRunning,
      browserConnected: () => ardia?.connected ?? false,
      opensAtLogin: () => (app.isPackaged && process.platform === "darwin" ? app.getLoginItemSettings().openAtLogin : undefined),
      setOpensAtLogin: (value) => { app.setLoginItemSettings({ openAtLogin: value }); ardia?.setLogin(false); ardiaTray?.refresh(); },
      openArdia: () => { void openArdiaOrWindow(); },
      openSettings: () => { void openArdiaOrWindow(`${pageUrl}/app/?popout=section:settings&bare=1`); },
      askHelm: () => { void screenPointManager?.start(); },
      openWindow: () => { showMainWindow(); },
      leaveMode: () => { setArdiaMode(false); },
      quit: () => app.quit(),
    });
  } else if (!on) {
    ardiaTray?.destroy();
    ardiaTray = undefined;
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setBackgroundThrottling(!on);
}

function setArdiaMode(on: boolean): void {
  if (!ardia) return;
  const before = ardia.mode;
  ardia.setMode(on);
  if (before === on) return;
  // Chats in Ardia need helmd, so a Mac that restarts should bring it back. Said in the panel, and switchable in the menu.
  if (app.isPackaged && process.platform === "darwin") {
    // Only undo what this switch did: the person may have wanted Helm at login all along.
    if (on && !app.getLoginItemSettings().openAtLogin) { app.setLoginItemSettings({ openAtLogin: true }); ardia.setLogin(true); }
    else if (!on && ardia.setsLogin) { app.setLoginItemSettings({ openAtLogin: false }); ardia.setLogin(false); }
  }
  applyArdiaMode();
  diag.info("app", "ardia mode", { on });
  if (on) { hideMainWindow(); void openArdiaOrWindow(); } else showMainWindow();
  ardiaChanged();
}

function hideMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  syncPodBridge();
  if (ardiaMode() && process.platform === "darwin") app.dock?.hide();
}

/** What the shell last asked the pod bridge to connect to. */
let podBridgeInput: { origin: string; token?: string } | undefined;
/**
 * Agents get this window's tabs only while the person can see it. Hidden behind Ardia, they would work, and ask for help,
 * where nobody looks.
 */
function syncPodBridge(): void {
  if (!browserManager || !podBridgeInput) return;
  const visible = !ardiaMode() || (!!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  if (visible) browserManager.connectPodBridge(podBridgeInput);
  else browserManager.disconnectPodBridge();
}

/** Calls only the shell page can answer (dictation and Ask Helm live there). */
const shellCalls = new Map<string, (answer: { ok: boolean; result?: unknown; error?: string }) => void>();
let shellCallCounter = 0;
function askShell(method: string, params: unknown): Promise<unknown> {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return Promise.reject(new Error("Helm is still starting."));
  const id = `call_${++shellCallCounter}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { shellCalls.delete(id); reject(new Error("Helm did not answer.")); }, 10_000);
    shellCalls.set(id, (answer) => {
      clearTimeout(timer);
      shellCalls.delete(id);
      if (answer.ok) resolve(answer.result ?? null);
      else reject(new Error(answer.error || "Helm could not do that."));
    });
    win.webContents.send(EVENTS.ardiaCall, { id, method, params });
  });
}

/** What Helm's pages in Ardia may ask for: see `DESKTOP_CALLS`. Nothing here starts a microphone or a capture. */
const appCalls: AppCallHandlers = {
  "app.status": () => ({ version: app.getVersion(), platform: process.platform, ...ardiaStatus() }),
  "app.setMode": ({ ardia: on }: { ardia: boolean }) => { requireOwnPod(on); setArdiaMode(on); return ardiaStatus(); },
  "permissions.get": () => permissions().getOsPermissions(),
  "permissions.request": ({ kind }) => permissions().requestOsPermission(kind),
  "permissions.openSettings": ({ kind }) => permissions().openOsPermissionSettings(kind),
  "dictation.sync": () => askShell("dictation.sync", {}),
  "pointAsk.get": () => askShell("pointAsk.get", {}),
  "pointAsk.set": (input: { enabled: boolean; shortcut: string }) => {
    // Turning a key off, or keeping the one the person chose in Helm's own window, is always fine.
    if (input.enabled && input.shortcut && !hasModifier(input.shortcut) && input.shortcut !== pointAsk().shortcut) throw new Error("Use a key combination with Cmd, Ctrl or Option.");
    return askShell("pointAsk.set", input);
  },
  "pointAsk.start": () => pointAsk().start({ readScreen: false }),
  "cli.status": () => getCliInstallStatus({ binaryPath: cliBinaryPath() }),
  "cli.install": () => installCliInPath({ binaryPath: cliBinaryPath() }),
  "logs.open": async () => { const dir = diagnosticsLogDir(); return !!dir && !(await shell.openPath(dir)); },
};

let helmdWatch: ReturnType<typeof setInterval> | undefined;
/** The link runs only while Helm is in Ardia. */
function startAppLink(): void {
  appLink?.stop();
  appLink = undefined;
  clearInterval(helmdWatch);
  helmdWatch = undefined;
  if (!ardia?.added) return;
  appLink = new AppLinkClient({
    url: localUrl(), version: app.getVersion(), platform: process.platform, token: () => readOwnerToken(), key: () => ardia?.key,
    handlers: appCalls,
    // An open link is the surest sign that helmd runs; when it drops, look until it is back.
    onLink: (up) => {
      if (up) { clearInterval(helmdWatch); helmdWatch = undefined; helmdRunning = true; ardiaTray?.refresh(); return; }
      helmdWatch ??= setInterval(() => { void sidecar.status().then((status) => { if (helmdRunning !== status.running) { helmdRunning = status.running; ardiaTray?.refresh(); } }); }, 3000);
    },
    onBrowser: (connected) => { if (ardia && ardia.connected !== connected) { ardia.connected = connected; ardiaChanged(); } },
  });
  appLink.start();
}

/** Ardia's pages always talk to this computer's helmd. With this window on another pod, hotkeys and Ask Helm would not match them. */
const shellOnOwnPod = () => !podBridgeInput || isLocalOrigin(podBridgeInput.origin);
function requireOwnPod(on: boolean): void {
  if (on && !shellOnOwnPod()) throw new Error("Helm's window is connected to a pod on another computer. Choose this computer in its Pod connection first.");
}
function isLocalOrigin(origin: string): boolean {
  try { const url = new URL(origin); return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port === String(LOCAL_PORT); } catch { return false; }
}

/** Helm's pages need a helmd that serves them; one started outside the app may not. */
async function pagesServed(): Promise<boolean> {
  try { return (await fetch(`${localUrl()}/app/`, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (ardiaMode() && process.platform === "darwin") void app.dock?.show();
  mainWindow.show();
  mainWindow.focus();
  if (ardiaMode()) { syncPodBridge(); ardiaChanged(); }
}

/** Send an app-wide status event to the main shell and every live pop-out shell (e.g. popped-out Settings). */
function broadcastToShells(channel: string, payload: unknown): void {
  const targets = [mainWindow, ...shellWindows];
  for (const win of targets) {
    if (!win || win.isDestroyed()) continue;
    try { win.webContents.send(channel, payload); } catch { /* closing */ }
  }
}

function deepLinkSection(normalized: string): PopoutSectionId | undefined {
  if (/^helm:\/\/chat\/thread\//i.test(normalized)) return "agents";
  if (/^helm:\/\/chat\/task\//i.test(normalized)) return "board";
  if (/^helm:\/\/chat\/studio\//i.test(normalized)) return "apps";
  return undefined;
}

function openDeepLink(raw: unknown, source: string): boolean {
  const normalized = normalizeDeepLink(raw);
  if (!normalized) return false;
  const section = deepLinkSection(normalized);
  const thread = ardiaMode() ? /^helm:\/\/chat\/thread\/([\w-]+)/i.exec(normalized)?.[1] : undefined;
  if (thread) { void showChatInArdia(thread); return true; }
  const popped = section && browserManager ? browserManager.windowForSection(section) : undefined;
  if (popped && popped !== mainWindow && !popped.isDestroyed()) {
    diag.info("app", "deep link received", { source, kind: normalized.split("?")[0]?.split("/").slice(0, 4).join("/"), popout: section });
    browserManager?.focusSectionWindow(section!);
    popped.webContents.send(EVENTS.deepLink, { url: normalized });
    return true;
  }
  const accepted = deepLinks.push(normalized);
  if (accepted) {
    diag.info("app", "deep link received", { source, kind: normalized.split("?")[0]?.split("/").slice(0, 4).join("/") });
    showMainWindow();
  }
  return accepted;
}

/** Helm's interface as plain files, for its helmd to serve at `/app/` (a packaged app's own copy is inside an archive). */
const webDirEnv = (): Record<string, string> => {
  const dir = app.isPackaged ? join(process.resourcesPath, "web") : join(appRoot(), "dist");
  return existsSync(join(dir, "index.html")) ? { HELM_WEB_DIR: dir } : {};
};
const pluginSource = () => app.isPackaged ? join(process.resourcesPath, "ardia-plugin") : join(appRoot(), "ardia-plugin");

const sidecar = new Sidecar({ findBinary: () => findHelmdBinary(appRoot()), env: () => ({ ...telemetry.sidecarEnv(), ...webDirEnv() }) });

/** `http:` / `https:` URL with a host and no embedded credentials. */
export function validExternalUrl(raw: unknown): string {
  try {
    const url = new URL(String(raw));
    if ((url.protocol === "http:" || url.protocol === "https:") && url.hostname && !url.username && !url.password) return url.toString();
  } catch { /* fall through */ }
  throw new Error("Enter an HTTP or HTTPS URL without credentials.");
}

/** `webPreferences` shared by every shell window (main and pop-outs). */
const shellWebPreferences = (): Electron.WebPreferences => ({
  preload: join(appRoot(), "dist-electron/preload.cjs"),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: false,
  spellcheck: true,
});

/** The shell never navigates away or opens windows itself: web links route into Helm's Web Apps or built-in Browser. */
function guardShellNavigation(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    const ext = externalAppUrl(url);
    if (ext) {
      void shell.openExternal(ext.url).catch(() => {});
      diag.info("browser", "shell external app scheme opened", { scheme: ext.scheme });
      return { action: "deny" };
    }
    try {
      const converted = convertSlackDeepLink(url);
      const valid = converted ? validExternalUrl(converted) : validExternalUrl(url);
      if (browserManager) {
        browserManager.openUrl(converted ? url : valid);
        diag.info("browser", "shell link routed in Helm", { url: urlSummary(valid) });
      } else {
        void shell.openExternal(valid);
        diag.info("browser", "shell link opened in system browser (no browser manager)", { url: urlSummary(valid) });
      }
    } catch {
      diag.info("browser", "shell link blocked (not a web URL)", { url: urlSummary(url) });
    }
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    const allowed = DEV_SERVER_URL ? url.startsWith(DEV_SERVER_URL) : url.startsWith("file://");
    if (!allowed) event.preventDefault();
  });
}

/** Track a shell window's webContents (IPC trust, origin rewrite, media permissions) until it is gone. */
function registerShellContents(win: BrowserWindow): void {
  const id = win.webContents.id;
  shellWebContentsIds.add(id);
  win.webContents.once("destroyed", () => shellWebContentsIds.delete(id));
  // ⌘Q in the shell goes through the quit guard here too (pages in tabs do the same in `BrowserManager.handleInput`).
  win.webContents.on("before-input-event", (event, input) => { interceptQuitShortcut(event, input, win, handleQuitShortcut); });
}

/**
 * A pop-out shell window: the same frameless shell as the main window, loaded with `?popout=<key>` so the
 * renderer shows only that Web App / section. `BrowserManager` owns its lifecycle and tab views.
 */
function createPopoutWindow(request: PopoutWindowRequest): BrowserWindow {
  const mac = process.platform === "darwin";
  const userData = app.getPath("userData");
  const defaults = { width: request.width, height: request.height, minWidth: 520, minHeight: 420 };
  const saved = loadPopoutWindowState(userData, request.key);
  const resolved = resolveInitialWindowState(saved, screen.getAllDisplays(), screen.getPrimaryDisplay(), defaults);
  diag.info("app", "pop-out window placement", {
    key: request.key, restored: !!saved, displayId: resolved.displayId, bounds: resolved.bounds,
    maximized: resolved.isMaximized, fullScreen: resolved.isFullScreen,
  });
  const win = new BrowserWindow({
    title: request.title,
    ...resolved.bounds,
    minWidth: defaults.minWidth,
    minHeight: defaults.minHeight,
    backgroundColor: "#090a0d",
    show: false,
    autoHideMenuBar: true,
    ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 14 } } : { frame: false }),
    ...(process.platform === "linux" && { icon: join(appRoot(), "assets/icons/icon.png") }),
    webPreferences: shellWebPreferences(),
  });
  shellWindows.add(win);
  registerShellContents(win);
  const persistence = attachWindowStatePersistence(win, userData, screen, {
    initial: { ...(saved ?? { isMaximized: false, isFullScreen: false }), bounds: resolved.bounds },
    save: (next) => savePopoutWindowState(userData, request.key, next),
    log: (message, fields) => diag.info("app", message, { popout: request.key, ...fields }),
  });
  popoutWindowStates.set(win, persistence);
  win.on("closed", () => {
    shellWindows.delete(win);
    popoutWindowStates.delete(win);
  });
  win.once("ready-to-show", () => {
    if (win.isDestroyed()) return;
    if (resolved.isMaximized) win.maximize();
    win.show();
    if (resolved.isFullScreen) win.setFullScreen(true);
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    diag.error("renderer", "pop-out shell render process gone", { reason: details.reason, exitCode: details.exitCode });
  });
  win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) diag.error("renderer", "pop-out shell failed to load", { code, description, url: urlSummary(url) });
  });
  guardShellNavigation(win);
  if (DEV_SERVER_URL) {
    const url = new URL(DEV_SERVER_URL);
    url.searchParams.set(POPOUT_QUERY_PARAM, request.key);
    void win.loadURL(url.toString());
  } else {
    void win.loadFile(join(appRoot(), "dist/index.html"), { query: { [POPOUT_QUERY_PARAM]: request.key } });
  }
  return win;
}

// Match Helm's 48px Top Places bar height; native macOS traffic lights stay 14pt tall (radius 7) at any zoom factor.
const WORKSPACE_TOPBAR_HEIGHT = 48;
const MACOS_WINDOW_BUTTON_RADIUS = 7;
const MACOS_TRAFFIC_LIGHT_X = 16;

function syncMacosWindowButtons(win: BrowserWindow, topbarHeight = WORKSPACE_TOPBAR_HEIGHT): void {
  if (process.platform !== "darwin" || win.isDestroyed() || win.isFullScreen()) return;
  const zoom = win.webContents.isDestroyed() ? 1 : win.webContents.getZoomFactor();
  win.setWindowButtonPosition({
    x: MACOS_TRAFFIC_LIGHT_X,
    y: Math.round((topbarHeight * zoom) / 2 - MACOS_WINDOW_BUTTON_RADIUS),
  });
}

function attachFullScreenSync(win: BrowserWindow, topbarHeight = WORKSPACE_TOPBAR_HEIGHT): void {
  const send = (fullScreen: boolean) => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(EVENTS.windowFullScreenChanged, fullScreen);
    }
  };
  win.on("enter-full-screen", () => send(true));
  win.on("leave-full-screen", () => {
    syncMacosWindowButtons(win, topbarHeight);
    send(false);
  });
  win.webContents.on("zoom-changed", () => syncMacosWindowButtons(win, topbarHeight));
}

function createWindow(): BrowserWindow {
  const mac = process.platform === "darwin";
  // Reopen where the user left it (size, position, maximized / fullscreen), adapted to the monitors connected now.
  const userData = app.getPath("userData");
  const saved = loadWindowState(userData);
  const resolved = resolveInitialWindowState(saved, screen.getAllDisplays(), screen.getPrimaryDisplay(), DEFAULT_WINDOW);
  diag.info("app", "main window placement", {
    restored: !!saved, displayId: resolved.displayId, bounds: resolved.bounds,
    maximized: resolved.isMaximized, fullScreen: resolved.isFullScreen,
  });
  const win = new BrowserWindow({
    title: "Helm",
    ...resolved.bounds,
    minWidth: DEFAULT_WINDOW.minWidth, minHeight: DEFAULT_WINDOW.minHeight,
    backgroundColor: "#090a0d",
    show: false,
    autoHideMenuBar: true,
    ...(mac ? {
      titleBarStyle: "hiddenInset" as const,
      trafficLightPosition: {
        x: MACOS_TRAFFIC_LIGHT_X,
        y: Math.round(WORKSPACE_TOPBAR_HEIGHT / 2 - MACOS_WINDOW_BUTTON_RADIUS),
      },
    } : { frame: false }),
    ...(process.platform === "linux" && { icon: join(appRoot(), "assets/icons/icon.png") }),
    webPreferences: shellWebPreferences(),
  });
  registerShellContents(win);
  attachFullScreenSync(win, WORKSPACE_TOPBAR_HEIGHT);
  win.once("ready-to-show", () => {
    if (ardiaMode()) return;
    // Maximize before the first paint (it also shows the window on Windows/Linux); macOS only enters fullscreen once visible.
    if (resolved.isMaximized) win.maximize();
    win.show();
    if (resolved.isFullScreen) win.setFullScreen(true);
    else syncMacosWindowButtons(win, WORKSPACE_TOPBAR_HEIGHT);
  });
  windowState = attachWindowStatePersistence(win, userData, screen, {
    initial: { ...(saved ?? { isMaximized: false, isFullScreen: false }), bounds: resolved.bounds },
    log: (message, fields) => diag.info("app", message, fields),
  });
  win.on("focus", () => diag.info("focus", "main window focused"));
  win.on("blur", () => diag.info("focus", "main window blurred"));
  win.on("unresponsive", () => diag.warn("app", "main window unresponsive"));
  win.on("responsive", () => diag.info("app", "main window responsive again"));
  // A reload or a crashed renderer drops its deep-link subscription: buffer until it asks again.
  win.webContents.on("did-navigate", () => { deepLinks.reset(); incomingWebUrls.reset(); });
  win.webContents.on("render-process-gone", (_event, details) => {
    deepLinks.reset();
    incomingWebUrls.reset();
    diag.error("renderer", "shell render process gone", { reason: details.reason, exitCode: details.exitCode });
  });
  win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) diag.error("renderer", "shell failed to load", { code, description, url: urlSummary(url) });
  });
  guardShellNavigation(win);
  if (DEV_SERVER_URL) void win.loadURL(DEV_SERVER_URL);
  else void win.loadFile(join(appRoot(), "dist/index.html"));
  return win;
}

/**
 * The packaged shell loads from `file://`, which Chromium reports to helmd as
 * `Origin: null` (fetch) or `file://` (WebSocket). helmd only trusts loopback
 * origins, so present the shell as `http://localhost` and let the response
 * through CORS. Scoped to the shell windows' own webContents (main and pop-outs);
 * browser tabs live in a separate session and are never touched.
 */
function rewriteShellOrigin(): void {
  if (DEV_SERVER_URL) return;
  const rewritten = new Set<number>();
  const filter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
  const ses = session.defaultSession;
  ses.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const headers = details.requestHeaders;
    const key = Object.keys(headers).find((name) => name.toLowerCase() === "origin");
    const origin = key ? headers[key] : undefined;
    const fromShellWindow = details.webContentsId !== undefined && shellWebContentsIds.has(details.webContentsId);
    if (fromShellWindow && key && (origin === "null" || origin?.startsWith("file://"))) {
      headers[key] = SHELL_ORIGIN;
      rewritten.add(details.id);
    }
    callback({ requestHeaders: headers });
  });
  ses.webRequest.onHeadersReceived(filter, (details, callback) => {
    if (!rewritten.delete(details.id) || !details.responseHeaders) return callback({});
    const headers = details.responseHeaders;
    const key = Object.keys(headers).find((name) => name.toLowerCase() === "access-control-allow-origin");
    if (key && headers[key]?.[0] === SHELL_ORIGIN) headers[key] = ["*"];
    callback({ responseHeaders: headers });
  });
  const forget = (details: { id: number }) => { rewritten.delete(details.id); };
  ses.webRequest.onCompleted(filter, forget);
  ses.webRequest.onErrorOccurred(filter, forget);
}

/**
 * ⌘Q from the menu accelerator or a page's `before-input-event`. A keyboard ⌘Q is guarded by the double-tap HUD;
 * a mouse click on Quit (no `triggeredByAccelerator`) quits straight away.
 */
function handleQuitShortcut(event: Electron.KeyboardEvent | { triggeredByAccelerator?: boolean } | undefined, win?: Electron.BaseWindow): void {
  if (!quitGuard) {
    app.quit();
    return;
  }
  const outcome = quitGuard.handleQuitAccelerator(event, win);
  if (outcome !== "ignored") diag.info("app", "quit shortcut", { outcome, keyboard: Boolean(event?.triggeredByAccelerator) });
}

const cliBinaryPath = () => (app.isPackaged ? findBundledHelmdBinary(appRoot()) : undefined);

async function installCliFromMenu(): Promise<void> {
  const result = await installCliInPath({ binaryPath: cliBinaryPath() });
  diag.info("app", "cli interactive install", {
    installed: result.installed,
    inSystemPath: result.inSystemPath,
    installedPath: result.installedPath,
    conflictPath: result.conflictPath,
  });
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow;
  const opts: Electron.MessageBoxOptions = result.inSystemPath
    ? {
        type: "info",
        title: "Helm CLI Installed",
        message: "Shell command 'helm' installed in PATH",
        detail: `Linked at ${result.installedPath}. Open a new terminal and run 'helm --help' or 'helm hub login'.`,
      }
    : {
        type: result.conflictPath ? "warning" : "info",
        title: "Helm CLI",
        message: result.installed ? "Linked 'helm' in user PATH" : "Could not install 'helm' in /usr/local/bin",
        detail: result.detail ?? "Check permissions for /usr/local/bin.",
      };
  if (parent && !parent.isDestroyed()) await dialog.showMessageBox(parent, opts);
  else await dialog.showMessageBox(opts);
}

/** macOS application menu: the standard items, with Quit routed through the quit guard. */
function macAppMenu(): Electron.MenuItemConstructorOptions {
  return {
    label: app.name,
    submenu: [
      { role: "about" },
      { type: "separator" },
      {
        label: "Install 'helm' Command in PATH…",
        click: () => { void installCliFromMenu(); },
      },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      {
        label: "Warn Before Quitting (\u2318Q)",
        type: "checkbox",
        checked: quitGuard?.isEnabled() ?? true,
        click: (item) => quitGuard?.setEnabled(item.checked),
      },
      { type: "separator" },
      {
        label: `Quit ${app.name}`,
        accelerator: "CommandOrControl+Q",
        click: (_item, win, event) => handleQuitShortcut(event, win),
      },
    ],
  };
}

function buildMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [macAppMenu()] : []),
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        ...(DEV_SERVER_URL || !app.isPackaged ? [{ role: "toggleDevTools" as const }, { type: "separator" as const }] : []),
        { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" },
        { type: "separator" },
        { label: "Ask Helm…", click: () => { void screenPointManager?.start(); } },
      ],
    },
    // No `Close` (⌘W) accelerator: the shell owns ⌘W (close the active Browser tab, else hide the window on macOS).
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        ...(process.platform === "darwin"
          ? [{ role: "zoom" as const }, { type: "separator" as const }, { role: "front" as const }]
          : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

type ShellIpcEvent = IpcMainInvokeEvent | Electron.IpcMainEvent;

/** Only a shell window's own frame (the main window or a pop-out) may call the bridge. */
function fromShell(event: ShellIpcEvent): boolean {
  if (!!mainWindow && event.sender === mainWindow.webContents) return true;
  for (const win of shellWindows) {
    if (!win.isDestroyed() && event.sender === win.webContents) return true;
  }
  return false;
}

/** The main window's shell: app-wide singletons (pod bridge, Web App list, global hotkeys, badges, deep links). */
function isMainShell(event: ShellIpcEvent): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromShell(event)) throw new Error("Unauthorized IPC sender");
    return fn(...(args as A));
  });
}

/** Like `handle`, with the calling shell's webContents (sender-scoped browser calls: bounds, menus, dialogs). */
function handleFrom<A extends unknown[], R>(channel: string, fn: (sender: Electron.WebContents, ...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromShell(event)) throw new Error("Unauthorized IPC sender");
    return fn(event.sender, ...(args as A));
  });
}

/**
 * Main-window-only singletons. A pop-out gets `fromPopout()` (a harmless no-op answer) when given, else an error:
 * its shell never owns the pod bridge, the Web App list or global hotkeys.
 */
function handleMain<A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>, fromPopout?: () => R) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromShell(event)) throw new Error("Unauthorized IPC sender");
    if (!isMainShell(event)) {
      if (fromPopout) return fromPopout();
      throw new Error("Only Helm's main window can do this.");
    }
    return fn(...(args as A));
  });
}

/** The shell window an IPC came from (window controls act on their own window). */
const senderWindow = (sender: Electron.WebContents): BrowserWindow | undefined => {
  const win = BrowserWindow.fromWebContents(sender) ?? mainWindow;
  return win && !win.isDestroyed() ? win : undefined;
};

const browser = () => {
  if (!browserManager) throw new Error("The browser is not ready yet.");
  return browserManager;
};

const dictation = () => {
  if (!dictationManager) throw new Error("Dictation is not ready yet.");
  return dictationManager;
};

const permissions = () => {
  if (!permissionsManager) throw new Error("Permissions manager is not ready yet.");
  return permissionsManager;
};

const clips = () => {
  if (!clipsManager) throw new Error("Clips manager is not ready yet.");
  return clipsManager;
};

const pointAsk = () => {
  if (!screenPointManager) throw new Error("Point & Ask is not ready yet.");
  return screenPointManager;
};

/** Snapshot current Chromium/Electron process RAM mapped to Helm tabs, shells, overlays, extensions & HUDs. */
function captureMemorySnapshot() {
  const extNames = browserManager?.loadedExtensionsById() ?? new Map<string, string>();
  const descriptors: WebContentsProcessInfo[] = [];
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    let pid = 0;
    try { pid = wc.getOSProcessId(); } catch { continue; }
    if (!pid) continue;
    if (mainWindow && !mainWindow.isDestroyed() && wc === mainWindow.webContents) {
      descriptors.push({ pid, kind: "shell", label: "Helm shell (main)", redactedLabel: "Helm shell (main)" });
      continue;
    }
    if (shellWebContentsIds.has(wc.id)) {
      const pop = BrowserWindow.fromWebContents(wc);
      const title = pop && !pop.isDestroyed() ? pop.getTitle().trim() : "";
      descriptors.push({
        pid,
        kind: "shell",
        label: title ? `Helm shell (${title})` : "Helm shell (pop-out)",
        redactedLabel: "Helm shell (pop-out)",
      });
      continue;
    }
    const owned = browserManager?.describeWebContents(wc);
    if (owned) {
      if (owned.kind === "tab") {
        const suffix = owned.visible ? "" : " (background)";
        const redacted = owned.appId ? `Web App (${owned.host ?? "site"})${suffix}` : `${owned.host ?? "tab"}${suffix}`;
        descriptors.push({ pid, kind: "tab", label: `${owned.label}${suffix}`, redactedLabel: redacted });
      } else {
        descriptors.push({ pid, kind: "overlay", label: owned.label, redactedLabel: owned.label });
      }
      continue;
    }
    let url = "";
    try { url = wc.getURL(); } catch { /* ignore */ }
    if (url.startsWith("chrome-extension://")) {
      const extId = hostSummary(url);
      const extName = extNames.get(extId);
      const label = extName ? `Extension (${extName})` : "Extension";
      descriptors.push({ pid, kind: "extension", label, redactedLabel: label });
    } else if (url.startsWith("data:text/html")) {
      descriptors.push({ pid, kind: "hud", label: "Floating HUD / panel", redactedLabel: "Floating HUD / panel" });
    } else {
      const host = url ? hostSummary(url) : "renderer";
      descriptors.push({ pid, kind: "renderer", label: host, redactedLabel: host });
    }
  }
  return collectProcessMemory({
    metrics: app.getAppMetrics(),
    webContents: descriptors,
    tabCounts: browserManager?.tabCounts() ?? { live: 0, frozen: 0, sleeping: 0 },
  });
}

function registerIpc(): void {
  // A pop-out never takes the main window's buffered deep links.
  handleMain(IPC.deepLinkTake, () => deepLinks.take(), () => []);
  // Window controls act on the window whose shell asked (a pop-out's own minimize / maximize / close).
  handleFrom(IPC.windowMinimize, (sender) => { senderWindow(sender)?.minimize(); });
  handleFrom(IPC.windowToggleMaximize, (sender) => {
    const win = senderWindow(sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handleFrom(IPC.windowClose, (sender) => { senderWindow(sender)?.close(); });
  handleFrom(IPC.showMenu, (sender, input: DesktopMenuInput) => {
    const window = senderWindow(sender);
    return window ? popUpMenu(window, input) : null;
  });
  handleFrom(IPC.windowIsFullScreen, (sender) => Boolean(senderWindow(sender)?.isFullScreen()));
  ipcMain.on(IPC.appBadge, (event, count) => {
    if (!isMainShell(event)) return;
    const n = Math.max(0, Math.floor(Number(count) || 0));
    try { app.setBadgeCount(n); } catch { /* unsupported platform */ }
  });
  handle(IPC.externalUrl, async (url: unknown, open: unknown) => {
    const valid = validExternalUrl(url);
    if (open === true) await shell.openExternal(valid);
  });

  registerTelemetryIpc(handle, telemetry);

  handle(IPC.podsRead, () => readSharedPodConfig());
  handle(IPC.podsWrite, (configJson: unknown) => {
    if (typeof configJson !== "string") throw new Error("Invalid pod config.");
    writeSharedPodConfig(configJson);
  });

  const seen = async (status: Promise<LocalPodStatus>) => {
    const now = await status;
    if (helmdRunning !== now.running) { helmdRunning = now.running; ardiaTray?.refresh(); }
    return now;
  };
  handle(IPC.localPodStatus, () => seen(sidecar.status()));
  handle(IPC.localPodEnsure, () => seen(sidecar.ensure()));
  handle(IPC.localPodStop, () => sidecar.stop());
  handle(IPC.localPodForceRestart, () => sidecar.forceRestart());

  handle(IPC.cliStatus, () => getCliInstallStatus({ binaryPath: cliBinaryPath() }));
  handle(IPC.cliInstall, () => installCliInPath({ binaryPath: cliBinaryPath() }));

  const updaterHost = () => ({
    version: app.getVersion(), isPackaged: app.isPackaged && !process.env.HELM_TRIAL, execPath: process.execPath,
    emit: (progress: unknown) => broadcastToShells(EVENTS.updateProgress, progress),
    exit: () => { quitting = true; void shutdown().finally(() => app.exit(0)); },
    holdQuit: () => updateQuitHold.hold(),
  });
  handle(IPC.clientInfo, () => getClientInfo(updaterHost()));
  handle(IPC.applyUpdate, (input: ApplyInput) => applySelfUpdate(updaterHost(), input));

  handleFrom(IPC.browserList, (sender) => {
    const list = browser().list();
    if (mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents) {
      incomingWebUrls.flush();
    }
    return list;
  });
  handle(IPC.browserOpen, (input: Parameters<BrowserManager["openTab"]>[0]) => browser().openTab(input ?? {}));
  handle(IPC.browserOpenUrl, async (url: unknown, opts?: unknown) => {
    const raw = typeof url === "string" ? url.trim() : "";
    const ext = externalAppUrl(raw);
    if (ext) {
      await shell.openExternal(ext.url);
      diag.info("browser", "external app scheme opened", { scheme: ext.scheme });
      return;
    }
    const converted = convertSlackDeepLink(raw);
    const valid = converted ? validExternalUrl(converted) : validExternalUrl(raw);
    const background = Boolean(opts && typeof opts === "object" && (opts as { background?: unknown }).background === true);
    browser().openUrl(converted ? raw : valid, { background });
  });
  handle(IPC.browserClose, (tabId: number) => browser().closeTab(Number(tabId)));
  handle(IPC.browserUpdate, (input: Parameters<BrowserManager["updateTab"]>[0]) => browser().updateTab(input));
  handle(IPC.browserNavigate, (input: Parameters<BrowserManager["navigateTab"]>[0]) => browser().navigateTab(input));
  handleFrom(IPC.browserCaptureSnapshot, (sender, tabId: unknown) => (
    Number.isInteger(tabId) && browserManager ? browserManager.captureTabSnapshot(Number(tabId), sender) : null
  ));
  handle(IPC.browserDevTools, (tabId: number) => browser().openDevTools(Number(tabId)));
  // The pod bridge belongs to the main window's connection; a pop-out sees the live status.
  handleMain(IPC.browserConnect, (input: { origin: string; token?: string }) => {
    podBridgeInput = input;
    browser();
    // The person chose another computer's pod in this window, which Ardia's pages cannot follow.
    if (ardiaMode() && !shellOnOwnPod()) setArdiaMode(false);
    syncPodBridge();
    return browser().bridge.status;
  }, () => browser().bridge.status);
  handleMain(IPC.browserDisconnect, () => { podBridgeInput = undefined; browser().disconnectPodBridge(); }, () => undefined);
  // Bounds / focus / menus are per window: each shell lays out and focuses only the tabs it hosts.
  ipcMain.on(IPC.browserBounds, (event, bounds) => {
    if (fromShell(event) && bounds && typeof bounds === "object") browserManager?.setBounds(bounds, event.sender);
  });
  ipcMain.on(IPC.browserFocusTab, (event, tabId) => {
    if (fromShell(event) && Number.isInteger(tabId)) browserManager?.focusTab(Number(tabId), event.sender);
  });
  ipcMain.on(IPC.browserFocusShell, (event) => {
    if (fromShell(event)) browserManager?.focusShellForSender(event.sender);
  });
  ipcMain.on(IPC.browserSetApps, (event, apps) => {
    if (isMainShell(event) && Array.isArray(apps)) browserManager?.setWebApps(apps);
  });
  handle(IPC.browserPopOut, (appId: string) => browser().popOutApp(String(appId)));
  handle(IPC.browserDockBack, (appId: string) => browser().dockApp(String(appId)));
  const popoutKey = (raw: unknown) => {
    const key = parsePopoutKey(typeof raw === "string" ? raw : undefined)?.key;
    if (!key) throw new Error("Unknown pop-out target.");
    return key;
  };
  handle(IPC.popoutOpen, (key: unknown) => browser().popOutTarget(popoutKey(key)));
  handle(IPC.popoutDock, (key: unknown) => browser().dockTarget(popoutKey(key)));
  handle(IPC.popoutList, () => browserManager?.listPopouts() ?? []);
  ipcMain.on(IPC.tabNotification, (event, payload) => {
    if (payload && typeof payload === "object") browserManager?.handleTabNotification(event.sender, payload);
  });
  ipcMain.on(IPC.tabFocusQuery, (event) => {
    // Synchronous: always answer, or the asking page's preload would block.
    try {
      event.returnValue = browserManager ? browserManager.tabFocusForPage(event.sender) : true;
    } catch {
      event.returnValue = true;
    }
  });
  ipcMain.on(IPC.tabBadge, (event, payload) => {
    if (payload && typeof payload === "object") browserManager?.handleTabBadge(event.sender, payload);
  });
  // Back / Forward: a page's ⌘← / Alt+← / mouse thumb button (its preload → that page's history), or the shell's mouse
  // button / media key (contextual: the page on screen, else the app stack).
  ipcMain.on(IPC.tabNavHistory, (event, payload) => {
    if (payload && typeof payload === "object") browserManager?.handleTabNavHistory(event.sender, payload);
  });
  ipcMain.on(IPC.navHistoryInput, (event, payload: { direction?: unknown; source?: unknown } | undefined) => {
    if (!fromShell(event) || !payload || typeof payload !== "object") return;
    const direction = payload.direction === "back" || payload.direction === "forward" ? payload.direction : undefined;
    const source = NAV_COMMAND_SOURCES.includes(payload.source as NavCommandSource) ? payload.source as NavCommandSource : undefined;
    if (direction && source) browserManager?.handleHistoryCommand(direction, source, { scope: "auto", sender: event.sender });
  });
  ipcMain.on(IPC.navShortcutsSet, (event, accelerators: unknown) => {
    if (isMainShell(event) && Array.isArray(accelerators)) {
      browserManager?.setCustomNavShortcuts(accelerators.filter((item): item is string => typeof item === "string"));
    }
  });

  handle(IPC.browserFind, (input: Parameters<BrowserManager["findInPage"]>[0]) => browser().findInPage(input));
  handle(IPC.browserStopFind, (tabId: number) => browser().stopFindInPage(Number(tabId)));
  handle(IPC.browserSetZoom, (input: Parameters<BrowserManager["setZoom"]>[0]) => browser().setZoom(input));
  handle(IPC.browserToggleMute, (tabId: number) => browser().toggleMute(Number(tabId)));
  handle(IPC.browserDuplicateTab, (tabId: number) => browser().duplicateTab(Number(tabId)));
  handle(IPC.browserReopenTab, () => browser().reopenClosedTab());
  handle(IPC.browserCloseOthers, (tabId: number) => browser().closeOtherTabs(Number(tabId)));
  handle(IPC.browserCloseRight, (tabId: number) => browser().closeTabsToRight(Number(tabId)));
  handle(IPC.browserSleepTab, async (tabId: number) => ({ slept: await browser().sleepTabAsync(Number(tabId), { force: true }) }));
  handle(IPC.browserSleepIdleTabs, () => browser().sleepIdleTabsAsync({ forceAllEligible: true }));
  handle(IPC.browserWrangleIdleTabs, () => browser().wrangleIdleTabs());
  handle(IPC.browserClosedTabsList, (input?: { query?: string; limit?: number }) => browser().listClosedTabs(input));
  handle(IPC.browserClosedTabsRestore, (id: string) => browser().restoreClosedTab(String(id)));
  handle(IPC.browserClosedTabsRemove, (id: string) => browser().removeClosedTab(String(id)));
  handle(IPC.browserClosedTabsClear, () => browser().clearClosedTabs());
  handle(IPC.browserPrint, (tabId: number) => browser().printTab(Number(tabId)));
  handle(IPC.browserTabMeta, () => browser().getTabMeta());
  handle(IPC.browserSlackSession, () => browser().extractSlackSession());
  handle(IPC.browserBookmarksList, () => browser().listBookmarks());
  handle(IPC.browserBookmarksToggle, (input: Parameters<BrowserManager["toggleBookmark"]>[0]) => browser().toggleBookmark(input));
  handle(IPC.browserBookmarksUpdate, (input: Parameters<BrowserManager["updateBookmark"]>[0]) => browser().updateBookmark(input));
  handle(IPC.browserBookmarksRemove, (idOrUrl: string) => browser().removeBookmark(String(idOrUrl)));
  handle(IPC.browserHistoryList, (input?: { query?: string; limit?: number }) => browser().listHistory(input));
  handle(IPC.browserHistoryDelete, (url: string) => browser().deleteHistory(String(url)));
  handle(IPC.browserHistoryClear, () => browser().clearHistory());
  handle(IPC.browserDownloadsList, () => browser().listDownloads());
  handle(IPC.browserDownloadsAction, (input: Parameters<BrowserManager["downloadAction"]>[0]) => browser().downloadAction(input));
  handle(IPC.browserPrefsGet, () => browser().getPrefs());
  handle(IPC.browserPrefsSet, (patch: Parameters<BrowserManager["setPrefs"]>[0]) => browser().setPrefs(patch));
  handle(IPC.browserGetDefaultStatus, () => getDefaultBrowserStatus(defaultBrowserDeps()));
  handle(IPC.browserSetDefault, async () => {
    const res = await setAsDefaultBrowser(defaultBrowserDeps());
    diag.info("app", "default browser request", { platform: res.platform, isDefault: res.isDefault, openedOsSettings: !!res.openedOsSettings });
    return res;
  });
  handle(IPC.browserOpenDefaultSettings, () => openDefaultBrowserOsSettings(defaultBrowserDeps()));
  handle(IPC.browserExtensionsList, (tabId?: number) => browser().listExtensions(tabId));
  handleFrom(IPC.browserExtensionsLoadUnpacked, (sender) => browser().loadUnpackedExtension(sender));
  handle(IPC.browserExtensionsSetEnabled, (input: { id: string; enabled: boolean }) => browser().setExtensionEnabled(input));
  handle(IPC.browserExtensionsRemove, (id: string) => browser().removeExtension(String(id)));
  handleFrom(IPC.browserExtensionsOpenPopup, (sender, input: Parameters<BrowserManager["openExtensionPopup"]>[0]) => browser().openExtensionPopup(input, sender));
  handle(IPC.browserExtensionsOpenOptions, (input: { id: string; page?: string }) => browser().openExtensionOptions(input));
  handleFrom(IPC.browserExtensionsOpenMenu, (sender, input: Parameters<BrowserManager["openExtensionMenu"]>[0]) => browser().openExtensionMenu(input, sender));
  ipcMain.on(IPC.browserOverlay, (event, input) => {
    if (fromShell(event) && input && typeof input === "object") browserManager?.setOverlay(input, event.sender);
  });
  ipcMain.on(IPC.browserTabContextMenu, (event, input) => {
    if (fromShell(event) && input && typeof input === "object" && Number.isInteger(input.tabId)) browserManager?.showTabContextMenu(input, event.sender);
  });
  // Sent by an overlay page (not the shell): BrowserManager only accepts it from its own overlay views.
  ipcMain.on(IPC.overlayAction, (event, action) => {
    browserManager?.handleOverlayAction(event.sender, action);
  });

  handleMain(IPC.dictationConfigureShortcut, (input: Parameters<DictationManager["configureShortcut"]>[0]) => dictation().configureShortcut(input));
  ipcMain.on(IPC.dictationUpdateHud, (event, state) => {
    if (isMainShell(event) && state && typeof state === "object") dictationManager?.updateHud(state);
  });
  handle(IPC.dictationStartSpool, (input: Parameters<DictationManager["startSpool"]>[0]) => dictation().startSpool(input));
  handle(IPC.dictationAppendChunk, (input: Parameters<DictationManager["appendSpoolChunk"]>[0]) => dictation().appendSpoolChunk(input));
  handle(IPC.dictationFinishSpool, (input: Parameters<DictationManager["finishSpool"]>[0]) => dictation().finishSpool(input));
  handle(IPC.dictationMarkSpool, (input: Parameters<DictationManager["markSpool"]>[0]) => dictation().markSpool(input));
  handle(IPC.dictationListSpools, () => dictation().listSpools());
  handle(IPC.dictationReadSpool, (id: string) => dictation().readSpoolAudio(String(id)));
  handle(IPC.dictationDeleteSpool, (id: string) => dictation().deleteSpool(String(id)));
  handle(IPC.dictationInsertText, (input: Parameters<DictationManager["insertText"]>[0]) => dictation().insertText(input));
  handle(IPC.dictationPermissions, () => dictation().getPermissions());
  handle(IPC.dictationRequestPermission, (kind: "microphone" | "accessibility") => dictation().requestPermission(kind));
  // Sent by the Dictation Pill page (not the shell): DictationManager only accepts it from its own HUD window.
  ipcMain.on(IPC.dictationHudAction, (event, action) => {
    dictationManager?.handleHudAction(event.sender, action);
  });

  handle(IPC.permissionsSnapshot, () => permissions().snapshot());
  handle(IPC.permissionsRequestOs, (kind: Parameters<PermissionsManager["requestOsPermission"]>[0]) => permissions().requestOsPermission(kind));
  handle(IPC.permissionsOpenOsSettings, (kind: Parameters<PermissionsManager["openOsPermissionSettings"]>[0]) => permissions().openOsPermissionSettings(kind));
  handle(IPC.permissionsSetSiteRule, (input: { origin: string; capability: Parameters<PermissionsManager["setSiteRule"]>[1]; decision: Parameters<PermissionsManager["setSiteRule"]>[2] }) =>
    permissions().setSiteRule(input.origin, input.capability, input.decision));
  handle(IPC.permissionsResetSite, (origin: string) => permissions().resetSite(String(origin)));
  handle(IPC.permissionsClearAllSites, () => permissions().clearAllSites());
  handle(IPC.permissionsClearActivity, () => permissions().clearActivity());

  handle(IPC.clipsListSources, () => clips().listSources());
  handle(IPC.clipsStartSpool, (input: Parameters<ClipsManager["startSpool"]>[0]) => clips().startSpool(input));
  handle(IPC.clipsAppendChunk, (input: Parameters<ClipsManager["appendChunk"]>[0]) => clips().appendChunk(input));
  handle(IPC.clipsSaveThumbnail, (input: Parameters<ClipsManager["saveThumbnail"]>[0]) => clips().saveThumbnail(input));
  handle(IPC.clipsFinishSpool, (input: Parameters<ClipsManager["finishSpool"]>[0]) => clips().finishSpool(input));
  handle(IPC.clipsMarkSpool, (input: Parameters<ClipsManager["markSpool"]>[0]) => clips().markSpool(input));
  handle(IPC.clipsListSpools, () => clips().listSpools());
  handle(IPC.clipsUploadSpool, (input: Parameters<ClipsManager["uploadSpoolToPod"]>[0]) => clips().uploadSpoolToPod(input));
  handle(IPC.clipsDeleteSpool, (id: string) => clips().deleteSpool(String(id)));
  handle(IPC.clipsExport, (input: Parameters<ClipsManager["exportClip"]>[0]) => clips().exportClip(input));
  ipcMain.on(IPC.clipsUpdateHud, (event, state) => {
    if (fromShell(event) && state && typeof state === "object") clipsManager?.updateHud(state);
  });
  handle(IPC.diagnosticsBundle, () => buildDesktopDiagnostics({
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron ?? "unknown",
    chromeVersion: process.versions.chrome,
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    osPermissions: (() => { try { return permissionsManager?.getOsPermissions() ?? null; } catch { return null; } })(),
    memory: (() => { try { return redactMemorySnapshot(captureMemorySnapshot()); } catch { return null; } })(),
  }));
  handle(IPC.diagnosticsMemory, () => captureMemorySnapshot());
  handle(IPC.diagnosticsOpenLogs, async () => {
    const dir = diagnosticsLogDir();
    if (!dir) return { ok: false, error: "Diagnostic logs are not ready yet." };
    const error = await shell.openPath(dir);
    if (error) diag.warn("app", "could not open logs folder", { error });
    return error ? { ok: false, error } : { ok: true };
  });
  handle(IPC.cloudFolderOpen, async (input?: { path?: string }) => {
    const raw = input?.path?.trim() || join(homedir(), "Helm", "Cloud");
    const target = resolve(raw);
    try {
      mkdirSync(target, { recursive: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      diag.warn("app", "could not create cloud folder", { error: msg });
      return { ok: false, path: target, error: msg };
    }
    const error = await shell.openPath(target);
    if (error) diag.warn("app", "could not open cloud folder", { error });
    return error ? { ok: false, path: target, error } : { ok: true, path: target };
  });

  handle(IPC.clipsShowBubble, (input: Parameters<ClipsManager["showCameraBubble"]>[0]) => clips().showCameraBubble(input));
  ipcMain.on(IPC.clipsBubbleFrame, (event, frame) => {
    if (fromShell(event)) clipsManager?.pushCameraBubbleFrame(frame);
  });
  ipcMain.on(IPC.clipsHideBubble, (event) => {
    if (fromShell(event)) clipsManager?.hideCameraBubble();
  });

  handle(IPC.ardiaStatus, () => ardiaStatus());
  handle(IPC.ardiaAdd, async () => {
    if (!ardia) throw new Error("Helm is still starting.");
    if (!shellOnOwnPod()) throw new Error("This window is connected to a pod on another computer. Ardia uses the one here: choose this computer in Pod connection, then add Helm again.");
    if (!(await pagesServed())) throw new Error("Helm's engine on this computer can't show Helm in a browser yet. Quit and open Helm again. If you run helmd yourself, update it.");
    ardia.add();
    diag.info("app", "helm added to Ardia");
    startAppLink();
    ardiaChanged();
    return ardiaStatus();
  });
  handle(IPC.ardiaRemove, () => {
    setArdiaMode(false);
    ardia?.remove();
    startAppLink();
    ardiaChanged();
    return ardiaStatus();
  });
  handle(IPC.ardiaSetMode, (on: unknown) => { requireOwnPod(on === true); setArdiaMode(on === true); return ardiaStatus(); });
  handle(IPC.ardiaOpen, () => openArdia());
  ipcMain.on(IPC.ardiaAnswer, (event, answer: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown }) => {
    if (!isMainShell(event) || !answer || typeof answer.id !== "string") return;
    shellCalls.get(answer.id)?.({ ok: answer.ok === true, result: answer.result, ...(typeof answer.error === "string" && { error: answer.error }) });
  });

  handleMain(IPC.pointAskConfigure, (input: Parameters<ScreenPointManager["configure"]>[0]) => pointAsk().configure(input));
  handle(IPC.pointAskStart, () => pointAsk().start());
  ipcMain.on(IPC.pointAskUpdate, (event, input) => {
    if (fromShell(event)) screenPointManager?.handleUpdate(input);
  });
  // Sent by the Point overlay / popover pages (not the shell): the manager only accepts its own windows.
  ipcMain.handle(IPC.screenPointInvoke, (event, payload) => screenPointManager?.handleInvoke(event.sender, payload));
}

let quitting = false;
const updateQuitHold = createQuitHold({ quitting: () => quitting, quit: () => app.quit() });
let shutdownPromise: Promise<void> | undefined;

function disposeManagers(): void {
  appLink?.stop();
  clearInterval(helmdWatch);
  helmdWatch = undefined;
  appLink = undefined;
  ardiaTray?.destroy();
  ardiaTray = undefined;
  screenPointManager?.dispose();
  screenPointManager = undefined;
  clipsManager?.dispose();
  clipsManager = undefined;
  dictationManager?.dispose();
  dictationManager = undefined;
  browserManager?.dispose();
  browserManager = undefined;
}

/** Stop the app-managed helmd (never an external one) and close every tab. */
function shutdown(): Promise<void> {
  shutdownPromise ??= (async () => {
    // Save size / position first: the updater path ends in `app.exit()`, which skips window `close` events.
    for (const persistence of popoutWindowStates.values()) persistence.dispose();
    popoutWindowStates.clear();
    windowState?.dispose();
    windowState = undefined;
    quitGuard?.dispose();
    disposeManagers();
    await sidecar.shutdownManaged().catch(() => {});
    await flushMainSentry();
  })();
  return shutdownPromise;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (!mainWindow) return;
    if (!ardiaMode()) showMainWindow();
    if (!openDeepLink(deepLinkFromArgv(argv), "second-instance")) {
      const webUrl = webUrlFromArgv(argv);
      if (webUrl) incomingWebUrls.push(webUrl);
      else if (ardiaMode()) void openArdiaOrWindow();
    }
  });

  // Before any link is looked at: whether Ardia is the interface decides where a link goes.
  try {
    ardia = new ArdiaSetup({ userData: app.getPath("userData"), pluginSource: pluginSource(), pageUrl, home: homedir() });
  } catch (error) {
    diag.warn("app", "could not check Helm in Ardia", { error: error instanceof Error ? error.message : String(error) });
  }

  // Cold start with a link on the command line (Linux / Windows `helm://...` or `https://...`).
  if (!openDeepLink(deepLinkFromArgv(process.argv), "argv")) {
    const webUrl = webUrlFromArgv(process.argv);
    if (webUrl) incomingWebUrls.push(webUrl);
  }

  app.on("open-url", (event, url) => {
    if (normalizeDeepLink(url)) {
      event.preventDefault();
      openDeepLink(url, "open-url");
      return;
    }
    if (normalizeIncomingWebUrl(url)) {
      event.preventDefault();
      incomingWebUrls.push(url);
      return;
    }
    if (!/^slack:\/\//i.test(url)) return;
    event.preventDefault();
    if (!browserManager?.routeUrl(url, { background: false })) {
      showMainWindow();
    }
  });

  // macOS: clicking Helm's Dock icon brings the hidden window back with its tabs and helmd intact.
  // Never steal focus back to `mainWindow` while a pop-out focus (e.g. clicking a Slack notification) is in flight.
  app.on("activate", () => {
    if (browserManager?.reassertPendingPopoutFocus()) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (ardiaMode() && !mainWindow.isVisible()) { void openArdiaOrWindow(); return; }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.on("before-quit", (event) => {
    windowState?.flush();
    for (const persistence of popoutWindowStates.values()) persistence.flush();
    if (quitting) return;
    event.preventDefault();
    if (updateQuitHold.postpone()) {
      diag.info("app", "quit waits for the update being installed");
      return;
    }
    quitting = true;
    diag.info("app", "quitting", { uptimeMs: Math.round(process.uptime() * 1000) });
    void shutdown().finally(() => app.quit());
  });

  app.on("window-all-closed", () => app.quit());

  app.on("child-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    diag.error("app", "child process gone", { type: details.type, reason: details.reason, exitCode: details.exitCode, name: details.name, serviceName: details.serviceName });
  });
  app.on("render-process-gone", (_event, contents, details) => {
    if (shellWebContentsIds.has(contents.id)) return; // logged by the shell window
    diag.warn("browser", "tab render process gone", { reason: details.reason, exitCode: details.exitCode, url: urlSummary(contents.getURL()) });
  });

  void app.whenReady().then(() => {
    // Scrub Electron/Helm tokens from the global fallback UA so OAuth popups, workers & subframes present a clean Chrome UA.
    // Keep the native UA: Google's sign-in pages get it (see `attachSignInIdentity` in browser-core).
    const nativeUserAgent = app.userAgentFallback;
    app.userAgentFallback = scrubUserAgent(nativeUserAgent);
    try { initDiagnostics(app.getPath("userData")); } catch { /* memory-only diagnostics */ }
    diag.info("app", "Helm Desktop launched", {
      version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch, osRelease: release(),
      electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
    });
    quitGuard = createQuitGuard<Electron.BaseWindow>({
      userDataDir: app.getPath("userData"),
      appRoot: appRoot(),
      onQuit: () => app.quit(),
      fallbackWindows: () => [BrowserWindow.getFocusedWindow(), mainWindow],
    });
    buildMenu();
    registerIpc();
    // A trial copy (electron/trial.ts) leaves the `helm` command to the installed app.
    if (app.isPackaged && !process.env.HELM_TRIAL) {
      try {
        const cliRes = ensureCliInPathAuto({ binaryPath: findBundledHelmdBinary(appRoot()) });
        diag.info("app", "auto-linked bundled cli", {
          installed: cliRes.installed,
          inSystemPath: cliRes.inSystemPath,
          linkedPaths: cliRes.linkedPaths,
          conflictPath: cliRes.conflictPath,
        });
      } catch (error) {
        diag.warn("app", "could not auto-link bundled cli", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    try {
      if (registerHelmProtocol(app)) diag.info("app", "registered helm:// protocol handler");
    } catch (error) {
      diag.warn("app", "could not register helm:// protocol handler", { error: error instanceof Error ? error.message : String(error) });
    }
    try {
      const kept = ardia?.keepCurrent();
      if (kept && kept !== "off") diag.info("app", "ardia plugin", { state: kept, mode: ardiaMode() });
    } catch (error) {
      diag.warn("app", "could not update Helm in Ardia", { error: error instanceof Error ? error.message : String(error) });
    }
    mainWindow = createWindow();
    if (ardiaMode()) hideMainWindow();
    applyArdiaMode();
    // Ardia was deleted while Helm was closed: without the window only the menu bar item would show.
    void hasArdia(homedir()).then((found) => { if (!found && ardiaMode()) showMainWindow(); });
    startAppLink();
    rewriteShellOrigin();
    permissionsManager = new PermissionsManager(app.getPath("userData"), () => mainWindow, {
      onChanged: (snapshot) => broadcastToShells(EVENTS.permissionsChanged, snapshot),
      onOsBlocked: (entry) => broadcastToShells(EVENTS.permissionsOsBlocked, entry),
      onSendTestNotification: () => {
        browserManager?.sendTestNotification();
      },
      resolveWindowForContents: (contents) => browserManager?.hostWindowForWebContents(contents),
    });
    // Allow Helm's own shell frames (main and pop-outs) mic/camera/screen for Dictation & Clips (subject to OS permissions).
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
      if (shellWebContentsIds.has(contents.id)) {
        callback(permission === "media" || permission === "display-capture" || permission === "clipboard-read" || permission === "clipboard-sanitized-write");
        return;
      }
      callback(false);
    });
    browserManager = new BrowserManager(mainWindow, {
      version: app.getVersion(),
      loopbackToken: () => readOwnerToken(),
      tabPreloadPath: join(appRoot(), "dist-electron/tab-preload.cjs"),
      overlayPreloadPath: join(appRoot(), "dist-electron/overlay-preload.cjs"),
      appRoot: appRoot(),
      permissions: permissionsManager,
      nativeUserAgent,
      onPointAsk: () => { void screenPointManager?.start(); },
      onQuitShortcut: handleQuitShortcut,
      createPopoutWindow,
    });
    dictationManager = new DictationManager(mainWindow, {
      activeBrowserContents: () => browserManager?.visibleContents(),
      appRoot: appRoot(),
      hudPreloadPath: join(appRoot(), "dist-electron/dictation-hud-preload.cjs"),
    });
    clipsManager = new ClipsManager(app.getPath("userData"), () => mainWindow, {
      appRoot: appRoot(),
      getClipsWindow: () => browserManager?.windowForSection("clips") ?? mainWindow,
      focusClipsWindow: () => browserManager?.focusSectionWindow("clips") ?? mainWindow,
    });
    screenPointManager = new ScreenPointManager({
      mainWindow: () => mainWindow,
      focusAgentsWindow: () => browserManager?.focusSectionWindow("agents"),
      showThread: (threadId) => { if (!ardiaMode()) return false; void showChatInArdia(threadId); return true; },
      surfaces: () => browserManager?.pointSurfaces() ?? [],
      isShellWindow: (win) => shellWindows.has(win),
      preloadPath: join(appRoot(), "dist-electron/screen-point-preload.cjs"),
      appRoot: appRoot(),
    });
    if (process.platform === "darwin") {
      try {
        app.dock?.setMenu(Menu.buildFromTemplate([{ label: "Ask Helm…", click: () => { void screenPointManager?.start(); } }]));
      } catch { /* ignore */ }
    }
    const win = mainWindow;
    // Mouse Back / Forward thumb buttons and media keys arrive as `app-command` on Windows and Linux; macOS sends
    // three-finger "Swipe between pages" as `swipe`. Contextual: the Browser / Web App page on screen steps its own
    // history (no-op at its end); with no page on screen the app stack steps.
    win.on("app-command", (_event, command) => {
      const direction = navAppCommand(command);
      if (direction) browserManager?.handleHistoryCommand(direction, "app-command", { scope: "auto" });
    });
    win.on("swipe", (_event, swipe) => {
      const direction = navSwipe(swipe);
      if (direction) browserManager?.handleHistoryCommand(direction, "swipe", { scope: "auto" });
    });
    win.on("close", (event) => {
      // macOS: closing the window hides it (Dock reopens it); ⌘Q / Quit still shuts helmd down via before-quit.
      // In Ardia mode the window is only a visitor on every platform.
      if ((process.platform === "darwin" || ardiaMode()) && !quitting) {
        event.preventDefault();
        if (ardiaMode()) { hideMainWindow(); ardiaChanged(); } else win.hide();
        return;
      }
      disposeManagers();
    });
    mainWindow.on("closed", () => { mainWindow = undefined; });
  });
}
