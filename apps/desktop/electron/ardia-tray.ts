/** Helm's menu bar item: all there is to see of the app once it is set up. */
import { Menu, Tray, nativeImage, type MenuItemConstructorOptions } from "electron";
import { join } from "node:path";
import type { DictationHotkey } from "@helm/protocol";
import type { NewsItem } from "../src/lib/attention";
import type { EngineFacts, SetupView } from "../src/lib/setup-state";
import { formatAcceleratorLabel, isSingleModifierShortcut } from "../src/lib/shortcut-recorder";
import type { AppUpdate, DesktopClipHudState, UpdateCheck } from "../src/lib/desktop-bridge";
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
  version: string;
  /** False for a build that can't put in an update: it gets no line about one. */
  canUpdate: boolean;
  update: () => AppUpdate | undefined;
  installUpdate: () => void;
  checkingForUpdate: () => boolean;
  checkForUpdate: () => void;
  /** Quiet background check when the menu opens (or on a timer where menu-will-show does not fire). */
  refreshUpdate?: () => void;
  /** Platform override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** The chats the number counts: see `news` in the hidden page. */
  news: () => readonly NewsItem[];
  openNews: (item: NewsItem) => void;
  showAllChats: () => void;
  markAllRead: () => void;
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
export function trayStatus(engine: EngineFacts, connected: boolean, view: SetupView | undefined, version: string): string {
  if (engine.state === "failed") return view?.problem?.title ?? "Helm isn't running";
  if (engine.state === "starting") return "Helm is starting…";
  if (connected || view?.done) return `Helm ${version} is running`;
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

const LISTED = 8, TITLE = 44;
/** A chat's title as a menu shows it: one line, not too long, and an "&" that stays one instead of marking a letter. */
export function menuTitle(title: string): string {
  const letters = [...new Intl.Segmenter().segment(title.replace(/\s+/g, " ").trim())].map((item) => item.segment);
  return (letters.length > TITLE ? `${letters.slice(0, TITLE - 1).join("").trimEnd()}…` : letters.join("") || "Chat").replaceAll("&", "&&");
}

/** What is new, by name. Nothing at all when there is nothing. */
export function newsLines(host: Pick<ArdiaTrayHost, "news" | "openNews" | "showAllChats" | "markAllRead">): MenuItemConstructorOptions[] {
  const all = host.news(), listed = all.slice(0, LISTED);
  if (!all.length) return [];
  const part = (kind: NewsItem["kind"], heading: string): MenuItemConstructorOptions[] => {
    const items = listed.filter((item) => item.kind === kind);
    // The id is only there so that another chat of the same name makes another menu.
    return items.length ? [{ label: heading, enabled: false }, ...items.map((item, index) => ({ id: item.id ?? `question-${index}`, label: menuTitle(item.title), click: () => host.openNews(item) }))] : [];
  };
  const more = [
    ...(all.length > LISTED ? [{ label: "Show All Chats", click: host.showAllChats }] : []),
    ...(all.some((item) => item.kind === "new") ? [{ label: "Mark All as Read", click: host.markAllRead }] : []),
  ];
  return [...part("waiting", "Waiting for You"), ...part("new", "New"), { type: "separator" }, ...(more.length ? [...more, { type: "separator" as const }] : [])];
}

export const CHECK_FAILED = "Helm could not look for an update. Is this computer online? You can try again from Helm's menu.";
/** What a check found, in words. A click on it leads to Settings › Updates, and never installs by itself. */
export function updateNotice({ latest, newer, fits }: UpdateCheck, version: string): string {
  if (!newer) return `Helm ${version} is the newest version.`;
  return fits ? `Helm ${latest} is out. You can update from Helm's menu or in its settings.` : `Helm ${latest} is out, but there is no download for this computer yet.`;
}

export const UPDATE_STALE_MS = 5 * 60_000;
/** Electron's Tray context menu on Linux (AppIndicator/DBusMenu) does not emit `menu-will-show`, so Linux polls quietly instead. */
export const LINUX_UPDATE_CHECK_MS = 15 * 60_000;

/** The one line about updates, always there. */
export function updateLine(host: Pick<ArdiaTrayHost, "canUpdate" | "update" | "installUpdate" | "checkingForUpdate" | "checkForUpdate">): MenuItemConstructorOptions[] {
  if (!host.canUpdate) return [];
  const update = host.update();
  if (update?.installing) return [{ label: `Updating to ${update.version}…`, enabled: false }];
  if (host.checkingForUpdate()) return [{ label: "Checking for Updates…", enabled: false }];
  if (update) return [{ label: `Update to Latest (${update.version})`, click: host.installUpdate }];
  return [{ label: "Check for Updates…", click: host.checkForUpdate }];
}

export function trayTemplate(host: ArdiaTrayHost): MenuItemConstructorOptions[] {
  const login = host.opensAtLogin(), problem = hotkeyProblem(host.hotkey());
  const clip = host.clip(), unsent = host.unsentClips();
  return [
    { label: clip ? clip.phase === "paused" ? "Recording is paused" : "Recording a clip" : trayStatus(host.engine(), host.connected(), host.view(), host.version), enabled: false },
    ...(problem ? [{ label: problem, click: host.fixHotkey }] : []),
    { type: "separator" },
    ...(clip ? [
      { label: "Stop Recording", click: () => host.clipCommand("stop") },
      ...(clip.phase === "countdown" || clip.phase === "starting" ? [] : [{ label: clip.phase === "paused" ? "Resume" : "Pause", click: () => host.clipCommand("toggle-pause") }]),
      { label: "Discard Recording", click: () => host.clipCommand("cancel") },
      { type: "separator" as const },
    ] : []),
    ...newsLines(host),
    ...(clip ? [] : [{ label: "Record a Clip…", accelerator: CLIP_SHORTCUT, registerAccelerator: false, click: host.recordClip }]),
    ...(unsent ? [{ label: unsent === 1 ? "Show Recording Not in Clips Yet" : `Show ${unsent} Recordings Not in Clips Yet`, click: host.showUnsentClips }] : []),
    { label: "Open Ardia", click: host.openArdia },
    { label: "Set Up…", click: host.setUp },
    ...(login === undefined ? [] : [{ label: "Open at Login", type: "checkbox" as const, checked: login, click: () => host.setOpensAtLogin(!login) }]),
    { type: "separator" },
    ...updateLine(host),
    { label: "Quit Helm", click: host.quit },
  ];
}

/** Setting a menu closes the one a person has open. So a new one waits until that is closed, and an unchanged one is never set. */
export class CalmMenu<T> {
  private shown = "";
  private open = false;
  private waiting?: T;
  constructor(private readonly set: (menu: T) => void) {}
  want(menu: T): void {
    if (this.open) { this.waiting = menu; return; }
    const shown = JSON.stringify(menu);
    if (shown === this.shown) return;
    this.shown = shown;
    this.set(menu);
  }
  opened(): void { this.open = true; }
  closed(): void {
    this.open = false;
    const next = this.waiting;
    this.waiting = undefined;
    if (next) this.want(next);
  }
}

export class ArdiaTray {
  private readonly tray: Tray;
  private readonly fallbackTimer?: ReturnType<typeof setInterval>;
  private readonly menu = new CalmMenu<MenuItemConstructorOptions[]>((template) => {
    const menu = Menu.buildFromTemplate(template);
    menu.on("menu-will-show", () => {
      this.menu.opened();
      this.maybeRefreshUpdate();
    });
    // After the click that closed it has been handled.
    menu.on("menu-will-close", () => setTimeout(() => { if (!this.tray.isDestroyed()) this.menu.closed(); }, 0));
    this.tray.setContextMenu(menu);
  });
  constructor(private readonly host: ArdiaTrayHost) {
    const image = nativeImage.createFromPath(join(host.appRoot, "assets/icons/icon.png"));
    this.tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 18, height: 18 }));
    this.tray.setToolTip("Helm");
    this.refresh();
    if (host.canUpdate && host.refreshUpdate && (host.platform ?? process.platform) === "linux") {
      this.fallbackTimer = setInterval(() => this.maybeRefreshUpdate(), LINUX_UPDATE_CHECK_MS);
      this.fallbackTimer.unref?.();
    }
  }
  private maybeRefreshUpdate(): void {
    if (!this.host.canUpdate || !this.host.refreshUpdate || this.host.checkingForUpdate() || this.host.update()?.installing) return;
    this.host.refreshUpdate();
  }
  refresh(): void {
    if (this.tray.isDestroyed()) return;
    const clip = this.host.clip(), title = trayTitle(clip, this.host.news().length);
    this.tray.setTitle(title && ` ${title}`, { fontType: "monospacedDigit" });
    this.tray.setToolTip(!title ? "Helm" : clip ? `Helm: ${title}` : `Helm: ${title} new`);
    this.menu.want(trayTemplate(this.host));
  }
  destroy(): void {
    if (this.fallbackTimer) clearInterval(this.fallbackTimer);
    this.tray.destroy();
  }
}
