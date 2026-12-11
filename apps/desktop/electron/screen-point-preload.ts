/**
 * Sandboxed preload for the Point & Ask overlay and floating composer / mini-chat
 * (`screen-point.ts`, pages in `screen-point-html.ts`). Exposes exactly two calls: receive the
 * latest render state, and invoke one operation. The main process validates the sender (only its
 * own overlay / popover windows) and every operation's payload.
 */
import { contextBridge, ipcRenderer } from "electron";
import { EVENTS, IPC } from "./channels";

type Listener = (state: unknown) => void;
let latest: unknown;
let listener: Listener | undefined;

ipcRenderer.on(EVENTS.screenPointState, (_event, state: unknown) => {
  latest = state;
  listener?.(state);
});

contextBridge.exposeInMainWorld("helmPoint", {
  onState: (next: Listener) => {
    listener = next;
    if (latest !== undefined) next(latest);
  },
  invoke: (op: string, payload: Record<string, unknown> = {}) =>
    ipcRenderer.invoke(IPC.screenPointInvoke, { ...(payload && typeof payload === "object" ? payload : {}), op: String(op) }),
});
