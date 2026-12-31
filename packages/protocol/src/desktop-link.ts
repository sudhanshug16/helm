import { z } from "zod";
import { ClipId } from "./clips";
import { ThreadId } from "./ids";

/**
 * What a Helm page in a browser may ask the Helm app on this computer to do. helmd relays these and nothing else, and
 * the app checks the same list again.
 *
 * Never add a call that starts or stops the microphone, a screen capture or a recording, returns captured data, types
 * into another app, or opens an address, file or update the caller names. Those start only from the app itself (a hotkey,
 * its menu), so that a page or program that gets this far cannot borrow the app's macOS permissions.
 */
const None = z.object({}).strict();
const Os = z.object({ kind: z.enum(["microphone", "camera", "screen", "accessibility", "notifications"]) }).strict();
const Recording = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/) }).strict();
export const DESKTOP_CALLS = {
  "app.status": None,
  "permissions.get": None,
  "permissions.request": Os,
  "permissions.openSettings": Os,
  "dictation.sync": None,
  /** Whether the hotkey works, and what it needs if not. */
  "dictation.hotkey": None,
  /** While a page records a new hotkey. Ends by itself after a few seconds. */
  "hotkeys.pause": z.object({ on: z.boolean() }).strict(),
  /** Dictations kept on this computer because they could not be transcribed: time, length and reason, never sound or words. */
  "recordings.list": None,
  "recordings.retry": Recording,
  "recordings.delete": Recording,
  /** Which microphone dictation should prefer. Only names; nothing listens. */
  "microphone.get": None,
  "microphone.set": z.union([z.object({ deviceId: z.string().min(1).max(256).nullable() }).strict(), z.object({ setup: z.string().min(1).max(64) }).strict()]),
  /** Keeps a microphone under a name, such as "Home", and chooses it. */
  "microphone.name": z.object({ name: z.string().trim().min(1).max(40), deviceId: z.string().min(1).max(256) }).strict(),
  "microphone.forget": z.object({ setup: z.string().min(1).max(64) }).strict(),
  "pointAsk.get": None,
  "pointAsk.set": z.object({ enabled: z.boolean(), shortcut: z.string().max(64) }).strict(),
  "pointAsk.start": None,
  /** Opens the app's own recorder panel, or brings it forward. Recording starts only with a press inside that panel. */
  "recorder.open": None,
  /** Saves a clip the page shows as a file. The app asks where in a dialog of its own and reads the clip from its own helmd. */
  "clips.export": z.object({
    id: ClipId, format: z.enum(["webm", "mp4"]), trimStartMs: z.number().int().nonnegative().optional(), trimEndMs: z.number().int().positive().optional(),
  }).strict(),
  "cli.status": None,
  "cli.install": None,
  "logs.open": None,
  "telemetry.get": None,
  "telemetry.set": z.object({ enabled: z.boolean() }).strict(),
  "diagnostics.get": None,
  "cloudFolder.open": None,
  /** Ardia's own settings window, and nothing the page could name. */
  "browserSettings.open": None,
  /** A chat page: the chat it shows waits for the person, or no longer does. Its notification isn't needed then. */
  "chat.onScreen": z.object({ threadId: ThreadId, on: z.boolean() }).strict(),
  /**
   * Opens the search panel over the browser window that asks, or closes it. The plugin hands over the tabs with it, because
   * nothing may be able to ask the browser for them. They are relayed, never stored or logged, and gone when the panel closes.
   * `frame`: where that window is, x, y, width and height. `sent`: when the key was pressed, on this computer's clock.
   */
  "search.open": z.object({
    sent: z.number(),
    frame: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), dark: z.boolean(),
    tabs: z.array(z.object({ id: z.string().min(1).max(100), title: z.string().max(300), url: z.string().max(2000), at: z.number().optional(), here: z.boolean().optional() }).strict()).max(3000),
  }).strict(),
  /** What the browser takes a moment to read: its bookmarks, and when Helm's own pages were last visited. */
  "search.more": z.object({
    bookmarks: z.array(z.object({ id: z.string().min(1).max(100), title: z.string().max(300), url: z.string().max(2000) }).strict()).max(5000),
    visits: z.array(z.object({ url: z.string().max(2000), at: z.number() }).strict()).max(500),
  }).strict(),
} as const;
/** Answer to `recordings.list`. */
export interface SavedRecording { id: string; createdAt: string; durationMs: number; status: "recording" | "pending" | "completed" | "failed"; error?: string; busy?: boolean }
/** Answer to the `microphone` calls. No `chosen`: Helm picks. `setup`: chosen by name, and kept whatever else is plugged in. */
export interface MicrophoneChoice {
  devices: { deviceId: string; label: string }[];
  setups: { id: string; name: string; label: string }[];
  chosen?: { label: string; deviceId?: string; setup?: string };
}
/** Answer to `dictation.hotkey`. `permission`: macOS doesn't let Helm hear it yet. `restart`: it does, but only after Helm was opened again. `unusable`: this key can't work on this computer. */
export interface DictationHotkey { shortcut: string; state: "off" | "on" | "permission" | "restart" | "failed" | "unusable"; error?: string }
export type DesktopCall = keyof typeof DESKTOP_CALLS;
export const isDesktopCall = (name: unknown): name is DesktopCall => typeof name === "string" && Object.hasOwn(DESKTOP_CALLS, name);

/** Header with the key the Helm app made when it was added to the browser. The app checks it; helmd passes it on. */
export const APP_KEY_HEADER = "x-helm-app-key";

/** Helm app → its own helmd, over `/ws/desktop`. */
export const DesktopLinkUp = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), token: z.string().min(1), version: z.string().max(64), platform: z.string().max(32) }),
  /** An open tab or a bookmark, by the id the plugin gave with `search.open` or `search.more`. */
  z.object({ type: z.literal("show_tab"), id: z.string().min(1).max(64), tab: z.string().min(1).max(100) }),
  z.object({ type: z.literal("result"), id: z.string(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().max(2000).optional() }),
  z.object({ type: z.literal("show_chat"), id: z.string().min(1).max(64), threadId: ThreadId }),
  /** One of Helm's own pages: the part of its address after the host (`placeUrl` in the app). */
  z.object({ type: z.literal("show_page"), id: z.string().min(1).max(64), path: z.string().max(500).regex(/^\/app\/\?popout=section:[a-z]+&bare=1(#\S*)?$/) }),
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
