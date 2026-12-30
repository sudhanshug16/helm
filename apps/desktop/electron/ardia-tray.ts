/** Helm's menu bar item: all there is to see of the app once it is set up. */
import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from "electron";
import { join } from "node:path";
import type { DictationHotkey } from "@helm/protocol";
import type { EngineFacts, SetupView } from "../src/lib/setup-state";
import { formatAcceleratorLabel, isSingleModifierShortcut } from "../src/lib/shortcut-recorder";
import type { AppUpdate, DesktopClipHudState } from "../src/lib/desktop-bridge";
import { CLIP_SHORTCUT } from "./clips";

export interface ArdiaTrayHost {
  appRoot: string;
  view: () => SetupView | undefined;
  engine: () => EngineFacts;
  connected: () => boolean;
  opensAtLogin: () => boolean | undefined;
  setOpensAtLogin: (on: boolean) => void;
  openArdia: () => void;
  setUp: () => void;
  hotkey: () => DictationHotkey;
  /** Does what {@link hotkeyProblem} says. */
  fixHotkey: () => void;
  /** The recording under way, if any. */
  clip: () => DesktopClipHudState | undefined;
  recordClip: () => void;
  clipCommand: (action: "toggle-pause" | "stop" | "cancel") => void;
  /** Recordings that could not be sent to Clips yet. */
  unsentClips: () => number;
  showUnsentClips: () => void;
  quit: () => void;
  update: () => AppUpdate | undefined;
  installUpdate: () => void;
  /** Chats with something new. */
  unread: () => number;
}

const clock = (ms = 0) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
/** Beside the menu bar item: a clip being recorded, so that it is always plain to see, or how many chats have something new. */
export function trayTitle(clip: DesktopClipHudState | undefined, unread: number): string {
  if (!clip) return unread > 99 ? "99+" : unread ? String(unread) : "";
  if (clip.phase === "starting") return "…";
  if (clip.phase === "countdown") return `${clip.countdown ?? ""}…`;
  return clip.phase === "paused" ? `Paused ${clock(clip.durationMs)}` : `● ${clock(clip.durationMs)}`;
}

/** One plain line that says whether anything needs the person. */
export function trayStatus(engine: EngineFacts, connected: boolean, view?: SetupView): string {
  if (engine.state === "failed") return view?.problem?.title ?? "Helm isn't running";
  if (engine.state === "starting") return "Helm is starting…";
  if (connected || view?.done) return "Helm is running";
  return "Helm isn't set up yet";
}

/** One line for a dictation key that doesn't work, which a press on it helps with. */
export function hotkeyProblem({ shortcut, state }: DictationHotkey): string | undefined {
  const key = formatAcceleratorLabel(shortcut, process.platform === "darwin").replace(/ \(.*\)$/, "");
  if (state === "permission") return `${key} Needs Accessibility…`;
  if (state === "restart") return `Restart Helm to Use ${key}`;
  if (state === "failed") return isSingleModifierShortcut(shortcut) ? `${key} Stopped Working. Try Again` : `${key} Is Used by Another App…`;
  if (state === "unusable") return `${key} Can't Be Used Here. Choose Another…`;
  return undefined;
}

export function trayTemplate(host: ArdiaTrayHost): MenuItemConstructorOptions[] {
  const login = host.opensAtLogin(), problem = hotkeyProblem(host.hotkey());
  const update = host.update();
  const clip = host.clip(), unsent = host.unsentClips();
  return [
    { label: clip ? clip.phase === "paused" ? "Recording is paused" : "Recording a clip" : trayStatus(host.engine(), host.connected(), host.view()), enabled: false },
    ...(problem ? [{ label: problem, click: host.fixHotkey }] : []),
    { type: "separator" },
    ...(clip ? [
      { label: "Stop Recording", click: () => host.clipCommand("stop") },
      ...(clip.phase === "countdown" || clip.phase === "starting" ? [] : [{ label: clip.phase === "paused" ? "Resume" : "Pause", click: () => host.clipCommand("toggle-pause") }]),
      { label: "Discard Recording", click: () => host.clipCommand("cancel") },
      { type: "separator" as const },
    ] : [{ label: "Record a Clip…", accelerator: CLIP_SHORTCUT, registerAccelerator: false, click: host.recordClip }]),
    ...(unsent ? [{ label: unsent === 1 ? "Show Recording Not in Clips Yet" : `Show ${unsent} Recordings Not in Clips Yet`, click: host.showUnsentClips }] : []),
    { label: "Open Ardia", click: host.openArdia },
    { label: "Set Up…", click: host.setUp },
    ...(login === undefined ? [] : [{ label: "Open at Login", type: "checkbox" as const, checked: login, click: () => host.setOpensAtLogin(!login) }]),
    { type: "separator" },
    ...(update ? [{ label: update.installing ? `Updating to ${update.version}…` : `Update to ${update.version}`, enabled: !update.installing, click: host.installUpdate }] : []),
    { label: "Quit Helm", click: host.quit },
  ];
}

export class ArdiaTray {
  private readonly tray: Tray;
  private shown = "";
  constructor(private readonly host: ArdiaTrayHost) {
    const image = nativeImage.createFromPath(join(host.appRoot, "assets/icons/icon.png"));
    this.tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 18, height: 18 }));
    this.tray.setToolTip("Helm");
    this.refresh();
  }
  refresh(): void {
    if (this.tray.isDestroyed()) return;
    const clip = this.host.clip(), title = trayTitle(clip, this.host.unread());
    this.tray.setTitle(title && ` ${title}`, { fontType: "monospacedDigit" });
    this.tray.setToolTip(!title ? "Helm" : clip ? `Helm: ${title}` : `Helm: ${title} new`);
    // Only when an item changed: a new menu closes the one the person has open, and the time changes every second.
    const template = trayTemplate(this.host), shown = JSON.stringify(template);
    if (shown !== this.shown) { this.shown = shown; this.tray.setContextMenu(Menu.buildFromTemplate(template)); }
  }
  destroy(): void { this.tray.destroy(); }
}
