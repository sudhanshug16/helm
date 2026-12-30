import { Connection } from "./connection";

/** Shared by main.ts and every view: they run in one VM but may load this module more than once. */
type Store = {
  link: Connection; views: Set<() => void>; changed(): void; redrawBookmarks?: () => void;
  newChat(): Promise<void>; /** The New Chat page in place of the New Tab on screen. */ chatHere(): Promise<void>; settings(): Promise<void>;
  /** Puts one of Helm's own addresses on screen: in the tab that has it, else in `tabId`, else in a new tab. */
  /** `outside`: asked for by the app, not by a click in Ardia. */
  show(url: string, tabId?: string, outside?: boolean): Promise<void>;
  /** The Ask Helm shortcut as people write it, and whether the pod has clips. See places.ts. */
  shortcut: string; clips: boolean; asked: number;
  named: Record<string, string>;
  /** How wide Ardia's sidebar is. */
  sidebar: number;
  /** A private window is in front. */
  inPrivate: boolean;
  /** Names of bookmarks that were just put back: keep.ts. */
  kept: string[];
};
const place = globalThis as unknown as { __helm?: Store };
export const helm: Store = place.__helm ??= {
  link: new Connection(),
  views: new Set(),
  changed() { for (const redraw of this.views) redraw(); },
  newChat: async () => {},
  chatHere: async () => {},
  settings: async () => {},
  show: async () => {},
  shortcut: "", clips: false, asked: 0,
  /** The title each chat's tab was last seen with. */
  named: {},
  sidebar: 240, inPrivate: false, kept: [],
};
