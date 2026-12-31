/** The search panel's bridge. */
import { contextBridge, ipcRenderer } from "electron";
import type { HelmSearchBridge } from "../src/lib/search-state";
import { EVENTS, IPC } from "./channels";

const on = (channel: string) => (run: (value: any) => void) => { ipcRenderer.on(channel, (_event, value) => run(value)); };
contextBridge.exposeInMainWorld("helmSearch", {
  onOpen: on(EVENTS.searchOpen), onMore: on(EVENTS.searchMore), onItems: on(EVENTS.searchItems), onClose: on(EVENTS.searchClosed),
  find: (typed) => ipcRenderer.invoke(IPC.searchFind, typed),
  choose: (target) => ipcRenderer.send(IPC.searchChoose, target),
  close: () => ipcRenderer.send(IPC.searchClose),
} satisfies HelmSearchBridge);
