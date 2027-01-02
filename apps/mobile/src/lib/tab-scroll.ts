export type RootTabName = "chat" | "board" | "apps";

type Listener = () => void;
const listeners = new Map<RootTabName, Set<Listener>>();

/** Notify the active tab screen that its tab bar icon was pressed again, so it scrolls to top. */
export function emitTabScrollToTop(tab: RootTabName): void {
  const set = listeners.get(tab);
  if (!set) return;
  for (const listener of [...set]) listener();
}

export function onTabScrollToTop(tab: RootTabName, listener: Listener): () => void {
  let set = listeners.get(tab);
  if (!set) {
    set = new Set();
    listeners.set(tab, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(tab);
  };
}
