import { z } from "zod";
import { ThreadId } from "./ids";

/**
 * What a Helm page in a browser may ask the Helm app on this computer to do. helmd relays these and nothing else, and
 * the app checks the same list again.
 *
 * Never add a call that starts or stops the microphone, a screen capture or a recording, returns captured data, types
 * into another app, or opens an address, file or update the caller names. Those start only from the app itself (a hotkey,
 * its menu, its own windows), so that a page or program that gets this far cannot borrow the app's macOS permissions.
 */
const None = z.object({}).strict();
const Os = z.object({ kind: z.enum(["microphone", "camera", "screen", "accessibility", "notifications"]) }).strict();
export const DESKTOP_CALLS = {
  "app.status": None,
  "app.setMode": z.object({ ardia: z.boolean() }).strict(),
  "permissions.get": None,
  "permissions.request": Os,
  "permissions.openSettings": Os,
  "dictation.sync": None,
  "pointAsk.get": None,
  "pointAsk.set": z.object({ enabled: z.boolean(), shortcut: z.string().max(64) }).strict(),
  "pointAsk.start": None,
  "cli.status": None,
  "cli.install": None,
  "logs.open": None,
} as const;
export type DesktopCall = keyof typeof DESKTOP_CALLS;
export const isDesktopCall = (name: unknown): name is DesktopCall => typeof name === "string" && Object.hasOwn(DESKTOP_CALLS, name);

/** Header with the key the Helm app made when it was added to the browser. The app checks it; helmd passes it on. */
export const APP_KEY_HEADER = "x-helm-app-key";

/** Helm app → its own helmd, over `/ws/desktop`. */
export const DesktopLinkUp = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), token: z.string().min(1), version: z.string().max(64), platform: z.string().max(32) }),
  z.object({ type: z.literal("result"), id: z.string(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(2000).optional() }),
  z.object({ type: z.literal("show_chat"), id: z.string().min(1).max(64), threadId: ThreadId }),
]);
export type DesktopLinkUp = z.infer<typeof DesktopLinkUp>;

/** helmd → Helm app. */
export type DesktopLinkDown =
  | { type: "ready" }
  | { type: "call"; id: string; method: DesktopCall; params: unknown; key: string }
  /** Whether Helm's browser plugin is switched on and connected. */
  | { type: "browser"; connected: boolean }
  /** A browser plugin has put that chat on screen. */
  | { type: "shown"; id: string };

export interface DesktopLinkStatus { connected: boolean; version?: string; platform?: string }
