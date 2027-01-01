/**
 * The search panel: Cmd+P in the browser. The browser's plugin has the key, and hands over its open tabs with the call that
 * opens the panel (`search.open` in `DESKTOP_CALLS`). It is a window of the app because a plugin has no text field that can
 * take the keyboard over a web page. It is made at the start and only hidden, so it is there at once. Like Ask Helm it
 * takes the keyboard without Helm coming to the front, so when it goes the keyboard is where it was.
 *
 * The browser's tabs and bookmarks are only passed on to the panel's page, which forgets them when it closes. They are
 * never logged, and there is nothing here to ask for them with.
 */
import { screen, type BrowserWindow, type IpcMain } from "electron";
import type { SearchTarget } from "../src/lib/search-list";
import type { SearchMore, SearchOpening } from "../src/lib/search-state";
import { EVENTS, IPC } from "./channels";
import { diag } from "./diagnostics";

/** The card, and the clear edge around it that its shadow needs (`search.css`). */
const CARD = { width: 640, height: 480 }, EDGE = 32;
export const SEARCH_WINDOW = { width: CARD.width + 2 * EDGE, height: CARD.height + 2 * EDGE };

/** The plugin gives up then and prints (`ANSWER_MS` in its `search.ts`): a panel must not come over that after all. */
const LATE_MS = 1400;
/** How long it stays at most once something was chosen. */
const GOING_MS = 400;

export interface SearchPanelHost {
  createWindow: () => BrowserWindow;
  /** Asks the hidden page, which has Helm's lists. */
  ask: (method: "search.items" | "search.find", params: unknown) => Promise<unknown>;
  /** Where Helm's own pages are. */
  base: () => string;
  choose: (target: SearchTarget) => Promise<void>;
  area?: typeof workArea;
}

export class SearchPanel {
  private win?: BrowserWindow;
  private ready?: Promise<void>;
  private shown = false;
  /** Counts the openings, so that a choice only ever closes its own. */
  private opening = 0;
  /** Something was chosen: a second press must not go twice. */
  private going = false;
  constructor(private readonly host: SearchPanelHost) {}

  /** Makes the window and fills Helm's lists ahead of the first key press. */
  warm(): Promise<void> {
    if (this.win && !this.win.isDestroyed()) return this.ready!;
    const win = this.host.createWindow();
    this.win = win;
    this.ready = new Promise((resolve) => win.webContents.once("did-finish-load", () => { resolve(); this.refresh(); }));
    const gone = () => { if (this.win === win) { this.win = undefined; this.shown = false; } };
    win.on("closed", gone);
    // The next key press makes a new one.
    win.webContents.on("render-process-gone", () => { gone(); if (!win.isDestroyed()) win.destroy(); });
    // A press anywhere else.
    win.on("blur", () => { if (this.win === win) this.close(); });
    return this.ready;
  }

  /** Opens it, or closes the one that is open. Answers once it is on screen. */
  async toggle({ sent, frame, dark, tabs }: SearchOpening): Promise<{ open: boolean }> {
    const late = () => Date.now() - sent > LATE_MS;
    if (late()) return { open: false };
    if (this.shown) { this.close(); return { open: false }; }
    this.shown = true;
    this.going = false;
    this.opening++;
    await this.warm();
    const win = this.win;
    if (!win || win.isDestroyed()) throw new Error("The search panel is not there.");
    // Closed again while it was still loading.
    if (!this.shown) return { open: false };
    if (late()) { this.shown = false; return { open: false }; }
    win.setBounds(placeOver(frame, (this.host.area ?? workArea)(frame)));
    win.webContents.send(EVENTS.searchOpen, { base: this.host.base(), dark, tabs });
    win.show();
    win.focus();
    this.refresh();
    return { open: true };
  }

  more(more: SearchMore): void { if (this.shown) this.win?.webContents.send(EVENTS.searchMore, more); }

  private refresh(): void {
    const win = this.win;
    this.host.ask("search.items", {}).then((items) => { if (win && !win.isDestroyed()) win.webContents.send(EVENTS.searchItems, items); },
      // Right after the start, or without helmd. The panel keeps what it had.
      () => {});
  }

  close(): void {
    if (!this.shown) return;
    this.shown = false;
    if (!this.win || this.win.isDestroyed()) return;
    this.win.hide();
    this.win.webContents.send(EVENTS.searchClosed);
  }

  registerIpc(ipc: Pick<IpcMain, "handle" | "on">): void {
    const mine = (event: { sender: unknown }) => !!this.win && !this.win.isDestroyed() && event.sender === this.win.webContents;
    ipc.handle(IPC.searchFind, async (event, typed: unknown) => {
      if (!mine(event)) throw new Error("Unauthorized IPC sender");
      return typeof typed === "string" && typed.trim() ? this.host.ask("search.find", { typed: typed.trim().slice(0, 200) }) : [];
    });
    ipc.on(IPC.searchClose, (event) => { if (mine(event)) this.close(); });
    ipc.on(IPC.searchChoose, (event, target: SearchTarget) => {
      if (!mine(event) || !this.shown) return;
      // Gone at once: another window of the app comes in its place.
      if ("action" in target) this.close();
      // Otherwise it goes there first. Hidden before that, the system gives the keyboard back to the window it was called from,
      // and that can come after the chosen one was brought forward.
      else if (this.going) return;
      this.going = true;
      const opening = this.opening, done = () => { if (this.opening === opening) this.close(); };
      setTimeout(done, GOING_MS);
      void this.host.choose(target).finally(done).catch((error: unknown) => diag.warn("app", "search could not go there", { error: error instanceof Error ? error.message : String(error) }));
    });
  }
}

interface Area { x: number; y: number; width: number; height: number }
/** The display the browser window is on, without the menu bar and Dock. */
const workArea = (frame?: SearchOpening["frame"]): Area =>
  (frame ? screen.getDisplayMatching({ x: frame[0], y: frame[1], width: frame[2], height: frame[3] }) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea;

/** The card over the upper half of the browser window, inside the display that is on. */
export function placeOver(frame: SearchOpening["frame"], area: Area): Area {
  const [x, y, width, height] = frame ?? [area.x, area.y, area.width, area.height];
  const inside = (at: number, from: number, size: number, own: number) => Math.round(Math.max(from, Math.min(at, from + size - own)));
  return {
    x: inside(x + (width - CARD.width) / 2, area.x, area.width, CARD.width) - EDGE,
    y: inside(y + height * 0.14, area.y, area.height, CARD.height) - EDGE, ...SEARCH_WINDOW,
  };
}
