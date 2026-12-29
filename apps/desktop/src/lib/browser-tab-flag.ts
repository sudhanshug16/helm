/** Helm opened as an ordinary browser tab (`&bare=1`), see `browser-tab.ts`. */
export const isBrowserTab = (): boolean =>
  typeof window !== "undefined" && new URLSearchParams(window.location?.search ?? "").get("bare") === "1";

/** `ask`: words typed in the browser's address bar. `key` shows they were typed there, see `browser-tab.ts`. */
export type ChatHash = { kind: "thread"; id: string } | { kind: "new"; ask?: string; key?: string } | undefined;
export function parseChatHash(hash: string): ChatHash {
  const value = new URLSearchParams(hash.replace(/^#/, ""));
  const id = value.get("thread");
  if (id) return { kind: "thread", id };
  if (!value.has("new")) return undefined;
  const ask = value.get("ask")?.trim(), key = value.get("key");
  return { kind: "new", ...(ask && { ask }), ...(ask && key && { key }) };
}

/** The chat a chat tab opens with. */
export function tabThread(): string | undefined {
  const want = isBrowserTab() ? parseChatHash(window.location.hash) : undefined;
  return want?.kind === "thread" ? want.id : undefined;
}
