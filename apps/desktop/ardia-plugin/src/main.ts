import { bindAction, command, registerSlot, unregister } from "ardia/chrome";
import { activate, closed as tabClosed, close, list, open, opened, restoreLayout, updated } from "ardia/tabs";
import { call } from "ardia/browser";
import { changed } from "ardia/state";
import { changed as themeChanged } from "ardia/theme";
import { get, set } from "ardia/storage";
import { handOver, startAgents, stopAgents } from "./agents";
import { chatIcon } from "./icons";
import { boardUrl, chatOf, chatUrl, newChatUrl, settingsUrl, type Closed } from "./model";
import { restoreLook, showBookmarks, useLook } from "./look";
import { offerAsk, refreshAsk } from "./ask";
import { themePages } from "./page-theme";
import { helm } from "./store";

type Tab = { id: string; url: string; title: string; private: boolean };

/** tab id -> chat id, for every open chat tab. */
const chats = new Map<string, string>();
const rows = new Map<string, Promise<number>>();
let closedChats: Record<string, Closed> = {};
let first = true;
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
  if (closedChats[chat]) { delete closedChats[chat]; void set("closed", closedChats); }
  rows.set(tab.id, registerSlot({ slot: "sidebar.tabRow", key: tab.id, mode: "wrap", view: "src/row.tsx", props: { tabId: tab.id, chat } }));
}

function drop(id: string) {
  chats.delete(id);
  const row = rows.get(id);
  rows.delete(id);
  row?.then((handle) => unregister(handle)).catch(() => {});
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
    for (const chat of model.gone(have)) {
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
    if (missing.length) {
      await restoreLayout({ tabs: missing.map((thread) => {
        const title = model.title(thread);
        return { url: chatUrl(base, thread.id), title, favicon: chatIcon(thread.id, title) };
      }) });
      for (const tab of list()) track(tab);
    }
    if (first) {
      first = false;
      if (!list().some((tab: Tab) => tab.url === boardUrl(base))) {
        await restoreLayout({ tabs: [{ url: boardUrl(base), title: "Board", favicon: chatIcon("board", "kanban"), pinKind: "tile", homeUrl: boardUrl(base) }] });
      }
      await set("seeded", true);
    }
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

helm.settings = async () => {
  if (!helm.link.base) return;
  const url = settingsUrl(helm.link.base);
  const there = list().find((tab: Tab) => tab.url.split("#")[0] === url);
  if (there) await activate(there.id);
  else await open(url);
};

/** Put a chat on screen, in the tab it already has when there is one. Never beside a pass that may be adding it. */
async function showChat(chat: string) {
  while (working) await new Promise((done) => setTimeout(done, 20));
  working = true;
  try {
    for (const tab of list()) track(tab);
    const tab = [...chats].find(([, id]) => id === chat)?.[0];
    if (tab) await activate(tab);
    else {
      await open(chatUrl(helm.link.base, chat));
      for (const item of list()) track(item);
    }
  } finally {
    working = false;
    if (again) { again = false; void sync(); }
  }
}
helm.link.onShow = showChat;

command.on((event: { command: string }) => {
  const run = { "helm.newChat": newChat, "helm.settings": helm.settings, "helm.handOver": handOver, "helm.stopAgents": stopAgents, "helm.look": useLook, "helm.lookBack": restoreLook }[event.command];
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
  changed.on((event) => {
    if (event.settingsChanged) void refreshAsk().catch(() => {});
    if (event.changedWindows.length) void keepSidebar(event.changedWindows).catch(() => {});
    if (event.settingsChanged || event.changedTabs.length || event.removedTabs.length || event.changedWindows.length) helm.redrawBookmarks?.();
  });
  themeChanged.on(() => helm.redrawBookmarks?.());
  await showBookmarks().catch((error) => console.warn("[helm] bookmark selection", String(error)));
  closedChats = ((await get("closed")) as Record<string, Closed> | null) ?? {};
  helm.named = ((await get("named")) as Record<string, string> | null) ?? {};
  first = !(await get("seeded"));
  helm.link.onChange(() => { helm.changed(); void sync(); });
  opened.on(track);
  updated.on(track);
  tabClosed.on(({ id }: { id: string }) => {
    const chat = chats.get(id);
    drop(id);
    dropAddress(id);
    if (ours.delete(id) || !chat || chat === "new" || [...chats.values()].includes(chat)) return;
    const thread = helm.link.model.threads.get(chat);
    if (!thread) return;
    closedChats[chat] = { at: thread.updatedAt, waiting: helm.link.model.waiting(thread) };
    void set("closed", closedChats);
    if (thread.unreadCount > 0) helm.link.rpc("threads.markRead", { threadId: chat }).catch(() => {});
  });
  await helm.link.start();
  if (helm.link.base) {
    const ask = offerAsk(helm.link.base).catch((error) => { console.warn("[helm] Ask Helm in the address bar", String(error)); return ""; });
    themePages(helm.link.base, () => helm.link.appKey, ask);
  }
  for (const tab of list()) track(tab);
  void sync();
  startAgents();
  console.log("[helm] ready");
}
void start().catch((error) => console.error("[helm] didn't start", String(error)));
