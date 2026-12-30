/**
 * Exposes the typed `window.helmDesktop` bridge (`src/lib/desktop-bridge.ts`)
 * to the hidden page (`src/background.ts`). Only these narrow calls cross the context boundary; the
 * renderer never sees `ipcRenderer` itself.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
// Exposes `window.__SENTRY_IPC__` (classic IPC) so the renderer SDK can forward
// scrubbed events to the main process. Shell frame only; inert unless the
// renderer initializes Sentry.
import "@sentry/electron/preload";
import type { HiddenPageBridge } from "../src/lib/desktop-bridge";
import { EVENTS, IPC } from "./channels";

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.removeListener(channel, handler); };
}

const invoke = <T>(channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args) as Promise<T>;

const bridge: HiddenPageBridge = {
  platform: process.platform,
  pods: {
    read: () => invoke(IPC.podsRead),
    write: (configJson) => invoke(IPC.podsWrite, configJson),
  },
  updates: {
    clientInfo: () => invoke(IPC.clientInfo),
    apply: (input) => invoke(IPC.applyUpdate, input),
    onProgress: (listener) => subscribe(EVENTS.updateProgress, listener),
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
  clips: {
    startSpool: (input) => invoke(IPC.clipsStartSpool, input),
    appendChunk: (input) => invoke(IPC.clipsAppendChunk, input),
    saveThumbnail: (input) => invoke(IPC.clipsSaveThumbnail, input),
    finishSpool: (input) => invoke(IPC.clipsFinishSpool, input),
    markSpool: (input) => invoke(IPC.clipsMarkSpool, input),
    listSpools: () => invoke(IPC.clipsListSpools),
    uploadSpool: (id) => invoke(IPC.clipsUploadSpool, id),
    deleteSpool: (id) => invoke(IPC.clipsDeleteSpool, id),
    openClip: (id) => ipcRenderer.send(IPC.clipsOpen, id),
    copyLink: (url) => invoke(IPC.clipsCopyLink, url),
    updateHud: (state) => ipcRenderer.send(IPC.clipsUpdateHud, state),
    showCameraBubble: (input) => invoke(IPC.clipsShowBubble, input),
    pushCameraBubbleFrame: (frame) => ipcRenderer.send(IPC.clipsBubbleFrame, frame),
    hideCameraBubble: () => ipcRenderer.send(IPC.clipsHideBubble),
    onHudCommand: (listener) => subscribe(EVENTS.clipHudCommand, listener),
  },
  permissions: {
    getSnapshot: () => invoke(IPC.permissionsSnapshot),
    requestOs: (kind) => invoke(IPC.permissionsRequestOs, kind),
    openOsSettings: (kind) => invoke(IPC.permissionsOpenOsSettings, kind),
  },
  telemetry: {
    get: () => invoke(IPC.telemetryGet),
    set: (enabled) => invoke(IPC.telemetrySet, enabled),
  },
  ardia: {
    onCall: (listener) => subscribe(EVENTS.ardiaCall, listener),
    answer: (input) => ipcRenderer.send(IPC.ardiaAnswer, input),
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
  setUpdate: (update) => ipcRenderer.send(IPC.updateState, update),
  setAppBadge: (count) => ipcRenderer.send(IPC.appBadge, count),
  notice: (text) => ipcRenderer.send(IPC.appNotice, text),
};

contextBridge.exposeInMainWorld("helmDesktop", bridge);
