import { Connection } from "./connection";

/** Shared by main.ts and every view: they run in one VM but may load this module more than once. */
type Store = {
  link: Connection; views: Set<() => void>; changed(): void; redrawBookmarks?: () => void;
  newChat(): Promise<void>; settings(): Promise<void>; named: Record<string, string>; asks: boolean;
};
const place = globalThis as unknown as { __helm?: Store };
export const helm: Store = place.__helm ??= {
  link: new Connection(),
  views: new Set(),
  changed() { for (const redraw of this.views) redraw(); },
  newChat: async () => {},
  settings: async () => {},
  /** "h" and a space in the address bar asks Helm. */
  asks: false,
  /** The title each chat's tab was last seen with. */
  named: {},
};
