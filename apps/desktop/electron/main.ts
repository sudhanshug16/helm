/**
 * Helm Desktop (Electron main process). Helm's interface lives in the Ardia browser; this app keeps what a web page
 * can't do: it runs `helmd`, holds the hotkeys (dictation, Ask Helm), and answers Helm's pages in Ardia.
 *
 * It has a menu bar item, the setup window, which opens while something is missing, and a panel to record a clip. A page
 * that is never shown (`src/background.ts`) records and talks to helmd for the hotkeys.
 */
import { flushMainSentry, initMainSentry } from "./sentry";
import type { AppUpdate, DesktopArdiaStatus, UpdateCheck } from "../src/lib/desktop-bridge";
import type { NewsItem } from "../src/lib/attention";
import { placeUrl, type HelmPlace } from "../src/lib/places-url";
import type { SearchTarget } from "../src/lib/search-list";
import type { SetupAction } from "../src/lib/setup-state";
import { hasModifier, isSingleModifierShortcut } from "../src/lib/shortcut-recorder";
import { convertSlackDeepLink } from "../src/lib/web-app-routing";
import { isNewerVersion, parseChatDebugUri, parseHubJoinLink, type UpdateApplyResult } from "@helm/protocol";
import { BrowserWindow, Menu, Notification, app, clipboard, dialog, ipcMain, nativeTheme, powerMonitor, session, shell, webContents } from "electron";
import { execFile } from "node:child_process";
import { homedir, release } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EVENTS, IPC } from "./channels";
import { AppLinkClient, type AppCallHandlers } from "./app-link";
import { ArdiaSetup, ardiaRuns, findArdiaApp, hasArdia, openArdiaCommand, runOpenCommand } from "./ardia-setup";
import { ArdiaTray, CHECK_FAILED, UPDATE_STALE_MS, updateNotice } from "./ardia-tray";
import { ClipPanel } from "./clip-panel";
import { ClipsManager } from "./clips";
import { deepLinkFromArgv, normalizeDeepLink, registerHelmProtocol } from "./deep-links";
import { normalizeIncomingWebUrl, webUrlFromArgv } from "./default-browser";
import { buildDesktopDiagnostics, diag, diagnosticsLogDir, initDiagnostics, urlSummary } from "./diagnostics";
import { collectProcessMemory, redactMemorySnapshot } from "./process-memory";
import { DictationManager } from "./dictation";
import { Engine } from "./engine";
import { helmdRpc } from "./helmd-rpc";
import { frontmostAppName, preventPanelActivation } from "./mac-panel";
import { noticePlace, Notices } from "./notices";
import { helmdCloudFolder, pageCalls } from "./page-calls";
import { PermissionsManager } from "./permissions-manager";
import { watchPower } from "./power";
import { readOwnerToken, readSharedPodConfig, writeSharedPodConfig } from "./pods";
import { ensureCliInPathAuto, getCliInstallStatus, installCliInPath } from "./cli-install";
import { chatsAtWork, quitQuestion } from "./quit-check";
import { SearchPanel, SEARCH_WINDOW } from "./search-panel";
import { SetupController } from "./setup";
import { LOCAL_PORT, Sidecar, findBundledHelmdBinary, findHelmdBinary, localUrl } from "./sidecar";
import { ScreenPointManager } from "./screen-point";
import { QUIET_START, applySelfUpdate, createQuitHold, getClientInfo, type ApplyInput } from "./updater";

// Crash & error reporting first, before anything else can throw (no-op without a DSN or when the user opted out).
const telemetry = initMainSentry();

const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
/** Origin presented to helmd for the packaged `file://` page (helmd allows loopback origins). */
const SHELL_ORIGIN = "http://localhost";
const pageUrl = `http://helm.localhost:${LOCAL_PORT}`;

/** The page behind the hotkeys. Never shown: see {@link createPage}. */
let page: BrowserWindow | undefined;
let clipsManager: ClipsManager | undefined;
let clipPanel: ClipPanel | undefined;
let dictationManager: DictationManager | undefined;
let permissionsManager: PermissionsManager | undefined;
let screenPointManager: ScreenPointManager | undefined;
let ardia: ArdiaSetup | undefined;
let tray: ArdiaTray | undefined;
let appLink: AppLinkClient | undefined;
let setup: SetupController | undefined;
let quitting = false;
/** Chats with something new, and questions for a secret. */
let news: NewsItem[] = [];
/** A newer Helm that can be installed from the menu bar item. */
let update: AppUpdate | undefined;
/** An update is being installed: no new recording until the restart. */
let updating = false;

/**
 * App root: `apps/desktop` in development, `resources/app.asar` when packaged.
 * (Never `__dirname`: the bundler inlines it at build time.)
 */
const appRoot = () => app.getAppPath();
const isPage = (id: number | undefined): boolean => id !== undefined && !!page && !page.isDestroyed() && page.webContents.id === id;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/* ---------------------------------- helmd ---------------------------------- */

/** Helm's interface as plain files, for its helmd to serve at `/app/` (a packaged app's own copy is inside an archive). */
const webDirEnv = (): Record<string, string> => {
  const dir = app.isPackaged ? join(process.resourcesPath, "web") : join(appRoot(), "dist");
  return existsSync(join(dir, "index.html")) ? { HELM_WEB_DIR: dir } : {};
};
const sidecar = new Sidecar({ findBinary: () => findHelmdBinary(appRoot()), env: () => ({ ...telemetry.sidecarEnv(), ...webDirEnv() }) });

/** Helm's pages need a helmd that serves them; one started outside the app may not. */
async function pagesServed(): Promise<boolean> {
  try { return (await fetch(`${localUrl()}/app/`, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
}

const engine = new Engine({
  sidecar, port: LOCAL_PORT, servesPages: pagesServed,
  onChange: (facts) => {
    tray?.refresh();
    void setup?.refresh();
    // Helm just stopped working and only this app can say so. Once per failure, and not while it is being fixed.
    if (facts.state === "failed" && started) void setup?.refresh().then(() => setup?.show(true));
  },
});
/** Past the first check, which {@link SetupController.openHelm} waits for itself. */
let started = false;

/* ---------------------------------- Ardia ---------------------------------- */

const pluginSource = () => app.isPackaged ? join(process.resourcesPath, "ardia-plugin") : join(appRoot(), "ardia-plugin");

/** Bring Ardia to the front, on an address when given. */
async function openArdia(url?: string): Promise<boolean> {
  const opened = await runOpenCommand(openArdiaCommand(findArdiaApp(homedir()), url));
  if (!opened) diag.warn("app", "could not open Ardia");
  return opened;
}

/** The address someone wanted while Ardia was missing. It opens as soon as Ardia does. */
let wanted: string | undefined;
async function openInArdia(url: string): Promise<void> {
  await app.whenReady();
  if (url.startsWith(pageUrl)) {
    // Helm may have been started by this very link: its pages answer only once helmd is up.
    for (let i = 0; i < 100 && engine.facts.state === "starting"; i++) await wait(200);
    if (engine.facts.state === "failed") { wanted = url; await setup?.refresh(); setup?.show(true); return; }
    // The plugin goes to the tab that shows it already, or opens one in the window the person uses.
    if (ardia?.connected && await appLink?.showPage(url) && await openArdia()) return;
  }
  if (await openArdia(url)) return;
  wanted = url;
  await setup?.refresh();
  setup?.show(true);
}

/** A web page the person needs before there is an Ardia. With Helm as the default browser the link would come straight back. */
function openWeb(url: string): void {
  void openArdia(url).then((opened) => {
    if (opened) return;
    if (process.platform === "darwin" && app.isDefaultProtocolClient("https")) execFile("/usr/bin/open", ["-b", "com.apple.Safari", url], () => {});
    else void shell.openExternal(url).catch(() => {});
  });
}

/** The plugin opens the chat's tab; without it Ardia opens the address. Either way Ardia comes to the front. */
async function showChatInArdia(threadId: string): Promise<void> {
  await app.whenReady();
  // Just started, the plugin is about to join: opening the address now would add a second tab for a chat that has one.
  for (let i = 0; i < 25 && !ardia?.connected && process.uptime() < 20; i++) await wait(200);
  const shown = await appLink?.showChat(threadId) ?? false;
  diag.info("app", "chat opened in Ardia", { byPlugin: shown });
  if (!shown || !(await openArdia())) await openInArdia(placeUrl(pageUrl, { place: "chat", id: threadId }));
}

/** `helm://chat/...`, `helm://join?link=...`, a web address from another app (Helm may still be the default browser), or `slack://`. */
function openLink(raw: string | undefined, source: string): boolean {
  const deep = normalizeDeepLink(raw);
  const join = deep && parseHubJoinLink(deep);
  if (join) {
    // Any web page can open this, so nothing happens yet: Settings asks the person. The link itself is not logged.
    diag.info("app", "join link received", { source });
    void openInArdia(placeUrl(pageUrl, { place: "settings", tab: "hub", join: join.link }));
    return true;
  }
  const link = deep && parseChatDebugUri(deep);
  if (link) {
    diag.info("app", "deep link received", { source, kind: link.kind });
    if (link.kind === "thread") void showChatInArdia(link.threadId);
    else void openInArdia(placeUrl(pageUrl, { place: "apps", id: link.appId, ...(link.pageId && { pageId: link.pageId }) }));
    return true;
  }
  const web = normalizeIncomingWebUrl(raw) ?? (raw && /^slack:\/\//i.test(raw) ? convertSlackDeepLink(raw) : undefined);
  if (!web) return false;
  diag.info("app", "web address passed to Ardia", { source, url: urlSummary(web) });
  void openInArdia(web);
  return true;
}

const ardiaStatus = async (): Promise<DesktopArdiaStatus> => ({ installed: await hasArdia(homedir()), connected: ardia?.connected ?? false });

/** Calls only the hidden page can answer (dictation and Ask Helm live there). */
const pageAnswers = new Map<string, (answer: { ok: boolean; result?: unknown; error?: string }) => void>();
let pageCallCounter = 0;
function askPage(method: string, params: unknown, timeoutMs = 10_000): Promise<unknown> {
  const win = page;
  if (!win || win.isDestroyed()) return Promise.reject(new Error("Helm is still starting."));
  const id = `call_${++pageCallCounter}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pageAnswers.delete(id); reject(new Error("Helm did not answer.")); }, timeoutMs);
    pageAnswers.set(id, (answer) => {
      clearTimeout(timer);
      pageAnswers.delete(id);
      if (answer.ok) resolve(answer.result ?? null);
      else reject(new Error(answer.error || "Helm could not do that."));
    });
    win.webContents.send(EVENTS.ardiaCall, { id, method, params });
  });
}

const cliBinaryPath = () => (app.isPackaged ? findBundledHelmdBinary(appRoot()) : undefined);

/** What Helm's pages in Ardia may ask for: see `DESKTOP_CALLS`. Nothing here starts a microphone or a capture: `recorder.open` only shows a panel. */
const appCalls = (): AppCallHandlers => ({
  "app.status": async () => ({ version: app.getVersion(), platform: process.platform, ...await ardiaStatus() }),
  "permissions.get": () => permissions().getOsPermissions(),
  "permissions.request": ({ kind }) => permissions().requestOsPermission(kind),
  "permissions.openSettings": ({ kind }) => permissions().openOsPermissionSettings(kind),
  "dictation.sync": () => askPage("dictation.sync", {}),
  "dictation.hotkey": () => dictation().hotkey,
  "pointAsk.get": () => askPage("pointAsk.get", {}),
  "pointAsk.set": (input: { enabled: boolean; shortcut: string }) => {
    // Turning a key off, or keeping the one the person has, is always fine.
    if (input.enabled && input.shortcut && !hasModifier(input.shortcut) && input.shortcut !== pointAsk().shortcut) throw new Error("Use a key combination with Cmd, Ctrl or Option.");
    return askPage("pointAsk.set", input);
  },
  "pointAsk.start": () => pointAsk().start({ readScreen: false }),
  "cli.status": () => getCliInstallStatus({ binaryPath: cliBinaryPath() }),
  "cli.install": () => installCliInPath({ binaryPath: cliBinaryPath() }),
  "logs.open": async () => { const dir = diagnosticsLogDir(); return !!dir && !(await shell.openPath(dir)); },
  ...pageCalls({
    openRecorder: () => need(clipPanel, "The recorder").show(), exportClip: (input) => clips().exportClip(input),
    askShell: askPage, telemetry, diagnostics, openArdia, search: searchPanel, cloudFolder: () => helmdCloudFolder(localUrl(), readOwnerToken()),
    openPath: (path) => shell.openPath(path), reveal: (path) => shell.showItemInFolder(path),
  }),
});

/* ------------------------------ the hidden page ----------------------------- */

const pagePreferences = (preload: string): Electron.WebPreferences => ({
  preload: join(appRoot(), "dist-electron", preload), contextIsolation: true, nodeIntegration: false, sandbox: false,
});
const loadPage = (win: BrowserWindow, file: string, query: Record<string, string> = {}) => {
  if (!DEV_SERVER_URL) return win.loadFile(join(appRoot(), "dist", file), { query });
  const url = new URL(file, DEV_SERVER_URL);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return win.loadURL(url.toString());
};

/** The search panel, kept ready and hidden (`search-panel.ts`). */
function createSearchPanel(): BrowserWindow {
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    title: "Search", show: false, ...SEARCH_WINDOW, frame: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
    // On Linux a window manager leaves this kind where it is put, also one that tiles.
    type: mac ? "panel" : "splash", webPreferences: { ...pagePreferences("search-preload.cjs"), backgroundThrottling: false },
  });
  // As with Ask Helm: over every desktop and a full-screen browser, and Helm doesn't come to the front.
  if (mac) preventPanelActivation(win, { appRoot: appRoot() });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  void loadPage(win, "search.html").catch((error: unknown) => diag.warn("app", "the search panel did not load", { error: String(error) }));
  return win;
}

async function goTo(target: SearchTarget): Promise<void> {
  // The plugin opens a bookmark too: given to Ardia from outside, an address gets a small window of its own.
  if ("tab" in target || "bookmark" in target) { if (!(await appLink?.showTab("tab" in target ? target.tab : target.bookmark))) diag.warn("app", "what was chosen in search is gone"); }
  else if ("project" in target) await showChatInArdia(await askPage("search.project", { projectId: target.project }) as string);
  else if ("action" in target) { if (target.action === "ask") pointAsk().start({ readScreen: false }); else need(clipPanel, "The recorder").show(); }
  else if (target.place.place === "chat" && !target.place.messageId) await showChatInArdia(target.place.id);
  else await openInArdia(placeUrl(pageUrl, target.place));
}

const searchPanel = new SearchPanel({ createWindow: createSearchPanel, ask: askPage, base: () => pageUrl, choose: goTo });

let pageFailures = 0;
/** Must never be on screen: it has nothing to see. It is started again when it crashes, since the hotkeys live in it. */
function createPage(): BrowserWindow {
  const win = new BrowserWindow({
    title: "Helm", show: false, width: 400, height: 300, skipTaskbar: true, focusable: false,
    webPreferences: { ...pagePreferences("preload.cjs"), backgroundThrottling: false },
  });
  win.on("show", () => { diag.error("app", "the hidden page was shown"); win.hide(); });
  win.on("close", (event) => { if (!quitting) event.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  const load = () => { void loadPage(win, "background.html", { helmd: localUrl() }).catch(() => {}); };
  const again = (reason: string) => {
    diag.error("renderer", "hidden page failed", { reason, failures: ++pageFailures });
    setTimeout(() => { if (!win.isDestroyed() && !quitting) load(); }, Math.min(60_000, 500 * 2 ** Math.min(pageFailures, 7)));
  };
  win.webContents.on("render-process-gone", (_event, { reason }) => {
    // A recording ends with the page: give Escape and the display's sleep back, and take the pill away.
    dictationManager?.updateHud({ phase: "idle", level: 0, durationMs: 0 });
    clipsManager?.updateHud({ phase: "idle" });
    news = [];
    update = undefined;
    tray?.refresh();
    for (const answer of pageAnswers.values()) answer({ ok: false, error: "Helm had to start its recorder again. Try once more." });
    if (reason !== "clean-exit") again(reason);
  });
  win.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => { if (isMainFrame && code !== -3) again(description); });
  win.on("unresponsive", () => { diag.error("renderer", "hidden page hangs"); win.webContents.forcefullyCrashRenderer(); });
  win.webContents.on("did-finish-load", () => { setTimeout(() => { pageFailures = 0; }, 60_000).unref(); });
  load();
  return win;
}

function createSetupWindow(): BrowserWindow {
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    title: "Set Up Helm", width: SETUP_SIZE.width, height: SETUP_SIZE.height, useContentSize: true,
    resizable: false, maximizable: false, fullscreenable: false, minimizable: !mac, center: true, show: false, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c2024" : "#f6f8fa",
    ...(mac && { titleBarStyle: "hiddenInset" as const }),
    ...(process.platform === "linux" && { icon: join(appRoot(), "assets/icons/icon.png") }),
    webPreferences: pagePreferences("setup-preload.cjs"),
  });
  win.once("ready-to-show", () => {
    // The app has no Dock icon. While this window is open it does, or the window could get lost behind others.
    if (mac) void app.dock?.show();
    win.show();
    app.focus({ steal: true });
  });
  win.on("closed", () => { if (mac) app.dock?.hide(); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  void loadPage(win, "setup.html").catch((error: unknown) => diag.error("renderer", "setup window failed to load", { error }));
  return win;
}

function openRecorder(): void {
  try { clipPanel?.show(); } catch (error) { notice(error instanceof Error ? error.message : String(error)); }
}

/** Above every window and space like the dictation pill, without a Dock icon, and never in a picture. */
function createRecorderPanel(): BrowserWindow {
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    title: "Record a Clip", width: 440, height: 560, useContentSize: true, show: false, center: true, frame: false,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c2024" : "#f6f8fa",
    ...(mac && { type: "panel" as const }),
    webPreferences: { ...pagePreferences("recorder-preload.cjs"), sandbox: true },
  });
  if (mac) preventPanelActivation(win, { appRoot: appRoot() });
  try {
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, "floating");
    if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } catch { /* unsupported */ }
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  void loadPage(win, "recorder.html").catch((error: unknown) => diag.error("renderer", "recorder panel failed to load", { error }));
  return win;
}
const SETUP_SIZE = { width: 440, height: 420 };

/**
 * The hidden page loads from `file://`, which Chromium reports to helmd as
 * `Origin: null` (fetch) or `file://` (WebSocket). helmd only trusts loopback
 * origins, so present it as `http://localhost` and let the response
 * through CORS. Scoped to the hidden page's own webContents.
 */
function rewritePageOrigin(): void {
  if (DEV_SERVER_URL) return;
  const rewritten = new Set<number>();
  const filter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
  const ses = session.defaultSession;
  ses.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const headers = details.requestHeaders;
    const key = Object.keys(headers).find((name) => name.toLowerCase() === "origin");
    const origin = key ? headers[key] : undefined;
    const fromPage = details.webContentsId !== undefined && isPage(details.webContentsId);
    if (fromPage && key && (origin === "null" || origin?.startsWith("file://"))) {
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

/* ------------------------------------ IPC ----------------------------------- */

type PageIpcEvent = Electron.IpcMainInvokeEvent | Electron.IpcMainEvent;
/** Only the hidden page may use its bridge. */
const fromPage = (event: PageIpcEvent): boolean => !!page && !page.isDestroyed() && event.sender === page.webContents;
function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromPage(event)) throw new Error("Unauthorized IPC sender");
    return fn(...(args as A));
  });
}
const need = <T>(value: T | undefined, name: string): T => {
  if (!value) throw new Error(`${name} is not ready yet.`);
  return value;
};
const dictation = () => need(dictationManager, "Dictation");
const permissions = () => need(permissionsManager, "Permissions");
const clips = () => need(clipsManager, "Clips");
const pointAsk = () => need(screenPointManager, "Ask Helm");

const notices = new Notices({
  make: (body) => Notification.isSupported() ? new Notification({ title: "Helm", body }) : undefined,
  open: (at) => {
    diag.info("app", "notification clicked", { place: at?.place ?? "none" });
    if (at?.place === "chat") void showChatInArdia(at.id);
    else void (at ? openInArdia(placeUrl(pageUrl, at)) : openArdia());
  },
  ardiaInFront: () => { const front = frontmostAppName({ appRoot: appRoot() }); return front === undefined ? undefined : /^Ardia\b/.test(front); },
});
const notice = (text: string, at?: HelmPlace) => notices.show(text, at);

let checkingForUpdate = false;
let quietUpdateCheck = false;
/** The menu closes on the click, so the answer comes as a notice. */
async function checkForUpdate(): Promise<void> {
  if (checkingForUpdate) return;
  checkingForUpdate = true;
  tray?.refresh();
  try {
    // helmd itself gives up after half a minute.
    notice(updateNotice(await askPage("update.check", {}, 40_000) as UpdateCheck, app.getVersion()), { place: "settings", tab: "updates" });
  } catch (error) {
    diag.warn("app", "update check failed", { error: error instanceof Error ? error.message : String(error) });
    notice(CHECK_FAILED, { place: "settings", tab: "updates" });
  } finally {
    checkingForUpdate = false;
    tray?.refresh();
  }
}

/** Quiet background check on menu open (or timer on Linux) when the last check is stale. */
function refreshUpdate(): void {
  if (checkingForUpdate || quietUpdateCheck || update?.installing || engine.facts.state !== "ready") return;
  quietUpdateCheck = true;
  void askPage("update.check", { maxAgeMs: UPDATE_STALE_MS }, 40_000)
    .catch(() => {})
    .finally(() => { quietUpdateCheck = false; });
}

/** Always installs the newest release available right now, never a stale remembered one. */
async function installUpdate(): Promise<void> {
  if (checkingForUpdate || update?.installing) return;
  checkingForUpdate = true;
  tray?.refresh();
  try {
    const result = await askPage("update.install", {}, 40_000) as UpdateApplyResult;
    if (!result.started) {
      const version = app.getVersion();
      notice(
        isNewerVersion(result.targetVersion, version)
          ? `Helm ${result.targetVersion} is out, but there is no download for this computer yet.`
          : `Helm ${version} is the newest version.`,
        { place: "settings", tab: "updates" },
      );
    }
  } catch (error) {
    notice(`Helm could not update: ${error instanceof Error ? error.message : String(error)}`, { place: "settings", tab: "updates" });
  } finally {
    checkingForUpdate = false;
    tray?.refresh();
  }
}

/** Memory of the app's own processes. */
function captureMemorySnapshot() {
  const known = webContents.getAllWebContents().flatMap((contents) => {
    if (contents.isDestroyed()) return [];
    try {
      const label = isPage(contents.id) ? "Helm in the background" : setup?.owns(contents) ? "Setup window" : "Floating panel";
      return [{ pid: contents.getOSProcessId(), kind: isPage(contents.id) || setup?.owns(contents) ? "shell" as const : "hud" as const, label, redactedLabel: label }];
    } catch { return []; }
  });
  return collectProcessMemory({ metrics: app.getAppMetrics(), webContents: known });
}
const diagnostics = () => buildDesktopDiagnostics({
  appVersion: app.getVersion(), electronVersion: process.versions.electron ?? "unknown", chromeVersion: process.versions.chrome,
  platform: process.platform, arch: process.arch, osRelease: release(),
  osPermissions: (() => { try { return permissionsManager?.getOsPermissions() ?? null; } catch { return null; } })(),
  memory: (() => { try { return redactMemorySnapshot(captureMemorySnapshot()); } catch { return null; } })(),
});

function registerIpc(): void {
  ipcMain.handle(IPC.setupGet, (event) => setup?.owns(event.sender) ? setup.view ?? setup.refresh() : undefined);
  // An error is an ordinary answer here, so the person reads its words and not Electron's.
  ipcMain.handle(IPC.setupAct, async (event, action: SetupAction) => {
    if (!setup?.owns(event.sender)) return "Not allowed.";
    try { await setup.act(action); return undefined; } catch (error) { return error instanceof Error ? error.message : String(error); }
  });

  handle(IPC.telemetryGet, () => telemetry.status());
  ipcMain.on(IPC.updateState, (event, next: AppUpdate | undefined) => {
    if (!fromPage(event)) return;
    update = next && typeof next.version === "string" ? { version: next.version.slice(0, 40), installing: next.installing === true } : undefined;
    tray?.refresh();
  });
  ipcMain.on(IPC.appNews, (event, items) => {
    if (!fromPage(event) || !Array.isArray(items)) return;
    news = items.slice(0, 500).flatMap((item): NewsItem[] => (item?.kind === "new" || item?.kind === "waiting") && typeof item.title === "string"
      && (item.id === undefined || /^[\w-]{1,100}$/.test(String(item.id))) ? [{ kind: item.kind, title: item.title.slice(0, 300), ...(item.id && { id: String(item.id) }) }] : []);
    tray?.refresh();
  });

  handle(IPC.podsRead, () => readSharedPodConfig());
  handle(IPC.podsWrite, (configJson: unknown) => {
    if (typeof configJson !== "string") throw new Error("Invalid pod config.");
    writeSharedPodConfig(configJson);
  });
  ipcMain.on(IPC.appNotice, (event, given) => {
    if (!fromPage(event) || typeof given?.text !== "string") return;
    notices.show(given.text, noticePlace(given.at), given.read === true, given.asks === true);
    // The page notes which questions were said, and Chromium takes its time to write that down. An update or a crash can be sooner.
    if (given.asks === true) setTimeout(() => { if (!event.sender.isDestroyed()) event.sender.session.flushStorageData(); }, 300);
  });
  ipcMain.on(IPC.noticeAnswered, (event, threadId) => { if (fromPage(event)) notices.answered(typeof threadId === "string" ? threadId : undefined); });
  ipcMain.on(IPC.noticeRead, (event, threadId) => { if (fromPage(event) && typeof threadId === "string") notices.chatRead(threadId); });

  const updaterHost = () => ({
    version: app.getVersion(), isPackaged: app.isPackaged, execPath: process.execPath,
    emit: (progress: unknown) => { if (page && !page.isDestroyed()) page.webContents.send(EVENTS.updateProgress, progress); },
    exit: () => { quitting = true; void shutdown().finally(() => app.exit(0)); },
    holdQuit: () => updateQuitHold.hold(),
    // What follows ends in a restart, which must not cut a recording short.
    beforeInstall: async () => { while (clipsManager?.busy) await wait(500); updating = true; },
  });
  handle(IPC.clientInfo, () => getClientInfo(updaterHost()));
  handle(IPC.applyUpdate, (input: ApplyInput) => applySelfUpdate(updaterHost(), input).finally(() => { updating = false; }));

  handle(IPC.dictationConfigureShortcut, (input: Parameters<DictationManager["configureShortcut"]>[0]) => dictation().configureShortcut(input));
  ipcMain.on(IPC.dictationUpdateHud, (event, state) => {
    if (fromPage(event) && state && typeof state === "object") dictationManager?.updateHud(state);
  });
  handle(IPC.dictationStartSpool, (input: Parameters<DictationManager["startSpool"]>[0]) => dictation().startSpool(input));
  handle(IPC.dictationAppendChunk, (input: Parameters<DictationManager["appendSpoolChunk"]>[0]) => dictation().appendSpoolChunk(input));
  handle(IPC.dictationFinishSpool, (input: Parameters<DictationManager["finishSpool"]>[0]) => dictation().finishSpool(input));
  handle(IPC.dictationMarkSpool, (input: Parameters<DictationManager["markSpool"]>[0]) => dictation().markSpool(input));
  handle(IPC.dictationListSpools, () => dictation().listSpools());
  handle(IPC.dictationReadSpool, (id: string) => dictation().readSpoolAudio(String(id)));
  handle(IPC.dictationDeleteSpool, (id: string) => dictation().deleteSpool(String(id)));
  handle(IPC.dictationInsertText, (input: Parameters<DictationManager["insertText"]>[0]) => dictation().insertText(input));
  // Sent by the Dictation Pill page (not the hidden page): DictationManager only accepts it from its own HUD window.
  ipcMain.on(IPC.dictationHudAction, (event, action) => {
    dictationManager?.handleHudAction(event.sender, action);
  });

  handle(IPC.clipsStartSpool, (input: Parameters<ClipsManager["startSpool"]>[0]) => clips().startSpool(input));
  handle(IPC.clipsAppendChunk, (input: Parameters<ClipsManager["appendChunk"]>[0]) => clips().appendChunk(input));
  handle(IPC.clipsSaveThumbnail, (input: Parameters<ClipsManager["saveThumbnail"]>[0]) => clips().saveThumbnail(input));
  handle(IPC.clipsFinishSpool, (input: Parameters<ClipsManager["finishSpool"]>[0]) => clips().finishSpool(input));
  handle(IPC.clipsMarkSpool, (input: Parameters<ClipsManager["markSpool"]>[0]) => clips().markSpool(input));
  handle(IPC.clipsListSpools, () => clips().listSpools());
  handle(IPC.clipsUploadSpool, (id: string) => clips().uploadSpool(String(id)));
  handle(IPC.clipsDeleteSpool, (id: string) => clips().deleteSpool(String(id)));
  handle(IPC.clipsShowBubble, (input: Parameters<ClipsManager["showCameraBubble"]>[0]) => clips().showCameraBubble(input));
  handle(IPC.clipsCopyLink, (url: string) => clipboard.writeText(String(url)));
  ipcMain.on(IPC.clipsBubbleFrame, (event, frame) => { if (fromPage(event)) clipsManager?.pushCameraBubbleFrame(frame); });
  ipcMain.on(IPC.clipsHideBubble, (event) => { if (fromPage(event)) clipsManager?.hideCameraBubble(); });
  ipcMain.on(IPC.clipsUpdateHud, (event, state) => { if (fromPage(event) && state && typeof state === "object") clipsManager?.updateHud(state); });
  ipcMain.on(IPC.clipsOpen, (event, id) => { if (fromPage(event) && typeof id === "string" && !quitting) void openInArdia(placeUrl(pageUrl, { place: "clips", id })); });

  ipcMain.on(IPC.ardiaAnswer, (event, answer: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown }) => {
    if (!fromPage(event) || !answer || typeof answer.id !== "string") return;
    pageAnswers.get(answer.id)?.({ ok: answer.ok === true, result: answer.result, ...(typeof answer.error === "string" && { error: answer.error }) });
  });

  handle(IPC.pointAskConfigure, (input: Parameters<ScreenPointManager["configure"]>[0]) => pointAsk().configure(input));
  ipcMain.on(IPC.pointAskUpdate, (event, input) => { if (fromPage(event)) screenPointManager?.handleUpdate(input); });
  // Sent by the Point overlay / popover pages (not the hidden page): the manager only accepts its own windows.
  ipcMain.handle(IPC.screenPointInvoke, (event, payload) => screenPointManager?.handleInvoke(event.sender, payload));
}

let askingToQuit = false;
/**
 * Quit or restart, chosen by the person. A logout or an update doesn't come through here and is never held up; neither does
 * Quit in the Dock, which can't be told from a logout. (The Dock icon is only there with the setup window.)
 */
async function quitFromMenu(restart = false): Promise<void> {
  if (askingToQuit) return;
  askingToQuit = true;
  try {
    const chats = sidecar.owns ? await chatsAtWork(localUrl(), readOwnerToken()) : 0;
    if (chats) {
      app.focus({ steal: true });
      const { response } = await dialog.showMessageBox({ type: "none", buttons: ["Quit", "Cancel"], defaultId: 1, cancelId: 1, ...quitQuestion(chats) });
      if (response !== 0) return;
    }
    if (restart) app.relaunch();
    app.quit();
  } finally { askingToQuit = false; }
}

/* --------------------------------- lifecycle -------------------------------- */

const updateQuitHold = createQuitHold({ quitting: () => quitting, quit: () => app.quit() });
let shutdownPromise: Promise<void> | undefined;
/** Stop the app-managed helmd (never an external one). */
function shutdown(): Promise<void> {
  shutdownPromise ??= (async () => {
    clipPanel?.close();
    // A recording is stopped and saved first, while helmd is still there. If that takes too long it is sent at the next start.
    if (clipsManager?.busy) await askPage("clips.finish", {}, 20_000).catch(() => {});
    clipsManager?.dispose();
    engine.stop();
    appLink?.stop();
    setup?.dispose();
    tray?.destroy();
    screenPointManager?.dispose();
    dictationManager?.dispose();
    await sidecar.shutdownManaged().catch(() => {});
    await flushMainSentry();
  })();
  return shutdownPromise;
}

const canOpenAtLogin = () => app.isPackaged && process.platform === "darwin";

/** The menus only matter while the setup window is in front: copy, paste, close, quit. */
function buildMenu(): void {
  Menu.setApplicationMenu(process.platform !== "darwin" ? null : Menu.buildFromTemplate([
    { label: app.name, submenu: [{ role: "about" }, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { type: "separator" }, { label: "Quit Helm", accelerator: "Command+Q", click: () => { void quitFromMenu(); } }] },
    { role: "editMenu" },
    { label: "Window", submenu: [{ role: "close" }, { role: "minimize" }] },
  ]));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Only the menu bar item, no Dock icon. (The packaged app says so in its Info.plist too, so it never flashes.)
  if (process.platform === "darwin") app.dock?.hide();

  app.on("second-instance", (_event, argv) => {
    if (openLink(deepLinkFromArgv(argv) ?? webUrlFromArgv(argv), "second-instance")) return;
    void setup?.openHelm();
  });
  app.on("open-url", (event, url) => { if (openLink(url, "open-url")) event.preventDefault(); });
  // Helm was opened again from Finder, Spotlight or the Dock.
  app.on("activate", () => { if (setup?.open) setup.show(true); else if (started) void setup?.openHelm(); });
  // Only Quit ends Helm: closing the setup window must not stop helmd.
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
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
  app.on("child-process-gone", (_event, details) => {
    if (details.reason === "clean-exit") return;
    diag.error("app", "child process gone", { type: details.type, reason: details.reason, exitCode: details.exitCode, name: details.name, serviceName: details.serviceName });
  });

  void app.whenReady().then(async () => {
    try { initDiagnostics(app.getPath("userData")); } catch { /* memory-only diagnostics */ }
    diag.info("app", "Helm Desktop launched", {
      version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch, osRelease: release(),
      electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
    });
    buildMenu();
    registerIpc();
    if (app.isPackaged) {
      try {
        const { installed, inSystemPath, linkedPaths, conflictPath } = ensureCliInPathAuto({ binaryPath: findBundledHelmdBinary(appRoot()) });
        diag.info("app", "auto-linked bundled cli", { installed, inSystemPath, linkedPaths, conflictPath });
      } catch (error) {
        diag.warn("app", "could not auto-link bundled cli", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    try {
      if (registerHelmProtocol(app)) diag.info("app", "registered helm:// protocol handler");
    } catch (error) {
      diag.warn("app", "could not register helm:// protocol handler", { error: error instanceof Error ? error.message : String(error) });
    }
    ardia = new ArdiaSetup({ userData: app.getPath("userData"), pluginSource: pluginSource(), pageUrl, home: homedir() });
    try {
      const kept = ardia.keepCurrent();
      if (kept !== "off") diag.info("app", "ardia plugin", { state: kept });
    } catch (error) {
      diag.warn("app", "could not update Helm in Ardia", { error: error instanceof Error ? error.message : String(error) });
    }

    permissionsManager = new PermissionsManager({
      onSendTestNotification: () => notice("Notifications from Helm look like this."),
    });
    // The hidden page records dictation and clips (subject to the macOS permissions); nothing else gets anything.
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(isPage(contents.id) && (permission === "media" || permission === "display-capture")));
    rewritePageOrigin();
    page = createPage();
    dictationManager = new DictationManager(page, {
      onHotkey: () => tray?.refresh(),
      appRoot: appRoot(),
      hudPreloadPath: join(appRoot(), "dist-electron/dictation-hud-preload.cjs"),
      // Text is never typed into the setup window.
      getFocusedWindow: () => { const win = BrowserWindow.getFocusedWindow(); return win && setup?.owns(win.webContents) ? null : win; },
    });
    screenPointManager = new ScreenPointManager({
      mainWindow: () => page,
      showThread: (threadId) => { void showChatInArdia(threadId); },
      preloadPath: join(appRoot(), "dist-electron/screen-point-preload.cjs"),
      appRoot: appRoot(),
    });

    clipPanel = new ClipPanel({
      platform: process.platform, createWindow: createRecorderPanel, ask: askPage,
      permissions: () => permissions().getOsPermissions(), requestPermission: (kind) => permissions().requestOsPermission(kind),
      ownSources: () => BrowserWindow.getAllWindows().map((win) => win.getMediaSourceId()),
      recording: () => !!clipsManager?.recording, cancel: () => clipsManager?.command("cancel"), updating: () => updating,
    });
    clipPanel.registerIpc(ipcMain);
    searchPanel.registerIpc(ipcMain);
    void searchPanel.warm();
    clipsManager = new ClipsManager(app.getPath("userData"), {
      page: () => page, origin: localUrl(), token: () => readOwnerToken(), openPanel: openRecorder, onChange: () => tray?.refresh(), notice, appRoot: appRoot(),
    });

    setup = new SetupController({
      platform: process.platform, ardia, engine,
      ardiaFound: () => hasArdia(homedir()), ardiaRuns: () => ardiaRuns(),
      permissions: () => {
        if (process.platform !== "darwin") return undefined;
        const os = permissions().getOsPermissions();
        return { accessibility: os.accessibility === true, microphone: os.microphone === "granted", screen: os.screen === "granted" };
      },
      requestPermission: (kind) => permissions().requestOsPermission(kind),
      createWindow: createSetupWindow, openWeb,
      openArdia,
      openHome: async (home = true) => { const url = wanted ?? (home ? setupHome : undefined); wanted = undefined; if (url) await openInArdia(url); },
      onDone: () => {
        // Chats in Ardia need helmd, so a Mac that restarts brings it back. Set once; from then on it is the person's switch.
        if (canOpenAtLogin() && !ardia!.loginSet) { app.setLoginItemSettings({ openAtLogin: true }); ardia!.remember("loginSet"); }
        tray?.refresh();
      },
      onChange: () => tray?.refresh(),
    });
    tray = new ArdiaTray({
      appRoot: appRoot(),
      view: () => setup?.view, engine: () => engine.facts, connected: () => ardia?.connected ?? false,
      opensAtLogin: () => (canOpenAtLogin() ? app.getLoginItemSettings().openAtLogin : undefined),
      setOpensAtLogin: (value) => { app.setLoginItemSettings({ openAtLogin: value }); ardia?.remember("loginSet"); tray?.refresh(); },
      openArdia: () => { void openArdia().then(async (opened) => { if (!opened) { await setup?.refresh(); setup?.show(true); } }); },
      hotkey: () => dictation().hotkey,
      fixHotkey: () => {
        const { state, shortcut } = dictation().hotkey;
        if (state === "permission") void permissions().requestOsPermission("accessibility");
        else if (state === "restart") void quitFromMenu(true);
        else if (state === "failed" && isSingleModifierShortcut(shortcut)) void dictation().retryHotkey();
        else void openInArdia(placeUrl(pageUrl, { place: "settings", tab: "dictation" }));
      },
      clip: () => clipsManager?.recording, unsentClips: () => clipsManager?.unsent ?? 0,
      recordClip: openRecorder, clipCommand: (action) => clipsManager?.command(action),
      showUnsentClips: () => { if (clipsManager) void shell.openPath(clipsManager.spoolsDir); },
      setUp: () => { void setup?.refresh().then(() => setup?.show(true)); },
      quit: () => { void quitFromMenu(); },
      news: () => engine.facts.state === "failed" ? [] : news,
      openNews: ({ id }) => { if (id) void showChatInArdia(id); else void openInArdia(placeUrl(pageUrl, { place: "settings", tab: "secrets" })); },
      showAllChats: () => { void openInArdia(placeUrl(pageUrl, { place: "chats" })); },
      markAllRead: () => { void askPage("news.read", {}).catch((error: unknown) => notice(`The chats could not be marked as read: ${error instanceof Error ? error.message : String(error)}`)); },
      version: app.getVersion(),
      canUpdate: getClientInfo({ version: app.getVersion(), isPackaged: app.isPackaged, execPath: process.execPath }).canSelfUpdate,
      checkingForUpdate: () => checkingForUpdate, checkForUpdate: () => { void checkForUpdate(); },
      refreshUpdate,
      update: () => update,
      installUpdate: () => { void installUpdate(); },
    });
    appLink = new AppLinkClient({
      url: localUrl(), version: app.getVersion(), platform: process.platform, token: () => readOwnerToken(), key: () => ardia?.key,
      handlers: appCalls(),
      onLink: (up) => {
        engine.link(up);
        // The hidden page may be waiting up to half a minute before it looks for helmd again.
        if (up) void askPage("engine.ready", {}).catch(() => {});
      },
      onBrowser: (connected) => {
        if (!ardia || ardia.connected === connected) return;
        ardia.connected = connected;
        setup?.connected(connected);
        tray?.refresh();
      },
    });

    void engine.start();
    appLink.start();
    watchPower(powerMonitor, (method) => {
      diag.info("app", method);
      return helmdRpc(localUrl(), readOwnerToken(), method, {});
    });
    // Started by a link, Helm goes where the link says. Otherwise setup or Ardia, but nothing at login or after an update.
    const linked = openLink(deepLinkFromArgv(process.argv) ?? webUrlFromArgv(process.argv), "argv");
    const quiet = linked || process.argv.includes(QUIET_START) || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);
    await setup.openHelm(quiet);
    started = true;
    diag.info("app", "started", { ready: setup.view?.done, byLink: linked });
  });
}
const setupHome = placeUrl(pageUrl, { place: "new-chat" });
