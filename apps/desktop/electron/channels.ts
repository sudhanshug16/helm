/** IPC channel names shared by `main.ts` and `preload.ts`. */
export const IPC = {
  windowMinimize: "helm:window:minimize",
  windowToggleMaximize: "helm:window:toggle-maximize",
  windowClose: "helm:window:close",
  windowIsFullScreen: "helm:window:is-full-screen",
  showMenu: "helm:window:show-menu",
  /** Shell → main: subscribed to deep links; returns links buffered before the shell was ready. */
  deepLinkTake: "helm:deep-link:take",
  externalUrl: "helm:external-url",
  podsRead: "helm:pods:read",
  podsWrite: "helm:pods:write",
  localPodStatus: "helm:local-pod:status",
  localPodEnsure: "helm:local-pod:ensure",
  localPodStop: "helm:local-pod:stop",
  localPodForceRestart: "helm:local-pod:force-restart",
  cliStatus: "helm:cli:status",
  cliInstall: "helm:cli:install",
  clientInfo: "helm:updates:client-info",
  applyUpdate: "helm:updates:apply",
  browserList: "helm:browser:list",
  browserOpen: "helm:browser:open",
  browserOpenUrl: "helm:browser:open-url",
  browserClose: "helm:browser:close",
  browserUpdate: "helm:browser:update",
  browserNavigate: "helm:browser:navigate",
  browserBounds: "helm:browser:bounds",
  browserCaptureSnapshot: "helm:browser:capture-snapshot",
  browserFocusTab: "helm:browser:focus-tab",
  browserFocusShell: "helm:browser:focus-shell",
  browserDevTools: "helm:browser:devtools",
  browserSetApps: "helm:browser:set-apps",
  browserPopOut: "helm:browser:pop-out",
  browserDockBack: "helm:browser:dock-back",
  /** Shell → main: pop a Web App (`app:<id>`) or Helm section (`section:<id>`) out into its own window (see `src/lib/popout.ts`). */
  popoutOpen: "helm:popout:open",
  /** Shell → main: close a pop-out window and show its target in the main window again. */
  popoutDock: "helm:popout:dock",
  /** Shell → main: the live pop-out keys. */
  popoutList: "helm:popout:list",
  browserConnect: "helm:browser:connect",
  browserDisconnect: "helm:browser:disconnect",
  browserFind: "helm:browser:find",
  browserStopFind: "helm:browser:stop-find",
  browserSetZoom: "helm:browser:set-zoom",
  browserToggleMute: "helm:browser:toggle-mute",
  browserDuplicateTab: "helm:browser:duplicate-tab",
  browserReopenTab: "helm:browser:reopen-tab",
  browserCloseOthers: "helm:browser:close-others",
  browserCloseRight: "helm:browser:close-right",
  browserSleepTab: "helm:browser:sleep-tab",
  browserSleepIdleTabs: "helm:browser:sleep-idle-tabs",
  browserWrangleIdleTabs: "helm:browser:wrangle-idle-tabs",
  browserClosedTabsList: "helm:browser:closed-tabs:list",
  browserClosedTabsRestore: "helm:browser:closed-tabs:restore",
  browserClosedTabsRemove: "helm:browser:closed-tabs:remove",
  browserClosedTabsClear: "helm:browser:closed-tabs:clear",
  browserPrint: "helm:browser:print",
  browserTabMeta: "helm:browser:tab-meta",
  browserBookmarksList: "helm:browser:bookmarks:list",
  browserBookmarksToggle: "helm:browser:bookmarks:toggle",
  browserBookmarksUpdate: "helm:browser:bookmarks:update",
  browserBookmarksRemove: "helm:browser:bookmarks:remove",
  browserHistoryList: "helm:browser:history:list",
  browserHistoryDelete: "helm:browser:history:delete",
  browserHistoryClear: "helm:browser:history:clear",
  browserDownloadsList: "helm:browser:downloads:list",
  browserDownloadsAction: "helm:browser:downloads:action",
  browserPrefsGet: "helm:browser:prefs:get",
  browserPrefsSet: "helm:browser:prefs:set",
  browserGetDefaultStatus: "helm:browser:default-status",
  browserSetDefault: "helm:browser:set-default",
  browserOpenDefaultSettings: "helm:browser:open-default-settings",
  browserExtensionsList: "helm:browser:extensions:list",
  browserExtensionsLoadUnpacked: "helm:browser:extensions:load-unpacked",
  browserExtensionsSetEnabled: "helm:browser:extensions:set-enabled",
  browserExtensionsRemove: "helm:browser:extensions:remove",
  browserExtensionsOpenPopup: "helm:browser:extensions:open-popup",
  browserExtensionsOpenOptions: "helm:browser:extensions:open-options",
  browserExtensionsOpenMenu: "helm:browser:extensions:open-menu",
  /** Shell → main: show / hide / update a floating chrome overlay (Omnibox, Find, status pill). */
  browserOverlay: "helm:browser:overlay",
  /** Shell → main: pop up the native tab right-click menu. */
  browserTabContextMenu: "helm:browser:tab-context-menu",
  /** Shell → main: read the signed-in Slack session from open Slack tabs (for Helm's native Slack tools). */
  browserSlackSession: "helm:browser:slack-session",
  /** Overlay page → main: a user action inside a chrome overlay (validated against the overlay's slot). */
  overlayAction: "helm:overlay:action",
  tabNotification: "helm:tab:notification",
  /** Tab preload → main: ⌘← / ⌘→ / Alt+← / Alt+→ outside a text field, or a mouse Back / Forward button, on a page (tab history). */
  tabNavHistory: "helm:tab:nav-history",
  /** Shell → main: a mouse Back / Forward button or BrowserBack / BrowserForward key on the shell (de-duplicated against `app-command`). */
  navHistoryInput: "helm:nav-history:input",
  /** Shell → main: user-configured in-app navigation accelerators that native browser tabs & overlays must forward back to the shell. */
  navShortcutsSet: "helm:nav-shortcuts:set",
  tabBadge: "helm:tab:badge",
  /** Tab preload → main (sync): Helm's focus state for the page that is starting (see tab-focus-state.ts). */
  tabFocusQuery: "helm:tab:focus-query",
  appBadge: "helm:app:badge",
  dictationConfigureShortcut: "helm:dictation:configure-shortcut",
  dictationUpdateHud: "helm:dictation:update-hud",
  dictationStartSpool: "helm:dictation:start-spool",
  dictationAppendChunk: "helm:dictation:append-chunk",
  dictationFinishSpool: "helm:dictation:finish-spool",
  dictationMarkSpool: "helm:dictation:mark-spool",
  dictationListSpools: "helm:dictation:list-spools",
  dictationReadSpool: "helm:dictation:read-spool",
  dictationDeleteSpool: "helm:dictation:delete-spool",
  dictationInsertText: "helm:dictation:insert-text",
  dictationPermissions: "helm:dictation:permissions",
  dictationRequestPermission: "helm:dictation:request-permission",
  /** Dictation Pill page → main: drag layout / mic picker actions (validated against the HUD window). */
  dictationHudAction: "helm:dictation:hud-action",
  permissionsSnapshot: "helm:permissions:snapshot",
  permissionsRequestOs: "helm:permissions:request-os",
  permissionsOpenOsSettings: "helm:permissions:open-os-settings",
  permissionsSetSiteRule: "helm:permissions:set-site-rule",
  permissionsResetSite: "helm:permissions:reset-site",
  permissionsClearAllSites: "helm:permissions:clear-all-sites",
  permissionsClearActivity: "helm:permissions:clear-activity",
  clipsStartSpool: "helm:clips:start-spool",
  clipsAppendChunk: "helm:clips:append-chunk",
  clipsSaveThumbnail: "helm:clips:save-thumbnail",
  clipsFinishSpool: "helm:clips:finish-spool",
  clipsMarkSpool: "helm:clips:mark-spool",
  clipsListSpools: "helm:clips:list-spools",
  clipsUploadSpool: "helm:clips:upload-spool",
  clipsDeleteSpool: "helm:clips:delete-spool",
  clipsOpen: "helm:clips:open",
  clipsCopyLink: "helm:clips:copy-link",
  clipsUpdateHud: "helm:clips:update-hud",
  clipsShowBubble: "helm:clips:show-bubble",
  clipsBubbleFrame: "helm:clips:bubble-frame",
  clipsHideBubble: "helm:clips:hide-bubble",
  diagnosticsBundle: "helm:diagnostics:bundle",
  diagnosticsOpenLogs: "helm:diagnostics:open-logs",
  diagnosticsMemory: "helm:diagnostics:memory",
  cloudFolderOpen: "helm:cloud-folder:open",
  telemetryGet: "helm:telemetry:get",
  telemetrySet: "helm:telemetry:set",
  /** Shell → main: register / update the Point & Ask hotkey, agents and theme. */
  /** The setup window (electron/setup-preload.ts). */
  setupGet: "helm:setup:get",
  setupAct: "helm:setup:act",
  /** The recorder panel (electron/recorder-preload.ts). */
  recorderGet: "helm:recorder:get",
  recorderSources: "helm:recorder:sources",
  recorderStart: "helm:recorder:start",
  recorderPermission: "helm:recorder:permission",
  recorderClose: "helm:recorder:close",
  /** Hidden page → main: a line for the person, shown as a notification. */
  appNotice: "helm:app:notice",
  /** Hidden page → main: whether a newer Helm is there, for the menu bar item. */
  updateState: "helm:updates:state",
  /** Hidden page → main: the answer to `EVENTS.ardiaCall`. */
  ardiaAnswer: "helm:ardia:answer",
  pointAskConfigure: "helm:point-ask:configure",
  /** Shell → main: start pointing (Command Palette). */
  pointAskStart: "helm:point-ask:start",
  /** Shell → main: live mini-chat snapshot / dictated text for an open Point & Ask popover. */
  pointAskUpdate: "helm:point-ask:update",
  /** Point overlay / popover page → main: one operation (validated against the sender window). */
  screenPointInvoke: "helm:screen-point:invoke",
} as const;

/** Main → renderer events. */
export const EVENTS = {
  tabsChanged: "helm-browser-tabs-changed",
  appRoute: "helm-browser-app-route",
  notification: "helm-browser-notification",
  appBadgeChanged: "helm-browser-app-badge",
  /** Legacy: popped-out Web App ids (`string[]`); `popoutsChanged` carries every pop-out key. */
  appPopoutChanged: "helm-browser-app-popout",
  /** Main → every shell window: the live pop-out keys (`PopoutKey[]`). */
  popoutsChanged: "helm-popouts-changed",
  appTrayDisabled: "helm-browser-app-tray-disabled",
  browserFindResult: "helm-browser-find-result",
  browserTabMetaChanged: "helm-browser-tab-meta",
  browserBookmarksChanged: "helm-browser-bookmarks-changed",
  browserDownloadsChanged: "helm-browser-downloads-changed",
  browserClosedTabsChanged: "helm-browser-closed-tabs-changed",
  browserPrefsChanged: "helm-browser-prefs-changed",
  browserExtensionsChanged: "helm-browser-extensions-changed",
  browserTargetUrl: "helm-browser-target-url",
  browserOpenSection: "helm-browser-open-section",
  /** ⇧⌘C / Ctrl+Shift+C copied a focused main-window tab's URL in the main process: show the "Copied URL" toast. */
  browserUrlCopied: "helm-browser-url-copied",
  /** A user action inside a floating chrome overlay, relayed to the shell that owns its state. */
  browserOverlayAction: "helm-browser-overlay-action",
  /** An item picked from the native tab right-click menu. */
  browserTabContextAction: "helm-browser-tab-context-action",
  /** A visible native tab received focus (used to sync active pane highlight in Split Tabs). */
  browserTabFocused: "helm-browser-tab-focused",
  /** Webpage right-click → Open Link in Split Tab: pair `targetTabId` beside `sourceTabId` / `sourceAppId`. */
  browserOpenSplit: "helm-browser-open-split",
  /** Main → shell: a Slack tab's signed-in session appeared or changed (payload holds secrets: forward to the pod only). */
  slackSessionDetected: "helm-slack-session-detected",
  /** Main → overlay page: the latest render state. */
  overlayState: "helm-overlay-state",
  tabNotificationClick: "helm-tab-notification-click",
  tabTargetUrl: "helm-tab-target-url",
  /** Main → tab preload: whether the page is really focused (host window key + tab on screen + tab holds focus). */
  tabFocusState: "helm-tab-focus-state",
  dictationToggle: "helm-dictation-toggle",
  dictationCancel: "helm-dictation-cancel",
  /** Main → shell: a mic was picked in the Dictation Pill (`{ deviceId: string | null }`). */
  dictationSelectMic: "helm-dictation-select-mic",
  /** Main → shell: the pill's mic list opened; refresh the connected inputs. */
  dictationRequestMics: "helm-dictation-request-mics",
  /** Main → Dictation Pill page: the latest render state. */
  dictationHudState: "helm-dictation-hud-state",
  permissionsChanged: "helm-permissions-changed",
  permissionsOsBlocked: "helm-permissions-os-blocked",
  clipHudCommand: "helm-clip-hud-command",
  updateProgress: "helm-client-update-progress",
  shortcut: "helm-shell-shortcut",
  /** Main → shell: step the app-wide navigation stack (`{ direction }`); never a tab's page history. */
  navHistory: "helm-nav-history",
  /** Main → shell: send a Point & Ask question (the shell owns the pod connection). */
  setupChanged: "helm-setup-changed",
  /** The recorder panel came on screen or was brought forward. */
  recorderShown: "helm-recorder-shown",
  ardiaCall: "helm-ardia-call",
  pointAskSubmit: "helm-point-ask-submit",
  /** Main → shell: open a Point & Ask thread in Helm. */
  pointAskOpenThread: "helm-point-ask-open-thread",
  /** Main → shell: toggle dictation into the Point & Ask composer. */
  pointAskDictate: "helm-point-ask-dictate",
  /** Main → shell: the floating popover closed (stop pushing updates). */
  pointAskClosed: "helm-point-ask-closed",
  /** Main → Point overlay / popover page: the latest render state. */
  screenPointState: "helm-screen-point-state",
  /** Main → shell: a `helm://chat/...` link was opened (`{ url }`). */
  deepLink: "helm-deep-link",
  /** Main → shell: the window entered or left OS fullscreen (macOS hides traffic lights in fullscreen). */
  windowFullScreenChanged: "helm-window-full-screen-changed",
} as const;
