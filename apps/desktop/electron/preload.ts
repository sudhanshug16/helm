/**
 * Exposes the typed `window.helmDesktop` bridge (`src/lib/desktop-bridge.ts`)
 * to the renderer. Only these narrow calls cross the context boundary; the
 * renderer never sees `ipcRenderer` itself.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
// Exposes `window.__SENTRY_IPC__` (classic IPC) so the renderer SDK can forward
// scrubbed events to the main process. Shell frame only; inert unless the
// renderer initializes Sentry.
import "@sentry/electron/preload";
import type { HelmDesktopBridge } from "../src/lib/desktop-bridge";
import { EVENTS, IPC } from "./channels";

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.removeListener(channel, handler); };
}

const invoke = <T>(channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args) as Promise<T>;

const bridge: HelmDesktopBridge = {
  platform: process.platform,
  window: {
    minimize: () => invoke(IPC.windowMinimize),
    toggleMaximize: () => invoke(IPC.windowToggleMaximize),
    close: () => invoke(IPC.windowClose),
    isFullScreen: () => invoke(IPC.windowIsFullScreen),
    onFullScreenChange: (listener) => subscribe(EVENTS.windowFullScreenChanged, listener),
  },
  showMenu: (input) => invoke(IPC.showMenu, input),
  setAppBadge: (count) => ipcRenderer.send(IPC.appBadge, count),
  externalUrl: (url, open) => invoke(IPC.externalUrl, url, open),
  pods: {
    read: () => invoke(IPC.podsRead),
    write: (configJson) => invoke(IPC.podsWrite, configJson),
  },
  localPod: {
    status: () => invoke(IPC.localPodStatus),
    ensure: () => invoke(IPC.localPodEnsure),
    stop: () => invoke(IPC.localPodStop),
    forceRestart: () => invoke(IPC.localPodForceRestart),
  },
  cli: {
    status: () => invoke(IPC.cliStatus),
    install: () => invoke(IPC.cliInstall),
  },
  updates: {
    clientInfo: () => invoke(IPC.clientInfo),
    apply: (input) => invoke(IPC.applyUpdate, input),
    onProgress: (listener) => subscribe(EVENTS.updateProgress, listener),
  },
  browser: {
    listTabs: () => invoke(IPC.browserList),
    openTab: (input) => invoke(IPC.browserOpen, input),
    openUrl: (url, opts) => invoke(IPC.browserOpenUrl, url, opts),
    closeTab: (tabId) => invoke(IPC.browserClose, tabId),
    updateTab: (input) => invoke(IPC.browserUpdate, input),
    navigateTab: (input) => invoke(IPC.browserNavigate, input),
    setBounds: (bounds) => ipcRenderer.send(IPC.browserBounds, bounds),
    captureSnapshot: (tabId) => invoke(IPC.browserCaptureSnapshot, tabId),
    focusTab: (tabId) => ipcRenderer.send(IPC.browserFocusTab, tabId),
    focusShell: () => ipcRenderer.send(IPC.browserFocusShell),
    openDevTools: (tabId) => invoke(IPC.browserDevTools, tabId),
    setWebApps: (apps) => ipcRenderer.send(IPC.browserSetApps, apps),
    popOutApp: (appId) => invoke(IPC.browserPopOut, appId),
    dockApp: (appId) => invoke(IPC.browserDockBack, appId),
    connectPodBridge: (input) => invoke(IPC.browserConnect, input),
    disconnectPodBridge: () => invoke(IPC.browserDisconnect),
    onTabsChanged: (listener) => subscribe(EVENTS.tabsChanged, listener),
    onAppRoute: (listener) => subscribe(EVENTS.appRoute, listener),
    onNotification: (listener) => subscribe(EVENTS.notification, listener),
    onAppBadge: (listener) => subscribe(EVENTS.appBadgeChanged, listener),
    onPopoutChanged: (listener) => subscribe(EVENTS.appPopoutChanged, listener),
    onUrlCopied: (listener) => subscribe(EVENTS.browserUrlCopied, listener),
    onTrayDisabled: (listener) => subscribe(EVENTS.appTrayDisabled, listener),
    findInPage: (input) => invoke(IPC.browserFind, input),
    stopFindInPage: (tabId) => invoke(IPC.browserStopFind, tabId),
    setZoom: (input) => invoke(IPC.browserSetZoom, input),
    toggleMute: (tabId) => invoke(IPC.browserToggleMute, tabId),
    duplicateTab: (tabId) => invoke(IPC.browserDuplicateTab, tabId),
    reopenClosedTab: () => invoke(IPC.browserReopenTab),
    closeOtherTabs: (tabId) => invoke(IPC.browserCloseOthers, tabId),
    closeTabsToRight: (tabId) => invoke(IPC.browserCloseRight, tabId),
    sleepTab: (tabId) => invoke(IPC.browserSleepTab, tabId),
    sleepIdleTabs: () => invoke(IPC.browserSleepIdleTabs),
    printTab: (tabId) => invoke(IPC.browserPrint, tabId),
    getTabMeta: () => invoke(IPC.browserTabMeta),
    listBookmarks: () => invoke(IPC.browserBookmarksList),
    toggleBookmark: (input) => invoke(IPC.browserBookmarksToggle, input),
    updateBookmark: (input) => invoke(IPC.browserBookmarksUpdate, input),
    removeBookmark: (idOrUrl) => invoke(IPC.browserBookmarksRemove, idOrUrl),
    listHistory: (input) => invoke(IPC.browserHistoryList, input),
    deleteHistory: (url) => invoke(IPC.browserHistoryDelete, url),
    clearHistory: () => invoke(IPC.browserHistoryClear),
    listDownloads: () => invoke(IPC.browserDownloadsList),
    downloadAction: (input) => invoke(IPC.browserDownloadsAction, input),
    getPrefs: () => invoke(IPC.browserPrefsGet),
    setPrefs: (patch) => invoke(IPC.browserPrefsSet, patch),
    listExtensions: (tabId) => invoke(IPC.browserExtensionsList, tabId),
    loadUnpackedExtension: () => invoke(IPC.browserExtensionsLoadUnpacked),
    setExtensionEnabled: (input) => invoke(IPC.browserExtensionsSetEnabled, input),
    removeExtension: (id) => invoke(IPC.browserExtensionsRemove, id),
    openExtensionPopup: (input) => invoke(IPC.browserExtensionsOpenPopup, input),
    openExtensionOptions: (input) => invoke(IPC.browserExtensionsOpenOptions, input),
    openExtensionMenu: (input) => invoke(IPC.browserExtensionsOpenMenu, input),
    onFindResult: (listener) => subscribe(EVENTS.browserFindResult, listener),
    onTabMetaChanged: (listener) => subscribe(EVENTS.browserTabMetaChanged, listener),
    onBookmarksChanged: (listener) => subscribe(EVENTS.browserBookmarksChanged, listener),
    onDownloadsChanged: (listener) => subscribe(EVENTS.browserDownloadsChanged, listener),
    onPrefsChanged: (listener) => subscribe(EVENTS.browserPrefsChanged, listener),
    onExtensionsChanged: (listener) => subscribe(EVENTS.browserExtensionsChanged, listener),
    onTargetUrl: (listener) => subscribe(EVENTS.browserTargetUrl, listener),
    onOpenSection: (listener) => subscribe(EVENTS.browserOpenSection, listener),
    setOverlay: (input) => ipcRenderer.send(IPC.browserOverlay, input),
    onOverlayAction: (listener) => subscribe(EVENTS.browserOverlayAction, listener),
    showTabContextMenu: (input) => ipcRenderer.send(IPC.browserTabContextMenu, input),
    onTabContextAction: (listener) => subscribe(EVENTS.browserTabContextAction, listener),
    extractSlackSession: () => invoke(IPC.browserSlackSession),
    onSlackSession: (listener) => subscribe(EVENTS.slackSessionDetected, listener),
  },
  dictation: {
    configureShortcut: (input) => invoke(IPC.dictationConfigureShortcut, input),
    updateHud: (state) => ipcRenderer.send(IPC.dictationUpdateHud, state),
    startSpool: (input) => invoke(IPC.dictationStartSpool, input),
    appendSpoolChunk: (input) => invoke(IPC.dictationAppendChunk, input),
    finishSpool: (input) => invoke(IPC.dictationFinishSpool, input),
    markSpool: (input) => invoke(IPC.dictationMarkSpool, input),
    listSpools: () => invoke(IPC.dictationListSpools),
    readSpoolAudio: (id) => invoke(IPC.dictationReadSpool, id),
    deleteSpool: (id) => invoke(IPC.dictationDeleteSpool, id),
    insertText: (input) => invoke(IPC.dictationInsertText, input),
    getPermissions: () => invoke(IPC.dictationPermissions),
    requestPermission: (kind) => invoke(IPC.dictationRequestPermission, kind),
    onToggle: (listener) => subscribe(EVENTS.dictationToggle, listener),
    onCancel: (listener) => subscribe(EVENTS.dictationCancel, listener),
    onSelectMic: (listener) => subscribe(EVENTS.dictationSelectMic, listener),
    onRequestMics: (listener) => subscribe(EVENTS.dictationRequestMics, () => listener()),
  },
  permissions: {
    getSnapshot: () => invoke(IPC.permissionsSnapshot),
    requestOs: (kind) => invoke(IPC.permissionsRequestOs, kind),
    openOsSettings: (kind) => invoke(IPC.permissionsOpenOsSettings, kind),
    setSiteRule: (input) => invoke(IPC.permissionsSetSiteRule, input),
    resetSite: (origin) => invoke(IPC.permissionsResetSite, origin),
    clearAllSites: () => invoke(IPC.permissionsClearAllSites),
    clearActivity: () => invoke(IPC.permissionsClearActivity),
    onChanged: (listener) => subscribe(EVENTS.permissionsChanged, listener),
    onOsBlocked: (listener) => subscribe(EVENTS.permissionsOsBlocked, listener),
  },
  clips: {
    listSources: () => invoke(IPC.clipsListSources),
    startSpool: (input) => invoke(IPC.clipsStartSpool, input),
    appendChunk: (input) => invoke(IPC.clipsAppendChunk, input),
    saveThumbnail: (input) => invoke(IPC.clipsSaveThumbnail, input),
    finishSpool: (input) => invoke(IPC.clipsFinishSpool, input),
    markSpool: (input) => invoke(IPC.clipsMarkSpool, input),
    listSpools: () => invoke(IPC.clipsListSpools),
    uploadSpoolToPod: (input) => invoke(IPC.clipsUploadSpool, input),
    deleteSpool: (id) => invoke(IPC.clipsDeleteSpool, id),
    exportClip: (input) => invoke(IPC.clipsExport, input),
    updateHud: (state) => ipcRenderer.send(IPC.clipsUpdateHud, state),
    showCameraBubble: (input) => invoke(IPC.clipsShowBubble, input),
    pushCameraBubbleFrame: (frame) => ipcRenderer.send(IPC.clipsBubbleFrame, frame),
    hideCameraBubble: () => ipcRenderer.send(IPC.clipsHideBubble),
    onHudCommand: (listener) => subscribe(EVENTS.clipHudCommand, listener),
  },
  diagnostics: {
    bundle: () => invoke(IPC.diagnosticsBundle),
    openLogs: () => invoke(IPC.diagnosticsOpenLogs),
    memory: () => invoke(IPC.diagnosticsMemory),
  },
  telemetry: {
    get: () => invoke(IPC.telemetryGet),
    set: (enabled) => invoke(IPC.telemetrySet, enabled),
  },
  pointAsk: {
    configure: (input) => invoke(IPC.pointAskConfigure, input),
    start: () => invoke(IPC.pointAskStart),
    update: (input) => ipcRenderer.send(IPC.pointAskUpdate, input),
    onSubmit: (listener) => subscribe(EVENTS.pointAskSubmit, listener),
    onOpenThread: (listener) => subscribe(EVENTS.pointAskOpenThread, listener),
    onDictate: (listener) => subscribe(EVENTS.pointAskDictate, listener),
    onClosed: (listener) => subscribe(EVENTS.pointAskClosed, listener),
  },
  onShortcut: (listener) => subscribe(EVENTS.shortcut, listener),
  setNavShortcuts: (accelerators) => ipcRenderer.send(IPC.navShortcutsSet, [...accelerators]),
  deepLinks: {
    take: () => invoke(IPC.deepLinkTake),
    onLink: (listener) => subscribe(EVENTS.deepLink, listener),
  },
  popout: {
    open: (key) => invoke(IPC.popoutOpen, key),
    dock: (key) => invoke(IPC.popoutDock, key),
    list: () => invoke(IPC.popoutList),
    onChanged: (listener) => subscribe(EVENTS.popoutsChanged, listener),
  },
  navHistory: {
    input: (direction, source) => ipcRenderer.send(IPC.navHistoryInput, { direction, source }),
    onCommand: (listener) => subscribe(EVENTS.navHistory, listener),
  },
};

contextBridge.exposeInMainWorld("helmDesktop", bridge);
