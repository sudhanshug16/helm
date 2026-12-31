/** What goes between the search panel, the app and the browser plugin. Types and one check, so the app's main process reads it too. */
import type { Bookmark, OpenTab, SearchItem, SearchTarget, Visit } from "./search-list";

/** `search.open` and `search.more` in `DESKTOP_CALLS`. */
export interface SearchOpening { sent: number; frame?: [x: number, y: number, width: number, height: number]; dark: boolean; tabs: OpenTab[] }
export interface SearchMore { bookmarks: Bookmark[]; visits: Visit[] }

export interface HelmSearchBridge {
  onOpen: (run: (opening: { base: string; dark: boolean; tabs: OpenTab[] }) => void) => void;
  onMore: (run: (more: SearchMore) => void) => void;
  onItems: (run: (items: SearchItem[]) => void) => void;
  onClose: (run: () => void) => void;
  find: (typed: string) => Promise<SearchItem[]>;
  choose: (target: SearchTarget) => void;
  close: () => void;
}
declare global { interface Window { helmSearch?: HelmSearchBridge } }
