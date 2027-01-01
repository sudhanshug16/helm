/**
 * What the search panel (Cmd+P in the browser) shows for what was typed: Helm's things and Ardia's tabs and bookmarks in
 * one list, each thing once. No React and no store, so the hidden page, the panel and the tests share it.
 */
import { parsePlaceHash, type HelmPlace } from "./places-url";

export type SearchGroup = "Tabs" | "Chats" | "Work" | "Projects" | "Apps" | "Automations" | "Clips" | "Memory" | "Bookmarks" | "Helm";
export type SearchTarget = { tab: string } | { place: HelmPlace } | { bookmark: string } | { project: string } | { action: "ask" | "record" };
export interface SearchItem {
  /** `chat:<id>`, `task:<id>`, `place:board`, `url:<address>`: the same thing has the same key, wherever it comes from. */
  key: string;
  /** Other keys it answers to: the chat of a task is that task. */
  also?: string[];
  group: SearchGroup;
  title: string;
  /** Faint, at the end of the row. */
  detail?: string;
  words?: string[];
  /** Last change. */
  at?: number;
  /** Last time the person was there. */
  seen?: number;
  lift?: number;
  /** helmd found it for exactly this text, such as in a chat's messages. */
  found?: string;
  /** The tab in front. */
  here?: boolean;
  target: SearchTarget;
}
export interface OpenTab { id: string; title: string; url: string; at?: number; here?: boolean }
export interface Bookmark { id: string; title: string; url: string }
export interface Visit { url: string; at: number }
export interface SearchSection { title: string; items: SearchItem[] }

export function placeKey(place: HelmPlace): string {
  switch (place.place) {
    case "chat": return `chat:${place.id}`;
    case "settings": return place.tab ? `settings:${place.tab}` : "place:settings";
    case "new-chat": case "chats": return `place:${place.place}`;
    default: {
      const kind = { board: "task", apps: "app", scripted: "automation", automations: "automation", schedules: "schedule", clips: "clip", memory: "memory" }[place.place];
      return place.id ? `${kind}:${place.id}` : `place:${place.place === "scripted" ? "apps" : place.place}`;
    }
  }
}

export function urlKey(base: string, url: string): string {
  if (base && url.startsWith(`${base}/app/`)) {
    const { searchParams, hash } = new URL(url);
    const place = parsePlaceHash((searchParams.get("popout") ?? "").replace(/^section:/, ""), hash);
    if (place) return placeKey(place);
  }
  return `url:${url.replace(/\/$/, "")}`;
}

const host = (url: string) => { try { return new URL(url).host.replace(/^www\./, ""); } catch { return ""; } };
const later = (a: number | undefined, b: number | undefined) => Math.max(a ?? 0, b ?? 0) || undefined;
const isNewTab = (url: string) => /^(ardia:\/\/newtab\/?|about:blank)?$/.test(url);

/** Everything once. A thing with an open tab goes to that tab. */
export function mergeItems(base: string, helm: readonly SearchItem[], tabs: readonly OpenTab[], bookmarks: readonly Bookmark[], visits: readonly Visit[]): SearchItem[] {
  const items: SearchItem[] = [], byKey = new Map<string, SearchItem>();
  const add = (item: SearchItem) => { items.push(item); for (const key of [item.key, ...(item.also ?? [])]) if (!byKey.has(key)) byKey.set(key, item); };
  for (const item of helm) add({ ...item });
  for (const { url, at } of visits) { const item = byKey.get(urlKey(base, url)); if (item) item.seen = later(item.seen, at); }
  // The one used last first: of two tabs with the same page that is the one to go to.
  for (const tab of [...tabs].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))) {
    if (isNewTab(tab.url)) continue;
    const key = urlKey(base, tab.url), item = byKey.get(key);
    if (item) {
      item.seen = later(item.seen, tab.at);
      if (tab.here) item.here = true;
      if (!("tab" in item.target)) { item.target = { tab: tab.id }; item.lift = Math.max(item.lift ?? 0, 0) + 3; }
    } else add({ key, group: "Tabs", title: tab.title.trim() || host(tab.url) || tab.url, detail: host(tab.url), words: [host(tab.url) + pathOf(tab.url)], seen: tab.at, lift: 3, here: tab.here, target: { tab: tab.id } });
  }
  for (const { id, title, url } of bookmarks) {
    const key = urlKey(base, url);
    if (!byKey.has(key)) add({ key, group: "Bookmarks", title: title.trim() || host(url) || url, detail: host(url), words: [host(url) + pathOf(url)], target: { bookmark: id } });
  }
  return items;
}
const pathOf = (url: string) => { try { return new URL(url).pathname; } catch { return ""; } };

const APART = /[^\p{L}\p{N}]+/u;
const wordsOf = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(APART).filter(Boolean);

/** How well one typed word fits one text, 0 to 100. `loose`: also letters in order, such as "slk" for Slack. */
export function matchWord(text: string, typed: string, loose = false): number {
  const low = text.toLowerCase();
  if (low.includes(typed)) {
    if (low === typed) return 100;
    if (low.startsWith(typed)) return 85;
    const words = wordsOf(text);
    return words.includes(typed) ? 78 : words.some((word) => word.startsWith(typed)) ? 70 : typed.length > 1 ? 45 : 0;
  }
  if (!loose || typed.length < 2) return 0;
  if (wordsOf(text).map((word) => word[0]).join("").startsWith(typed)) return 60;
  let start = -1;
  for (let i = 0; i < low.length && start < 0; i++) if (low[i] === typed[0] && (i === 0 || APART.test(low[i - 1]!))) start = i;
  let at = start;
  for (let i = 1; at >= 0 && i < typed.length; i++) at = low.indexOf(typed[i]!, at + 1);
  return at < 0 || at - start + 1 > typed.length * 2 ? 0 : Math.round(32 * typed.length / (at - start + 1));
}

const HOUR = 3_600_000;
const fresh = (at: number | undefined, now: number) => !at ? 0 : now - at < HOUR ? 10 : now - at < 24 * HOUR ? 6 : now - at < 7 * 24 * HOUR ? 3 : 0;

/** 0: it doesn't fit. Every typed word has to fit somewhere. */
export function scoreItem(item: SearchItem, typed: string, now = Date.now()): number {
  const tokens = typed.toLowerCase().split(/\s+/).filter(Boolean), title = item.title.toLowerCase();
  const recent = 1 + fresh(later(item.at, item.seen), now) / 100;
  let total = 0, inTitle = 0;
  for (const token of tokens) {
    let best = matchWord(item.title, token, true);
    if (best) inTitle += token.length;
    for (const word of [item.detail ?? "", ...(item.words ?? [])]) best = Math.max(best, matchWord(word, token) * 0.7);
    if (!best) return item.found === typed.trim() ? 25 * recent : 0;
    total += best;
  }
  if (!tokens.length) return 0;
  const phrase = tokens.length > 1 && title.includes(tokens.join(" ")) ? 12 : 0;
  return (total / tokens.length + phrase + 8 * Math.min(1, inTitle / Math.max(1, title.length))) * recent + (item.lift ?? 0);
}

export const RECENT = 8, PER_GROUP = 5, IN_ALL = 14;

/** `found`: what helmd found for the text, beside `items`. With nothing typed: where the person was last, without the tab they are in. */
export function searchSections(items: readonly SearchItem[], typed: string, found: readonly SearchItem[] = [], now = Date.now()): SearchSection[] {
  if (!typed.trim()) {
    const last = items.filter((item) => item.seen && !item.here).sort((a, b) => b.seen! - a.seen!).slice(0, RECENT);
    return last.length ? [{ title: "Recent", items: last }] : [];
  }
  const ranked: { item: SearchItem; score: number }[] = [], taken = new Set<string>();
  const known = new Map<string, SearchItem>();
  for (const item of items) {
    for (const key of [item.key, ...(item.also ?? [])]) known.set(key, item);
    const score = scoreItem(item, typed, now);
    if (score > 0) { ranked.push({ item, score }); for (const key of [item.key, ...(item.also ?? [])]) taken.add(key); }
  }
  for (const item of found) {
    const keys = [item.key, ...(item.also ?? [])], score = keys.some((key) => taken.has(key)) ? 0 : scoreItem(item, typed, now);
    if (score > 0) { ranked.push({ item: { ...item, here: known.get(item.key)?.here }, score }); for (const key of keys) taken.add(key); }
  }
  ranked.sort((a, b) => b.score - a.score);
  const groups = new Map<SearchGroup, SearchItem[]>();
  let count = 0;
  for (const { item } of ranked) {
    const group = groups.get(item.group) ?? [];
    if (group.length === PER_GROUP) continue;
    groups.set(item.group, [...group, item]);
    if (++count === IN_ALL) break;
  }
  return [...groups].map(([title, list]) => ({ title, items: list }));
}
