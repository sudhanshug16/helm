import { bindAction, command, registerSlot, unregister } from "ardia/chrome";
import { activate, active, activeChanged, closed as tabClosed, close, layout, list, open, opened, restoreLayout, updated } from "ardia/tabs";
import { call } from "ardia/browser";
import { changed, snapshot } from "ardia/state";
import { changed as themeChanged } from "ardia/theme";
import { get, set } from "ardia/storage";
import { unwrapRow, wrapRow } from "./row-slots";
import { bringForward, mainWindow, handOver, startAgents, stopAgents } from "./agents";
import { openSearch, searchKey, startSearch } from "./search";
import { chatIcon } from "./icons";
import { anew, boardUrl, chatOf, chatUrl, newChatUrl, pageOf, tabFor, type Closed } from "./model";
import { isNewTab, NEW_TAB, openNewTab, openPlace, refreshPlaces } from "./places";
import { completeLook, restoreLook, showBookmarks, useLook } from "./look";
import { offerAsk } from "./ask";
import { silence, startSilent } from "./silent";
import { connectSlack } from "./slack";
import { themePages } from "./page-theme";
import { keepBookmarks } from "./keep";
import { helm } from "./store";

type Tab = { id: string; url: string; title: string; private: boolean; windowId: string; profile: string; pinKind: "tile" | "row" | null; asleep: boolean; unloaded: boolean; splitId?: string | null };
type Saved = { id: string; title: string; customTitle: string | null; pinKind: "tile" | "row" | null; folderId: string | null; favicon: string | null; homeUrl: string | null };

/** tab id -> chat id, for every open chat tab. */
const chats = new Map<string, string>();
const rows = new Map<string, Promise<number[]>>();
let closedChats: Record<string, Closed> = {};
let first = true;
/** Archived chats the person opened again on purpose: their tabs stay. */
const kept = new Set<string>();
/** Tabs this plugin closes itself, so they don't count as the person's own close. */
const ours = new Set<string>();

/** Helm's own pages say "Helm" in the address bar. */
const addresses = new Map<string, Promise<number>>();
function nameAddress(tab: Tab) {
  const ours = !!helm.link.base && tab.url.startsWith(`${helm.link.base}/app/`);
  if (ours === addresses.has(tab.id)) return;
  if (ours) addresses.set(tab.id, registerSlot({ slot: "toolbar.omnibox", key: tab.id, mode: "wrap", view: "src/address.tsx", props: {} }));
  else dropAddress(tab.id);
}
function dropAddress(id: string) {
  const slot = addresses.get(id);
  addresses.delete(id);
  slot?.then((handle) => unregister(handle)).catch((error) => console.warn("[helm] address", String(error)));
}

function track(tab: Tab) {
  nameAddress(tab);
  const chat = tab.private ? undefined : chatOf(helm.link.base, tab.url);
  const thread = chat ? helm.link.model.threads.get(chat) : undefined;
  if (thread && tab.title === helm.link.model.title(thread) && helm.named[thread.id] !== tab.title) {
    helm.named[thread.id] = tab.title;
    void set("named", helm.named);
  }
  const known = chats.get(tab.id);
  if (known === chat) return;
  if (known !== undefined) drop(tab.id);
  if (chat === undefined) return;
  chats.set(tab.id, chat);
  if (chat === "new") return;
  // Only active chats are loaded, so an unknown one may be archived too. Known as active, sync() forgets it here.
  if (thread?.status !== "active") kept.add(chat);
  if (closedChats[chat]) { delete closedChats[chat]; void set("closed", closedChats); }
  rows.set(tab.id, wrapRow(tab.id, "src/row.tsx", { chat }));
}

function drop(id: string) {
  chats.delete(id);
  unwrapRow(id, rows.get(id));
  rows.delete(id);
}

/** Tiles already given the new name, so one that can't take it isn't tried again and again. */
const renamed = new Set<string>();
/** Whether `restoreLayout` puts a tile back just as it is: it would drop another kind of icon and give a missing home. */
const keeps = ({ favicon, homeUrl }: Saved) => !!homeUrl && (!favicon || (/^(https?:|data:image\/)/.test(favicon) && favicon.length <= 64 * 1024));
/**
 * Work was called "Board". Its page names a tab only while loaded, so a sleeping tile from then gets the new name here.
 * A name the person gave the tile is its `customTitle`, and stays.
 */
async function renameBoard(base: string) {
  for (const tab of list() as Tab[]) {
    if (tab.title !== "Board" || tab.pinKind !== "tile" || tab.private || renamed.has(tab.id) || pageOf(base, tab.url)?.kind !== "board") continue;
    if (!tab.asleep && !tab.unloaded) continue;
    const at = { windowId: tab.windowId, profile: tab.profile };
    const { tabs, folders, splits } = layout(at) as { tabs: Saved[]; folders: { id: string }[]; splits: unknown[] };
    const tiles = tabs.filter((item) => item.pinKind === "tile"), from = tiles.findIndex((item) => item.id === tab.id), tile = tiles[from];
    if (!tile || tile.title !== "Board" || tile.customTitle) continue;
    // Tiles put back become the last ones, so those after it go with it to keep the order. Any of them in a split would leave it.
    const back = tiles.slice(from), split = JSON.stringify(splits);
    if (!back.every((item) => keeps(item) && !split.includes(`"${item.id}"`))) continue;
    renamed.add(tab.id);
    await restoreLayout({ ...at, tabs: back.map((item) => ({ ...item, active: false, ...(item === tile && { title: "Work" }) })),
      folders: folders.filter(({ id }) => back.some((item) => item.folderId === id)) });
  }
}

const SETTLE = 4000;
let working = false;
let again = false;
/** Give every chat that belongs in the sidebar one sleeping tab. One pass at a time. */
async function sync() {
  if (helm.link.state !== "live") return;
  if (working) { again = true; return; }
  working = true;
  try {
    const { model, base } = helm.link;
    for (const tab of list()) track(tab);
    const have = new Set(chats.values());
    for (const id of kept) if (!have.has(id) || model.threads.get(id)?.status === "active") kept.delete(id);
    for (const chat of model.gone(have)) {
      if (kept.has(chat)) continue;
      for (const [tab, id] of chats) if (id === chat) { ours.add(tab); await close(tab); }
    }
    for (const [id, was] of Object.entries(closedChats)) {
      const thread = model.threads.get(id);
      if (thread && was.waiting && !model.waiting(thread)) was.waiting = false;
    }
    let missing = model.missing(have, closedChats, first);
    if (have.has("new")) {
      // helmd reports a chat started in the New Chat tab before that tab's address names it. Give the tab time.
      const settled = missing.filter((thread) => Date.now() - Date.parse(thread.createdAt) > SETTLE);
      if (settled.length < missing.length) setTimeout(() => void sync(), SETTLE);
      missing = settled;
    }
    // Named, as it would be the window in front, and that may be a private one.
    const windowId = missing.length || first ? await mainWindow().catch(() => undefined) : undefined;
    if (missing.length && windowId) {
      await restoreLayout({ windowId, tabs: missing.map((thread) => {
        const title = model.title(thread);
        return { url: chatUrl(base, thread.id), title, favicon: chatIcon(thread.id, model.label(thread)) };
      }) });
      for (const tab of list()) track(tab);
    }
    if (first && windowId) {
      first = false;
      if (!list().some((tab: Tab) => tab.url === boardUrl(base))) {
        await restoreLayout({ windowId, tabs: [{ url: boardUrl(base), title: "Work", favicon: chatIcon("board", "kanban"), pinKind: "tile", homeUrl: boardUrl(base) }] });
      }
      await set("seeded", true);
    }
    await renameBoard(base);
  } catch (error) {
    console.warn("[helm] couldn't add chats", String(error));
  } finally {
    working = false;
    if (again) { again = false; void sync(); }
  }
}

export async function newChat() {
  // An unused New Chat tab is used again instead of adding another.
  for (const [tab, chat] of chats) if (chat === "new") { await activate(tab); return; }
  if (helm.link.base) await open(newChatUrl(helm.link.base));
}
helm.newChat = newChat;

helm.settings = () => openPlace("settings");

/** Helm's folder in the system's own file manager. The Helm app knows where it is, and makes it when it isn't there. */
let hideNote: ReturnType<typeof setTimeout> | undefined;
helm.openFolder = async () => {
  clearTimeout(hideNote);
  const failed = await helm.link.app("cloudFolder.open").then(() => false, (error) => { console.warn("[helm] folder", String(error)); return true; });
  if (failed !== helm.noFolder) { helm.noFolder = failed; helm.changed(); }
  if (failed) { hideNote = setTimeout(() => { helm.noFolder = false; helm.changed(); }, 6000); void findApp(); }
};
/** helmd says nothing when the app comes or goes. */
async function findApp() {
  const there = await helm.link.appThere().catch(() => false);
  if (there !== helm.app) { helm.app = there; helm.changed(); searchKey(); }
}

/** `navigate` in ardia/tabs leaves a loaded page where it is when only what follows the # changes. */
const go = (tab: string, url: string) => call("tabs.navigate", { tab, url });

/** The tab to go to for an address, or where a new one belongs: beside `from`, in its window and profile. */
async function showIn(url: string, from?: Tab | null, tabId?: string, pin?: "tile") {
  const there = tabFor(helm.link.base, url, (list() as Tab[]).filter((tab) => tab.id !== tabId && tab.private === !!from?.private));
  if (there) {
    const { id } = there.tab;
    if (!there.go) {
      await go(id, url);
      // A tab that comes on screen in the same moment can keep its old address.
      for (let i = 0; i < 15 && (list() as Tab[]).find((tab) => tab.id === id)?.url !== url; i++) await new Promise((done) => setTimeout(done, 10));
    }
    await bringForward(id);
  } else if (tabId) await go(tabId, isNewTab((list() as Tab[]).find((tab) => tab.id === tabId)?.url ?? "-") ? anew(url) : url);
  else await open(url, pin ? { pin } : from ? { after: from.id, windowId: from.windowId, profile: from.profile } : { windowId: await mainWindow().catch(() => undefined) });
}

helm.show = async (url, tabId, outside = false) => {
  const page = pageOf(helm.link.base, url);
  if (!page) throw new Error("not one of Helm's places");
  const tabs = list() as Tab[], here = tabs.find((tab) => tab.id === tabId) ?? active() as Tab | null;
  // The app doesn't know which window is in front: what it asks for never belongs in a private one, or in one without a sidebar.
  const windowId = outside ? await mainWindow().catch(() => undefined) : undefined;
  const from = outside ? tabs.find((tab) => tab.active && tab.windowId === windowId) ?? null : here;
  if (page.kind === "new" && !from?.private) await newChat();
  else if (page.kind === "chat") await beside(() => showIn(url, from, tabId));
  else await showIn(url, from, tabId);
};

/** One of Helm's pages asks for another place. Only the page on screen can: the others have nobody pressing anything. */
function openPage(url: unknown): boolean {
  const from = active() as Tab | null;
  if (typeof url !== "string" || !pageOf(helm.link.base, url) || !from?.url.startsWith(`${helm.link.base}/app/`)) return false;
  helm.show(url).catch((error) => console.warn("[helm] couldn't go there", String(error)));
  return true;
}

/** The two sides of Browse / Chat. Both stay in the tab they are pressed in, whatever other tabs are open. */
helm.chatHere = async () => {
  const from = active() as Tab | null;
  if (!from || !isNewTab(from.url) || helm.link.state !== "live") return;
  await go(from.id, newChatUrl(helm.link.base));
};
/** `beside`: the page holds something that would go with it, so it stays and the New Tab gets a tab of its own. In a split Ardia shows no New Tab page. */
function browse(beside: boolean): boolean {
  const from = active() as Tab | null;
  if (!from || chatOf(helm.link.base, from.url) !== "new") return false;
  (beside || from.splitId ? openNewTab() : go(from.id, NEW_TAB)).catch((error) => console.warn("[helm] Browse", String(error)));
  return true;
}

/** Work is a bookmark: one that was closed comes back as one. */
const showBoard = async () => { if (helm.link.base) await showIn(boardUrl(helm.link.base), undefined, undefined, "tile"); };

/** Put a chat on screen, in the tab it already has when there is one. */
const showChat = (chat: string) => beside(() => showIn(chatUrl(helm.link.base, chat)));

/** Never opens a chat beside a pass that may be adding it. */
async function beside(show: () => Promise<void>) {
  while (working) await new Promise((done) => setTimeout(done, 20));
  working = true;
  try {
    await show();
    for (const tab of list()) track(tab);
  } finally {
    working = false;
    if (again) { again = false; void sync(); }
  }
}
helm.link.onShow = showChat;
helm.link.onPage = (url) => helm.show(url, undefined, true);

command.on((event: { command: string }) => {
  const run = { "helm.newChat": newChat, "helm.settings": helm.settings, "helm.board": showBoard, "helm.apps": () => openPlace("apps"),
    "helm.chats": () => openPlace("chats"), "helm.clips": () => openPlace("clips"), "helm.handOver": handOver, "helm.stopAgents": stopAgents, "helm.search": openSearch, "helm.silence": () => silence(true), "helm.sound": () => silence(false), "helm.look": useLook, "helm.lookBack": restoreLook }[event.command];
  run?.().catch((error) => console.warn(`[helm] ${event.command}`, String(error)));
});

/** The menu hides the sidebar without asking the action hook, so a hidden one is shown again. */
async function keepSidebar(ids: string[]) {
  for (const window of ids) {
    const now = await call("windows.get", { window }).catch(() => null) as { kind?: string; tabsShown?: boolean } | null;
    if (now?.kind === "normal" && now.tabsShown === false) await call("windows.setLayout", { window, layout: "sidebar", tabsShown: true });
  }
}

async function start() {
  // Helm's sidebar always stays.
  await bindAction("toggleSidebar", "helm.keepSidebar", "replace").catch((error: unknown) => console.warn("[helm]", String(error)));
  const measure = () => {
    const { sidebarWidth, interfaceScale: scale = 1, sidebarTextSize: size, minimalismMode: small } = (snapshot({ include: ["settings"] }) as {
      settings: { sidebarWidth: number; interfaceScale?: number; sidebarTextSize?: string | number; minimalismMode?: boolean } }).settings;
    const text = (typeof size === "number" ? size : { large: 15, larger: 17 }[size ?? ""] ?? 13) / 13;
    const width = sidebarWidth * scale, rows = { scale, text, height: Math.round((small ? 28 : 34) * text), icon: Math.round((small ? 14 : 16) * text / 2) * 2 };
    if (width === helm.sidebar && JSON.stringify(rows) === JSON.stringify(helm.rows)) return;
    helm.sidebar = width; helm.rows = rows; helm.changed();
  };
  measure();
  const readThemes = () => {
    const { profiles } = snapshot({ include: ["profiles"] }) as { profiles: Record<string, { theme?: unknown }> };
    helm.themed = new Set(Object.keys(profiles).filter((id) => profiles[id]!.theme)); helm.changed();
  };
  readThemes();
  changed.on((event) => {
    if (event.topics.includes("profiles")) readThemes();
    if (event.settingsChanged) measure();
    if (event.changedWindows.length) void keepSidebar(event.changedWindows).catch(() => {});
    if (event.settingsChanged || event.changedTabs.length || event.removedTabs.length || event.changedWindows.length) helm.redrawBookmarks?.();
  });
  themeChanged.on(() => { helm.redrawBookmarks?.(); helm.changed(); });
  startSearch();
  void registerSlot({ slot: "settings.section", key: "general", mode: "append", view: "src/ardia-settings.tsx" }).catch((error) => console.warn("[helm] line in Ardia's settings", String(error)));
  await completeLook().catch((error) => console.warn("[helm] look", String(error)));
  await showBookmarks().catch((error) => console.warn("[helm] bookmark selection", String(error)));
  closedChats = ((await get("closed")) as Record<string, Closed> | null) ?? {};
  helm.named = ((await get("named")) as Record<string, string> | null) ?? {};
  first = !(await get("seeded"));
  let was = helm.link.state;
  helm.link.onChange(() => {
    helm.changed(); void sync();
    if (helm.link.state !== was) { was = helm.link.state; void findApp(); }
  });
  void findApp(); setInterval(() => void findApp(), 5000);
  // One view is drawn in all windows, and isn't told in which. So the window in front decides.
  const front = () => {
    const now = !!(active() as Tab | null)?.private;
    if (now !== helm.inPrivate) { helm.inPrivate = now; helm.changed(); searchKey(); }
  };
  front(); activeChanged.on(front);
  activeChanged.on(() => { if (isNewTab((active() as Tab | null)?.url ?? "-")) void refreshPlaces(); });
  opened.on(track);
  updated.on(track);
  let building: ReturnType<typeof setTimeout> | undefined;
  helm.rebuild = () => {
    clearTimeout(building);
    // After the row has its new width. A row view that comes and goes, for a tab there is none of, is what makes Ardia do it.
    building = setTimeout(() => {
      registerSlot({ slot: "sidebar.tabRow", key: "helm-none", mode: "append", view: "src/ended.tsx" }).then((handle) => unregister(handle)).catch(() => {});
    }, 40);
  };
  // Ardia draws its own part of a row again by itself, a view of ours only when asked.
  updated.on(({ id }: Tab) => helm.marked.get(id)?.());
  activeChanged.on(() => { for (const redraw of helm.marked.values()) redraw(); });
  tabClosed.on(({ id }: { id: string }) => {
    const chat = chats.get(id);
    drop(id);
    dropAddress(id);
    if (ours.delete(id) || !chat || chat === "new" || [...chats.values()].includes(chat)) return;
    const thread = helm.link.model.threads.get(chat);
    if (!thread) return;
    // Ardia's own clean-up of unused tabs, not the person: what still wants them stays unread and comes back.
    const { closed } = snapshot({ include: ["closed"] }) as { closed?: { cleanedTabs?: { tabId?: string }[] } };
    if (helm.link.model.mark(chat) && closed?.cleanedTabs?.some((item) => item.tabId === id)) { void sync(); return; }
    closedChats[chat] = { at: thread.updatedAt, waiting: helm.link.model.waiting(thread) };
    void set("closed", closedChats);
    if (thread.unreadCount > 0) helm.link.rpc("threads.markRead", { threadId: chat }).catch(() => {});
  });
  await startSilent().catch((error) => console.warn("[helm] silent notifications", String(error)));
  await helm.link.start();
  if (helm.link.base) {
    const ask = offerAsk(helm.link.base).catch((error) => { console.warn("[helm] Ask Helm in the address bar", String(error)); return ""; });
    themePages(helm.link.base, () => helm.link.appKey, ask, openPage, connectSlack, browse);
  }
  for (const tab of list()) track(tab);
  void sync();
  keepBookmarks();
  startAgents();
  console.log("[helm] ready");
}
void start().catch((error) => console.error("[helm] didn't start", String(error)));
