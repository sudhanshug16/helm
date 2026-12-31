import { Connection } from "./connection";

/** What a row does when the pointer comes: see pointer.tsx. */
type Pointer = { hover(over: boolean): void; moved?(): void; typed?(): void };

/** Shared by main.ts and every view: they run in one VM but may load this module more than once. */
type Store = {
  link: Connection; views: Set<() => void>; changed(): void;
  /** What a row does when the pointer comes, by its tab: see pointer.tsx. */
  pointers: Map<string, Pointer>;
  /** Draws a row with a mark again, by its tab: what is around the mark depends on that tab. */
  marked: Map<string, () => void>;
  /** Ardia draws the light shape of the chosen row by the width that row had when the sidebar was last built: has it built once more. */
  rebuild(): void;
  /**
   * How big Ardia draws its rows, by the person's settings: points on screen for one of Ardia's, its text against the usual, and a
   * row's height and icon in Ardia's points.
   */
  rows: { scale: number; text: number; height: number; icon: number };
  redrawBookmarks?: () => void;
  newChat(): Promise<void>; /** The New Chat page in place of the New Tab on screen. */ chatHere(): Promise<void>; settings(): Promise<void>;
  /** Puts one of Helm's own addresses on screen: in the tab that has it, else in `tabId`, else in a new tab. */
  /** `outside`: asked for by the app, not by a click in Ardia. */
  show(url: string, tabId?: string, outside?: boolean): Promise<void>;
  /** The Ask Helm shortcut as people write it, and whether the pod has clips. See places.ts. */
  shortcut: string; clips: boolean; asked: number;
  named: Record<string, string>;
  /** Profiles with a theme the person made. In all others the chosen row has the solid colour of Helm's own theme. */
  themed: Set<string>;
  /** How wide Ardia's sidebar is. */
  sidebar: number;
  /** A private window is in front. */
  inPrivate: boolean;
  /** Names of bookmarks that were just put back: keep.ts. */
  kept: string[];
  /** The Helm app is there, so the folder can be opened. */
  app: boolean;
  /** The folder didn't open: said at the foot of the sidebar for a few seconds. */
  noFolder: boolean; openFolder(): Promise<void>;
};
const place = globalThis as unknown as { __helm?: Store };
export const helm: Store = place.__helm ??= {
  link: new Connection(),
  views: new Set(), pointers: new Map(), marked: new Map(), rebuild() {}, rows: { scale: 1, text: 1, height: 34, icon: 16 },
  changed() { for (const redraw of this.views) redraw(); },
  newChat: async () => {},
  chatHere: async () => {},
  settings: async () => {},
  show: async () => {},
  shortcut: "", clips: false, asked: 0,
  /** The title each chat's tab was last seen with. */
  named: {},
  sidebar: 240, themed: new Set(), inPrivate: false, kept: [], app: false, noFolder: false, openFolder: async () => {},
};
