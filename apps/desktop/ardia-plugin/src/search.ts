import { call, windows } from "ardia/browser";
import { attach, detach, send } from "ardia/cdp";
import { message, reply } from "ardia/extensions";
import { paths } from "ardia/fs";
import { registerScript } from "ardia/scripts";
import { register, unregister } from "ardia/shortcuts";
import { active, list, open } from "ardia/tabs";
import { isDark } from "ardia/theme";
import { bringForward, mainWindow } from "./agents";
import { helm } from "./store";

type Tab = { id: string; url: string; title: string; private: boolean; windowId: string; profile: string; unloaded?: boolean; lastActiveAt?: number };

/** A panel that isn't there by then doesn't come: the person gets Print instead. */
const ANSWER_MS = 1500;
const COMMAND = "helm.search";

// Ardia 0.2.53 offers a key to plugins before the page does anything with it on a Mac and under Wayland. Under X11 the page
// has a window of its own with the keyboard, and Ctrl+P there never reaches a plugin. So in pages on Linux this takes it.
// Where the plugin was first, the page never sees the key.
const IN_PAGES = `addEventListener("keydown", (event) => {
  const bridge = globalThis.ardiaPluginBridge;
  if (!bridge || !event.isTrusted || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.key.toLowerCase() !== "p") return;
  event.preventDefault(); event.stopImmediatePropagation();
  if (!event.repeat) bridge.request("search", null).catch(() => {});
}, true);`;

const front = () => active() as Tab | null;
const usable = () => helm.app && helm.link.state === "live" && !front()?.private;

let wanted = false, turn: Promise<unknown> = Promise.resolve();
/** Cmd+P is Helm's only while it can open the panel. Otherwise it stays Print, as Ardia has it. */
export function searchKey(): void {
  if (usable() === wanted) return;
  wanted = !wanted;
  // Not in plugin.json: a new shortcut there would have Ardia ask for approval again.
  turn = turn.then(() => wanted ? register(COMMAND, "mod-p", {}) : unregister(COMMAND)).catch((error) => console.warn("[helm] search key", String(error)));
}

/** What Cmd+P does without Helm. A plugin can't run Ardia's own command, so the page is asked. */
async function print(tab: Tab | null) {
  if (!tab || !/^https?:/.test(tab.url)) return;
  const { session } = await attach(tab.id) as { session: number };
  // Answers only when the person is done with the dialog.
  void send(session, "Runtime.evaluate", { expression: "setTimeout(() => print())" }).catch(() => {}).then(() => detach(session)).catch(() => {});
}

export async function openSearch(): Promise<void> {
  const here = front(), sent = Date.now();
  if (!usable()) return print(here);
  // Private tabs never leave Ardia, nor does anything of a window that has them.
  const secret = new Set((windows() as { id: string; private: boolean }[]).filter((window) => window.private).map((window) => window.id));
  const tabs = (list() as Tab[]).filter((tab) => !tab.private && !secret.has(tab.windowId)).slice(0, 3000).map((tab) => {
    // A chat's tab that the plugin added, and nobody opened yet, has the time it was added. Visits come from the history.
    const added = tab.unloaded && tab.url.startsWith(`${helm.link.base}/app/`);
    return { id: tab.id, title: tab.title.slice(0, 300), url: tab.url.slice(0, 2000), ...(!added && tab.lastActiveAt && { at: tab.lastActiveAt }), ...(tab.id === here?.id && { here: true }) };
  });
  const found = here && await call("windows.geometry", { window: here.windowId }).catch(() => null) as { frame?: [number, number, number, number] } | null;
  let open: boolean;
  try {
    ({ open } = await helm.link.app("search.open", { sent, ...(found?.frame && { frame: found.frame }), dark: isDark(), tabs }, ANSWER_MS));
  } catch (error) {
    console.warn("[helm] search", String(error));
    // Print from now on too, until the app answers again.
    helm.app = false; helm.changed(); searchKey();
    return print(here);
  }
  if (open) await more(here?.profile);
}

type Found = { items: { id: string; url?: string; title?: string }[]; nextOffset?: number | null };
/** Page by page: Ardia gives a big tree only in part. */
async function bookmarksOf(where: { profile?: string }) {
  const bookmarks: { id: string; title: string; url: string }[] = [];
  for (let offset: number | null | undefined = 0; typeof offset === "number" && bookmarks.length < 5000;) {
    const page = await call("bookmarks.search", { ...where, limit: 1000, offset }).catch(() => null) as Found | null;
    for (const { id, title, url } of page?.items ?? []) if (url && /^https?:/.test(url)) bookmarks.push({ id, title: (title ?? "").slice(0, 300), url: url.slice(0, 2000) });
    offset = page?.nextOffset;
  }
  return bookmarks.slice(0, 5000);
}

/** The panel is there already: these take Ardia a moment. */
async function more(profile: string | undefined) {
  const where = profile ? { profile } : {};
  const [bookmarks, visited] = await Promise.all([
    bookmarksOf(where),
    // Helm's own pages only. For everything else there is Cmd+L.
    call("history.search", { ...where, query: "popout=section", limit: 200 }).catch(() => null) as Promise<{ items: { url: string; lastVisit: number }[] } | null>,
  ]);
  const visits = (visited?.items ?? []).filter((item) => item.url.startsWith(`${helm.link.base}/app/`) && item.url.length <= 2000).map((item) => ({ url: item.url, at: item.lastVisit }));
  await helm.link.app("search.more", { bookmarks, visits }).catch((error) => console.warn("[helm] search", String(error)));
}

export function startSearch() {
  helm.link.onTab = async (id) => {
    const tab = (list() as Tab[]).find((item) => item.id === id);
    if (tab && !tab.private) return bringForward(id);
    const url = tab ? undefined : ((await call("bookmarks.get", { id }).catch(() => null)) as { url?: string } | null)?.url;
    if (!url || !/^https?:/.test(url)) throw new Error("that is gone");
    const here = front(), windowId = await mainWindow();
    // Bookmarks belong to the profile in front. A window without a sidebar gets no tabs.
    await open(url, here && !here.private && here.windowId === windowId ? { after: here.id, windowId, profile: here.profile } : { windowId });
  };
  searchKey();
  if (/^\/Users\//.test(paths().homeDir ?? "")) return;
  registerScript({ id: "search", matches: ["http://*/*", "https://*/*"], code: IN_PAGES, runAt: "document_start", world: "ISOLATED", allFrames: true });
  message.on((event: { client: number; topic: string; requestId: number | null }) => {
    if (event.topic !== "search" || event.requestId === null) return;
    reply(event.client, event.requestId, null);
    openSearch().catch((error) => console.warn("[helm] search", String(error)));
  });
}
