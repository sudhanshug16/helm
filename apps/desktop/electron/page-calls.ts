/**
 * What Helm's pages in Ardia may ask for, beyond what `main.ts` answers itself: see `DESKTOP_CALLS` in `@helm/protocol`.
 * Everything here changes a setting, reports a state without anything captured, or opens a folder the page cannot name.
 */
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { DesktopDiagnosticsBundle } from "../src/lib/desktop-bridge";
import type { AppCallHandlers } from "./app-link";
import { diag } from "./diagnostics";
import type { TelemetryController } from "./telemetry";
import type { SearchMore, SearchOpening } from "../src/lib/search-state";

export interface PageCallDeps {
  /** Asks the hidden page, which answers in `src/lib/ardia-app.ts`. */
  askShell: (method: string, params: unknown) => Promise<unknown>;
  telemetry: Pick<TelemetryController, "status" | "setEnabled">;
  /** The redacted bundle behind `diagnostics.get`. */
  diagnostics: () => DesktopDiagnosticsBundle;
  /** Where helmd keeps the synced folder: {@link helmdCloudFolder}. */
  cloudFolder: () => Promise<string>;
  /** Opens the recorder panel. It records nothing: that takes a press in the panel. */
  openRecorder: () => { recording: boolean };
  exportClip: (input: { id: string; format: "webm" | "mp4"; trimStartMs?: number; trimEndMs?: number }) => Promise<{ ok: true }>;
  search: { toggle: (opening: SearchOpening) => Promise<{ open: boolean }>; more: (more: SearchMore) => void };
  /** Opens an address in Ardia; false when Ardia didn't open. */
  openArdia: (url: string) => Promise<boolean>;
  /** `shell.openPath`: resolves to an error text, empty when it worked. */
  openPath: (path: string) => Promise<string>;
  /** `shell.showItemInFolder`. */
  reveal: (path: string) => void;
}

export type PageCall = "hotkeys.pause" | "recordings.list" | "recordings.retry" | "recordings.delete" | "microphone.get" | "microphone.set" | "microphone.name" | "microphone.forget"
  | "recorder.open" | "clips.export" | "telemetry.get" | "telemetry.set" | "diagnostics.get" | "cloudFolder.open" | "browserSettings.open" | "search.open" | "search.more" | "chat.onScreen";

export function pageCalls(deps: PageCallDeps): Pick<AppCallHandlers, PageCall> {
  const ask = (method: PageCall) => (params: unknown) => deps.askShell(method, params);
  return {
    "hotkeys.pause": ask("hotkeys.pause"),
    "recordings.list": ask("recordings.list"),
    "recordings.retry": ask("recordings.retry"),
    "recordings.delete": ask("recordings.delete"),
    "microphone.get": ask("microphone.get"),
    "microphone.set": ask("microphone.set"),
    "microphone.name": ask("microphone.name"),
    "microphone.forget": ask("microphone.forget"),
    "recorder.open": () => deps.openRecorder(),
    "clips.export": (input: Parameters<PageCallDeps["exportClip"]>[0]) => deps.exportClip(input),
    "telemetry.get": () => deps.telemetry.status(),
    "telemetry.set": ({ enabled }: { enabled: boolean }) => deps.telemetry.setEnabled(enabled),
    "diagnostics.get": () => deps.diagnostics(),
    "chat.onScreen": ask("chat.onScreen"),
    "search.open": (opening: SearchOpening) => deps.search.toggle(opening),
    "search.more": (more: SearchMore) => { deps.search.more(more); return { ok: true }; },
    "browserSettings.open": async () => {
      if (!(await deps.openArdia("ardia://settings"))) throw new Error("Ardia didn't open its settings.");
      return { ok: true };
    },
    "cloudFolder.open": async () => {
      const folder = await deps.cloudFolder();
      let real: string;
      try {
        mkdirSync(folder, { recursive: true });
        real = realpathSync(folder);
        if (!statSync(real).isDirectory()) throw new Error("not a folder");
      } catch (error) {
        diag.warn("app", "could not open cloud folder", { error });
        throw new Error("The Cloud folder is not there.");
      }
      // helmd's settings name this folder, and pages can change those. On a Mac a "folder" may be an app: show it, never start it.
      if (basename(real).includes(".")) { deps.reveal(real); return { ok: true }; }
      const error = await deps.openPath(real);
      if (error) { diag.warn("app", "could not open cloud folder", { error }); throw new Error("The Cloud folder could not be opened."); }
      return { ok: true };
    },
  };
}

/** Asks this computer's helmd where its synced folder is. */
export async function helmdCloudFolder(origin: string, token: string | undefined): Promise<string> {
  const answer = await fetch(`${origin}/api/rpc`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ id: "cloud-folder", method: "hub.files.status", params: {} }),
  }).then((response) => response.json(), () => undefined) as { result?: { folderPath?: unknown } } | undefined;
  const folder = answer?.result?.folderPath;
  if (typeof folder !== "string" || !isAbsolute(folder)) throw new Error("Helm could not tell where the Cloud folder is.");
  return folder;
}
