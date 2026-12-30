import { call } from "ardia/browser";
import { layout, list, opened, restoreLayout, updated } from "ardia/tabs";
import { changed as stateChanged } from "ardia/state";
import { siteOf } from "./silent";
import { helm } from "./store";

/**
 * Bookmarks don't get lost by accident: a tile that is unpinned or dragged out goes back once, and a line below the
 * bookmarks says so. Unpinned again soon after, it goes: a plugin can't unpin for the person, and nobody may be stuck.
 *
 * Ardia tells that a tile was unpinned, never by whom, and only afterwards. So nothing is done where it could be another
 * computer's doing (sync is on), where nobody would see the line (no sidebar), or for a tab that left its window or profile.
 */
type Tab = { id: string; windowId: string; profile: string; pinKind: "tile" | "row" | null; private: boolean; title: string; asleep?: boolean; unloaded?: boolean; splitId?: string | null };
type Saved = { id: string; url: string; title: string; customTitle: string | null; favicon: string | null; pinKind: string | null; homeUrl: string | null; pinKey: string | null; folderId: string | null };
type Place = { windowId: string; profile: string };
type Tiles = Place & { tabs: Saved[]; folders: { id: string; name: string }[] };

/** Unpinned again within this time, it is meant. */
const AGAIN = 60_000;
/** A folder or a selection comes as one event for each tab. */
const BURST = 8;
const SETTLE = 250;
export const SHOWN = 9_000;

/** The bookmarks of each window and profile as they last were at rest. */
const known = new Map<string, Tiles>();
/** When a tile was put back. */
const back = new Map<string, number>();
const gone = new Set<string>();
let settling: ReturnType<typeof setTimeout> | undefined, burst: ReturnType<typeof setTimeout> | undefined, hide: ReturnType<typeof setTimeout> | undefined;
let working = false;

const placeOf = ({ windowId, profile }: Place) => `${windowId} ${profile}`;
const tilesOf = (at: Place): Tiles | undefined => {
  try {
    const { tabs, folders } = layout(at) as { tabs: Saved[]; folders: Tiles["folders"] };
    return { ...at, tabs: tabs.filter((tab) => tab.pinKind === "tile"), folders };
  } catch { return undefined; }
};

function remember() {
  if (working || gone.size) return;
  const now = new Map<string, Tiles>();
  for (const tab of list() as Tab[]) {
    if (tab.private || tab.pinKind !== "tile" || now.has(placeOf(tab))) continue;
    const tiles = tilesOf({ windowId: tab.windowId, profile: tab.profile });
    if (tiles) now.set(placeOf(tab), tiles);
  }
  known.clear();
  for (const [key, tiles] of now) known.set(key, tiles);
}
/** Not put off by each new change: a page whose title never rests would keep this from ever running. */
function soon() { settling ??= setTimeout(() => { settling = undefined; remember(); }, SETTLE); }

function left(tab: Tab) {
  const was = !tab.private && tab.pinKind !== "tile" && known.get(placeOf(tab))?.tabs.some((item) => item.id === tab.id);
  if (!was) { soon(); return; }
  if (working) return;
  const at = back.get(tab.id);
  back.delete(tab.id);
  if (at && Date.now() - at < AGAIN) {
    // No bookmark any more, at once: one drag can come as several changes.
    for (const tiles of known.values()) tiles.tabs = tiles.tabs.filter((item) => item.id !== tab.id);
    soon();
    return;
  }
  gone.add(tab.id);
  clearTimeout(burst);
  burst = setTimeout(() => { void putBack(); }, BURST);
}

/** Addresses `restoreLayout` takes. It refuses all tiles for one it doesn't. */
const takes = (url: string | null) => !url || /^(https?|file|about|chrome|chrome-extension|ardia):/.test(url);
/** A sleeping tile gets the icon that is passed, and Ardia drops one of another kind or size. */
const iconStays = ({ favicon }: Saved, tab?: Tab) => (!!tab && !tab.asleep && !tab.unloaded) || !favicon || (/^(https?:|data:image\/)/.test(favicon) && favicon.length <= 64 * 1024);

/** Whether what happened was done by the person in front of this window, as far as it can be told, and they would see the line. */
async function mine(windowId: string): Promise<boolean> {
  const [sync, window] = await Promise.all([call("sync.status"), call("windows.get", { window: windowId })]) as [{ enabled?: boolean }, { kind?: string; tabsShown?: boolean }];
  return !sync.enabled && window.kind === "normal" && window.tabsShown !== false;
}

async function putBack() {
  const ids = [...gone], names: string[] = [];
  working = true;
  try {
    for (const was of known.values()) {
      const here = new Map((list() as Tab[]).map((tab) => [tab.id, tab]));
      // In a split it can't be a tile, so it was put there on purpose.
      const lost = was.tabs.filter(({ id }) => { const tab = here.get(id); return ids.includes(id) && tab && tab.pinKind !== "tile" && !tab.splitId && placeOf(tab) === placeOf(was); });
      if (!lost.length || !(await mine(was.windowId))) continue;
      // The same bookmark in a second window is another tab there, and Ardia would make two of it.
      const elsewhere = new Set([...known.values()].filter((tiles) => tiles !== was).flatMap((tiles) => tiles.tabs.map(({ pinKey }) => pinKey)));
      if (lost.some(({ pinKey }) => pinKey && elsewhere.has(pinKey))) continue;
      const rest = (tilesOf(was)?.tabs ?? []).filter(({ id }) => !lost.some((item) => item.id === id));
      if (![...rest, ...lost].every((item) => !!item.url && takes(item.url) && takes(item.homeUrl) && iconStays(item, here.get(item.id)))) continue;
      // Before anything can fail: whatever happens now, the next time it goes.
      for (const { id } of lost) back.set(id, Date.now());
      // The only call that makes a tile of a tab without loading it anew. The folder is only passing.
      // Ardia refuses it for a window that is closing, and where the pins are shared with others: then it stands.
      const made = await call("pins.createFolder", { tabs: lost.map(({ id }) => id) }).then(() => true, () => false);
      const now = made && tilesOf(was);
      if (!now) continue;
      const present = new Map(now.tabs.map((tab) => [tab.id, tab])), lostIds = new Set(lost.map(({ id }) => id));
      // The others stay as they are now. Each lost one goes behind the one it was behind.
      const order = now.tabs.filter(({ id }) => !lostIds.has(id)).map(({ id }) => id);
      for (const { id } of lost) {
        const before = was.tabs.slice(0, was.tabs.findIndex((item) => item.id === id)).reverse().find((item) => order.includes(item.id));
        order.splice(before ? order.indexOf(before.id) + 1 : 0, 0, id);
      }
      // Tiles that are passed become the last ones, so only those from the first lost one on.
      const tabs = order.slice(order.findIndex((id) => lostIds.has(id))).filter((id) => present.has(id)).map((id) => {
        const tab = present.get(id)!, from = lost.find((item) => item.id === id) ?? tab;
        return { ...tab, pinKey: id, active: false, folderId: from.folderId, homeUrl: from.homeUrl, customTitle: from.customTitle };
      });
      const folders = [...now.folders, ...was.folders.filter(({ id }) => !now.folders.some((folder) => folder.id === id))].filter(({ id }) => tabs.some((tab) => tab.folderId === id));
      await restoreLayout({ windowId: was.windowId, profile: was.profile, tabs, folders });
      for (const { id, customTitle, title, url } of lost) { names.push(customTitle || here.get(id)?.title || title || siteOf(url)); }
    }
  } catch (error) {
    console.warn("[helm] bookmarks", String(error));
  } finally {
    gone.clear();
    working = false;
    remember();
  }
  if (!names.length) return;
  helm.kept = names;
  helm.changed();
  clearTimeout(hide);
  hide = setTimeout(() => { helm.kept = []; helm.changed(); }, SHOWN);
}

export function keepBookmarks() {
  remember();
  opened.on(soon);
  updated.on(left);
  stateChanged.on((event: { changedTabs: string[]; removedTabs: string[]; changedWindows: string[] }) => {
    if (event.changedTabs.length || event.removedTabs.length || event.changedWindows.length) soon();
  });
}
