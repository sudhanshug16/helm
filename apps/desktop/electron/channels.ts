/** IPC channel names shared by `main.ts` and `preload.ts`. */
export const IPC = {
  podsRead: "helm:pods:read",
  podsWrite: "helm:pods:write",
  clientInfo: "helm:updates:client-info",
  applyUpdate: "helm:updates:apply",
  appNews: "helm:app:news",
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
  /** Dictation Pill page → main: drag layout / mic picker actions (validated against the HUD window). */
  dictationHudAction: "helm:dictation:hud-action",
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
  telemetryGet: "helm:telemetry:get",
  /** The setup window (electron/setup-preload.ts). */
  setupGet: "helm:setup:get",
  setupAct: "helm:setup:act",
  /** The recorder panel (electron/recorder-preload.ts). */
  recorderGet: "helm:recorder:get",
  recorderSources: "helm:recorder:sources",
  recorderStart: "helm:recorder:start",
  recorderPermission: "helm:recorder:permission",
  recorderClose: "helm:recorder:close",
  /** The search panel (electron/search-preload.ts). */
  searchFind: "helm:search:find",
  searchChoose: "helm:search:choose",
  searchClose: "helm:search:close",
  /** Hidden page → main: a line for the person, shown as a notification. */
  appNotice: "helm:app:notice",
  noticeRead: "helm:app:notice-read",
  noticeAnswered: "helm:app:notice-answered",
  /** Hidden page → main: whether a newer Helm is there, for the menu bar item. */
  updateState: "helm:updates:state",
  /** Hidden page → main: the answer to `EVENTS.ardiaCall`. */
  ardiaAnswer: "helm:ardia:answer",
  /** Hidden page → main: register / update the Point & Ask hotkey, agents and theme. */
  pointAskConfigure: "helm:point-ask:configure",
  /** Hidden page → main: live mini-chat snapshot / dictated text for an open Point & Ask popover. */
  pointAskUpdate: "helm:point-ask:update",
  /** Point overlay / popover page → main: one operation (validated against the sender window). */
  screenPointInvoke: "helm:screen-point:invoke",
} as const;

/** Main → renderer events. */
export const EVENTS = {
  /** To the search panel: the browser's tabs, then its bookmarks, Helm's own things, and that it is gone. */
  searchOpen: "helm:search:open",
  searchMore: "helm:search:more",
  searchItems: "helm:search:items",
  searchClosed: "helm:search:closed",
  dictationToggle: "helm-dictation-toggle",
  dictationCancel: "helm-dictation-cancel",
  /** Main → hidden page: a mic was picked in the Dictation Pill (`{ deviceId: string | null }`). */
  dictationSelectMic: "helm-dictation-select-mic",
  /** Main → hidden page: the pill's mic list opened; refresh the connected inputs. */
  dictationRequestMics: "helm-dictation-request-mics",
  /** Main → Dictation Pill page: the latest render state. */
  dictationHudState: "helm-dictation-hud-state",
  clipHudCommand: "helm-clip-hud-command",
  updateProgress: "helm-client-update-progress",
  setupChanged: "helm-setup-changed",
  /** The recorder panel came on screen or was brought forward. */
  recorderShown: "helm-recorder-shown",
  ardiaCall: "helm-ardia-call",
  /** Main → hidden page: send a Point & Ask question (it owns the pod connection). */
  pointAskSubmit: "helm-point-ask-submit",
  /** Main → hidden page: toggle dictation into the Point & Ask composer. */
  pointAskDictate: "helm-point-ask-dictate",
  /** Main → hidden page: the floating popover closed (stop pushing updates). */
  pointAskClosed: "helm-point-ask-closed",
  /** Main → Point overlay / popover page: the latest render state. */
  screenPointState: "helm-screen-point-state",
} as const;
