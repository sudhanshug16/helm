/**
 * Sandboxed preload for the floating Dictation Pill (`dictation.ts`). Exposes exactly two calls:
 * receive the latest render state, and report one action (drag layout, open / close the mic list,
 * pick a mic). The main process only accepts actions from its own HUD window and validates each.
 */
import { contextBridge, ipcRenderer } from "electron";
import { EVENTS, IPC } from "./channels";

type Listener = (state: unknown) => void;
let latest: unknown;
let listener: Listener | undefined;

ipcRenderer.on(EVENTS.dictationHudState, (_event, state: unknown) => {
  latest = state;
  listener?.(state);
});

contextBridge.exposeInMainWorld("helmDictationHud", {
  onState: (next: Listener) => {
    listener = next;
    if (latest !== undefined) next(latest);
  },
  action: (op: string, payload: Record<string, unknown> = {}) => {
    ipcRenderer.send(IPC.dictationHudAction, { ...(payload && typeof payload === "object" ? payload : {}), op: String(op) });
  },
});
