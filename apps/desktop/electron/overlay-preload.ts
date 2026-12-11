/**
 * Sandboxed preload for Helm's floating browser chrome overlays (`chrome-overlay.ts`).
 * Exposes exactly two calls to the overlay page: receive the latest render state, and report a
 * user action. The main process validates every action against the overlay's slot.
 */
import { contextBridge, ipcRenderer } from "electron";
import { EVENTS, IPC } from "./channels";

type Listener = (state: unknown) => void;
let latest: unknown;
let listener: Listener | undefined;

ipcRenderer.on(EVENTS.overlayState, (_event, state: unknown) => {
  latest = state;
  listener?.(state);
});

contextBridge.exposeInMainWorld("helmOverlay", {
  onState: (next: Listener) => {
    listener = next;
    if (latest !== undefined) next(latest);
  },
  send: (action: unknown) => ipcRenderer.send(IPC.overlayAction, action),
});
