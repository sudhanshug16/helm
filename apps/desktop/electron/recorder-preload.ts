/** The recorder panel's bridge: what there is to record, and one way to start. */
import { contextBridge, ipcRenderer } from "electron";
import type { HelmRecorderBridge } from "../src/lib/recorder-state";
import { EVENTS, IPC } from "./channels";

const bridge: HelmRecorderBridge = {
  get: () => ipcRenderer.invoke(IPC.recorderGet),
  sources: () => ipcRenderer.invoke(IPC.recorderSources),
  start: async (options) => {
    const error = await ipcRenderer.invoke(IPC.recorderStart, options) as string | undefined;
    if (error) throw new Error(error);
  },
  permission: (kind) => ipcRenderer.invoke(IPC.recorderPermission, kind),
  onShown: (listener) => {
    const heard = () => listener();
    ipcRenderer.on(EVENTS.recorderShown, heard);
    return () => { ipcRenderer.removeListener(EVENTS.recorderShown, heard); };
  },
  close: () => ipcRenderer.send(IPC.recorderClose),
};
contextBridge.exposeInMainWorld("helmRecorder", bridge);
