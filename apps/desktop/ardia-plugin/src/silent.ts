import { attach, detach, send } from "ardia/cdp";
import { notify } from "ardia/chrome";
import { registerScript } from "ardia/scripts";
import { get, set } from "ardia/storage";
import { active, closed, list, opened, updated } from "ardia/tabs";
import { LOUD_PAGE, SILENT_PAGE } from "./silent-page";

type Tab = { id: string; url: string; private?: boolean; loading: boolean; asleep: boolean; unloaded: boolean; discarded?: boolean };
/** Sites whose notifications come without the system's sound. Slack's page makes a sound of its own. */
const DEFAULTS: Record<string, boolean> = { "app.slack.com": true };
/** What the person chose, by site. */
let chosen: Record<string, boolean> = {};

/** The site of an address, or "" where there is none to speak of. The plugin's runtime has no complete URL. */
export const siteOf = (url: string) => /^https?:\/\/(?:[^/?#@]*@)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::\d+)?(?:[/?#]|$)/i.exec(url)?.[1].toLowerCase() ?? "";
export const isSilent = (site: string) => chosen[site] ?? DEFAULTS[site] ?? false;

/** Ardia takes 32 addresses for one script. Two for every site: http and https. */
const EACH = 16;
/** What the pages of a site get before they run. */
let atStart = new Set<string>();
/**
 * Only when the plugin starts. A script that comes or goes later makes Ardia start all of the plugin's again, and Helm's open
 * pages lose their link to it until they are loaded anew.
 */
function register() {
  atStart = new Set([...new Set([...Object.keys(DEFAULTS), ...Object.keys(chosen)])].filter(isSilent));
  const all = [...atStart];
  for (let from = 0; from < all.length; from += EACH) {
    registerScript({ id: `silent-${from / EACH}`, matches: all.slice(from, from + EACH).flatMap((site) => [`https://${site}/*`, `http://${site}/*`]),
      code: SILENT_PAGE, runAt: "document_start", world: "MAIN", allFrames: true });
  }
}

/** Brings the page that a tab shows now in line. Not while it loads: DevTools joining then can leave it without the keyboard. */
async function tell(tab: Tab) {
  if (tab.loading || tab.asleep || tab.unloaded || tab.discarded) return;
  try {
    const { session } = await attach(tab.id) as { session: number };
    try { await send(session, "Runtime.evaluate", { expression: isSilent(siteOf(tab.url)) ? SILENT_PAGE : LOUD_PAGE }, null); } finally { await detach(session); }
  } catch (error) { console.warn("[helm] notifications of an open tab", String(error)); }
}

/** Tabs whose page is new since they were last told. */
const fresh = new Set<string>();
function follow(tab: Tab) {
  if (tab.loading || tab.asleep || tab.unloaded || tab.discarded) { fresh.add(tab.id); return; }
  if (!fresh.delete(tab.id)) return;
  const site = siteOf(tab.url);
  // A tab that comes back with the browser may have loaded before the script was there.
  if (site && (isSilent(site) !== atStart.has(site) || (isSilent(site) && early.has(tab.id)))) void tell(tab);
  early.delete(tab.id);
}
const early = new Set<string>();

export async function startSilent() {
  chosen = (await get("silentSites") as Record<string, boolean> | null) ?? {};
  register();
  opened.on(follow);
  updated.on(follow);
  closed.on(({ id }: { id: string }) => { fresh.delete(id); early.delete(id); });
  for (const tab of list() as Tab[]) {
    if (!isSilent(siteOf(tab.url))) continue;
    fresh.add(tab.id); early.add(tab.id); follow(tab);
  }
}

/** For the site of the tab on screen: its open tabs at once, and every page of it from now on. */
export async function silence(on: boolean) {
  const tab = active() as Tab | null, site = siteOf(tab?.url ?? "");
  // The choice is kept, and nothing of a private window may be.
  if (!site || tab?.private) return;
  if (isSilent(site) !== on) {
    chosen = { ...chosen, [site]: on };
    await set("silentSites", chosen);
    await Promise.all((list() as Tab[]).filter((tab) => siteOf(tab.url) === site).map(tell));
  }
  await notify(on ? `Notifications from ${site} are silent now` : `Notifications from ${site} make a sound again`, "");
}
