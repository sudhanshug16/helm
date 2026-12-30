/**
 * The recorder panel: choose what to record and press Record. A window of the app's own, opened by the menu bar item, the
 * hotkey or the Record button on the Clips page, and gone afterwards. The hidden page records (`src/lib/clip-recorder.ts`).
 *
 * A recording starts only with a press in here. A page can open this panel, so for a moment after it appears a press does
 * nothing: a click meant for the page underneath must not start one.
 */
import { desktopCapturer, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import type { ClipRecordOptions } from "../src/lib/clip-recorder";
import type { DesktopClipSource } from "../src/lib/desktop-bridge";
import type { RecorderDevices, RecorderPermission, RecorderView } from "../src/lib/recorder-state";
import { EVENTS, IPC } from "./channels";
import { diag } from "./diagnostics";

export const PRESS_GUARD_MS = 500;
/** A camera, or a prompt of the system, that takes longer than this is given up on. */
export const START_MS = 60_000;

export interface ClipPanelHost {
  platform: string;
  createWindow: () => BrowserWindow;
  ask: (method: "clips.devices" | "clips.start", params: unknown, timeoutMs?: number) => Promise<unknown>;
  permissions: () => RecorderView["os"];
  requestPermission: (kind: RecorderPermission) => Promise<RecorderView["os"]>;
  /** Windows of the app itself, which are not offered. */
  ownSources: () => string[];
  recording: () => boolean;
  /** Gives up a start the page has not answered. */
  cancel: () => void;
  /** An update is about to restart the app. */
  updating?: () => boolean;
  startMs?: number;
  now?: () => number;
}

export class ClipPanel {
  private win?: BrowserWindow;
  private shownAt = 0;
  private starting = false;
  constructor(private readonly host: ClipPanelHost) {}

  private get now(): number { return (this.host.now ?? Date.now)(); }
  get open(): boolean { return !!this.win && !this.win.isDestroyed(); }

  /** Opens it, or brings it forward. Never records. */
  show(): { recording: boolean } {
    if (this.host.updating?.()) throw new Error("Helm is being updated. Try again in a moment.");
    if (this.host.recording() || this.starting) return { recording: true };
    if (this.open) this.reveal(this.win!);
    else {
      const win = this.host.createWindow();
      win.on("closed", () => { if (this.win === win) this.win = undefined; });
      win.once("ready-to-show", () => { if (!this.starting) this.reveal(win); });
      this.win = win;
    }
    return { recording: false };
  }

  private reveal(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    // Also when it was open already: the page may have brought it forward under the pointer.
    this.shownAt = this.now;
    // Takes the keyboard off its buttons before the panel gets it.
    win.webContents.send(EVENTS.recorderShown);
    win.setAlwaysOnTop(true, "floating");
    win.show();
    win.focus();
  }

  close(): void { if (this.open) this.win!.destroy(); this.win = undefined; }

  async view(): Promise<RecorderView> {
    const devices = await this.host.ask("clips.devices", {}).catch((error: unknown) => {
      diag.warn("clips", "could not list microphones and cameras", { error });
      return { microphones: [], cameras: [] };
    }) as RecorderDevices;
    return { ...devices, platform: this.host.platform, os: this.host.permissions() };
  }

  async sources(): Promise<DesktopClipSource[]> {
    // Asking macOS for pictures before it was allowed would open its prompt by itself.
    if (this.host.platform === "darwin" && this.host.permissions().screen !== "granted") return [];
    const own = new Set(this.host.ownSources());
    return (await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false }))
      .filter((source) => source.name && !own.has(source.id))
      .map((source) => ({
        id: source.id, name: source.name, kind: source.id.startsWith("screen:") ? "screen" : "window",
        thumbnailDataUrl: source.thumbnail.isEmpty() ? "" : source.thumbnail.toDataURL(), ...(source.display_id && { displayId: source.display_id }),
      }));
  }

  async start(options: ClipRecordOptions): Promise<void> {
    if (this.starting || !this.open || !this.win!.isVisible()) return;
    // Someone pressing again and again has not seen the panel yet.
    if (this.now - this.shownAt < PRESS_GUARD_MS) { this.shownAt = this.now; return; }
    if (this.host.updating?.()) throw new Error("Helm is being updated. Try again in a moment.");
    this.starting = true;
    let late = false;
    const limit = this.host.startMs ?? START_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.host.platform === "darwin") {
        for (const kind of ["microphone", "camera"] as const) {
          if (!(kind === "microphone" ? options.includeMic : options.mode !== "screen") || this.host.permissions()[kind] === "granted") continue;
          if ((await this.allow(kind))[kind] !== "granted") throw new Error(`macOS doesn't let Helm use the ${kind}.`);
        }
      }
      // Closed while macOS asked: nothing is recorded any more.
      if (!this.open) return;
      // Away before the first picture is taken.
      this.win!.hide();
      // Cancelled there, and not only forgotten here, or it would begin by itself later.
      timer = setTimeout(() => { late = true; this.host.cancel(); }, limit);
      await this.host.ask("clips.start", options, limit + 10_000);
      if (late) throw new Error("The screen, camera or microphone did not answer. Try again, or choose another one.");
      this.close();
    } catch (error) {
      diag.warn("clips", "recording did not start", { error });
      if (this.open) this.reveal(this.win!);
      throw error;
    } finally {
      clearTimeout(timer);
      this.starting = false;
    }
  }

  /** macOS may open System Settings for this, which the panel must not cover. It comes back to the top when it is opened again. */
  private allow(kind: RecorderPermission): Promise<RecorderView["os"]> {
    if (this.open && this.host.platform === "darwin") this.win!.setAlwaysOnTop(false);
    return this.host.requestPermission(kind);
  }

  registerIpc(ipc: Pick<IpcMain, "handle" | "on">): void {
    const mine = (event: Pick<IpcMainInvokeEvent, "sender">) => this.open && event.sender === this.win!.webContents;
    const handle = (channel: string, answer: (input: any) => unknown) => ipc.handle(channel, (event, input) => {
      if (!mine(event)) throw new Error("Unauthorized IPC sender");
      return answer(input);
    });
    handle(IPC.recorderGet, () => this.view());
    handle(IPC.recorderSources, () => this.sources());
    // An error is an ordinary answer here, so the person reads its words and not Electron's.
    handle(IPC.recorderStart, (options: ClipRecordOptions) => this.start(options).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error)));
    handle(IPC.recorderPermission, (kind: RecorderPermission) => this.allow(kind));
    ipc.on(IPC.recorderClose, (event) => { if (mine(event)) this.close(); });
  }
}
