import { placeUrl, type HelmPlace } from "./places-url";

/** Helm opened as an ordinary browser tab (`&bare=1`), see `browser-tab.ts`. */
export const isBrowserTab = (): boolean =>
  typeof window !== "undefined" && new URLSearchParams(window.location?.search ?? "").get("bare") === "1";

/** `ask`: words typed in the browser's address bar. `key` shows they were typed there, see `browser-tab.ts`. */
export type ChatHash = { kind: "thread"; id: string; messageId?: string } | { kind: "history" } | { kind: "new"; ask?: string; key?: string } | undefined;
export function parseChatHash(hash: string): ChatHash {
  const value = new URLSearchParams(hash.replace(/^#/, ""));
  const id = value.get("thread");
  const messageId = value.get("message");
  if (id) return { kind: "thread", id, ...(messageId && { messageId }) };
  if (value.has("history")) return { kind: "history" };
  if (!value.has("new")) return undefined;
  const ask = value.get("ask")?.trim(), key = value.get("key");
  return { kind: "new", ...(ask && { ask }), ...(ask && key && { key }) };
}

/** The chat a chat tab opens with. */
export function tabThread(): string | undefined {
  const want = isBrowserTab() ? parseChatHash(window.location.hash) : undefined;
  return want?.kind === "thread" ? want.id : undefined;
}

const OPEN_WAIT_MS = 400;
/** Asks Helm's plugin in Ardia to show an address: in the tab that has it, else in a new one beside this. */
function askPlugin(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (opened: boolean) => { clearTimeout(timer); window.removeEventListener("message", hear); resolve(opened); };
    const hear = (event: MessageEvent) => {
      if (event.source === window && event.origin === window.location.origin && event.data?.helmOpened === url) done(event.data.ok === true);
    };
    const timer = setTimeout(() => done(false), OPEN_WAIT_MS);
    window.addEventListener("message", hear);
    window.postMessage({ helmOpen: url }, window.location.origin);
  });
}

/** Shows another place of Helm in its own tab. False when the browser didn't allow one. */
export async function openPlaceTab(target: HelmPlace): Promise<boolean> {
  const url = placeUrl(window.location.origin, target);
  return await askPlugin(url) || !!window.open(url, "_blank");
}
