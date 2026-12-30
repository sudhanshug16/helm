import { paths } from "ardia/fs";
import { activate, active, list, open } from "ardia/tabs";
import { appsUrl, boardUrl, clipsUrl, historyUrl, keysText, settingsUrl } from "./model";
import { helm } from "./store";

/** Helm's pages a person can go to from a New Tab. */
export type PlaceId = "board" | "apps" | "automations" | "chats" | "clips" | "settings";
export interface Place { id: PlaceId; name: string; /** Ardia icon name. */ icon: string; /** Things that wait for the person. */ count?: number }

const URLS: Record<PlaceId, (base: string) => string> = {
  board: boardUrl, apps: appsUrl, automations: (base) => `${appsUrl(base)}#automations`, chats: historyUrl, clips: clipsUrl, settings: settingsUrl,
};

/** In the order they are shown. Empty until Helm is set up. Automations are one switch away in Apps. */
export function places(): Place[] {
  if (!helm.link.base) return [];
  void refreshPlaces();
  const count = helm.link.model.waitingTasks();
  return [
    { id: "board", name: "Work", icon: "rectangle.split.3x1", ...(count > 0 && { count }) },
    { id: "apps", name: "Apps", icon: "square.grid.2x2" },
    { id: "chats", name: "All chats", icon: "clock" },
    ...(helm.clips ? [{ id: "clips", name: "Clips", icon: "video" } as const] : []),
    { id: "settings", name: "Settings", icon: "gearshape" },
  ];
}

/** Goes to the place's tab when it is open, else opens it in `tabId`. */
export async function openPlace(id: PlaceId, tabId?: string): Promise<void> {
  if (helm.link.base) await helm.show(URLS[id](helm.link.base), tabId);
}

/** "⌘J" or "Ctrl+J": the shortcut the person has for Ask Helm. Empty when there is none, or it isn't registered. */
export function askShortcut(): string {
  void refreshPlaces();
  return helm.shortcut;
}

const EVERY = 4000;
/**
 * helmd has no event for the app's shortcut or for clips, so they are asked for again when a New Tab is drawn or comes
 * on screen. Drawing it again after a change asks nothing more: that is within the same few seconds.
 */
export async function refreshPlaces(): Promise<void> {
  if (!helm.link.base || Date.now() - helm.asked < EVERY) return;
  helm.asked = Date.now();
  const [shortcut, clips] = await Promise.all([
    // Without the key the app left in helm.json it would only refuse.
    (helm.link.appKey ? helm.link.app("pointAsk.get") : Promise.resolve()).then((now) => now?.config?.enabled && now.config.shortcut && now.registration?.registered
      ? keysText(String(now.config.shortcut), /^\/Users\//.test(paths().homeDir ?? "")) : "").catch(() => ""),
    // A pod that is away for a moment still has its clips.
    helm.link.rpc("clips.list").then((now) => now.clips.length > 0).catch(() => helm.clips),
  ]);
  if (shortcut === helm.shortcut && clips === helm.clips) return;
  helm.shortcut = shortcut; helm.clips = clips;
  helm.changed();
}

export const NEW_TAB = "ardia://newtab";
export const isNewTab = (url: string) => /^(ardia:\/\/newtab\/?)?$/.test(url);
/** Ardia's New Tab page. One that is already open and unused in this window is shown instead of adding another. */
export async function openNewTab() {
  const here = active();
  const unused = list().find((tab: { url: string; windowId: string; profile: string; pinned: boolean; splitId?: string | null }) =>
    isNewTab(tab.url) && !tab.pinned && !tab.splitId && tab.windowId === here?.windowId && tab.profile === here?.profile);
  if (unused) await activate(unused.id);
  else await open(NEW_TAB);
}
