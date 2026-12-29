/** The setup window's bridge: it can read what is missing and press the buttons, nothing else. */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { HelmSetupBridge, SetupView } from "../src/lib/setup-state";
import { EVENTS, IPC } from "./channels";

const bridge: HelmSetupBridge = {
  get: () => ipcRenderer.invoke(IPC.setupGet),
  onChange: (listener) => {
    const handler = (_event: IpcRendererEvent, view: SetupView) => listener(view);
    ipcRenderer.on(EVENTS.setupChanged, handler);
    return () => { ipcRenderer.removeListener(EVENTS.setupChanged, handler); };
  },
  act: async (action) => {
    const error = await ipcRenderer.invoke(IPC.setupAct, action) as string | undefined;
    if (error) throw new Error(error);
  },
};
contextBridge.exposeInMainWorld("helmSetup", bridge);
