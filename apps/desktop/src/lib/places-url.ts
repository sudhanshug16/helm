/**
 * The addresses of Helm's places as browser tabs: `<base>/app/?popout=section:<name>&bare=1#<item>`.
 * Free of DOM and store imports: the Helm app's main process builds the same addresses. The Helm plugin for Ardia
 * keeps its own copy (`ardia-plugin/src/model.ts`) and opens nothing that doesn't look like one of these.
 */
export type HelmPlace =
  | { place: "chat"; id: string; messageId?: string }
  | { place: "new-chat" | "chats" }
  | { place: "board" | "clips" | "memory"; id?: string }
  | { place: "apps"; id?: string; pageId?: string }
  /** `scripted`: Apps written as scripts; `automations`: the ones without a page; `schedules`: recurring/event triggers. */
  | { place: "scripted" | "automations" | "schedules"; id?: string }
  /** `join`: a Hub's join link, for the page to ask about. It leaves the address as soon as it was read. */
  | { place: "settings"; tab?: string; join?: string };

const SECTIONS = {
  chat: "agents", "new-chat": "agents", chats: "agents", board: "board", apps: "apps", scripted: "apps", automations: "apps", schedules: "apps",
  clips: "clips", memory: "memory", settings: "settings",
} as const satisfies Record<HelmPlace["place"], string>;
export const placeSection = (target: HelmPlace) => SECTIONS[target.place];

const item = (name: string, id: string | undefined) => id ? `${name}=${encodeURIComponent(id)}` : "";

/** What comes after the `#`; empty for a place's first page. */
export function placeHash(target: HelmPlace): string {
  switch (target.place) {
    case "chat": return [item("thread", target.id), item("message", target.messageId)].filter(Boolean).join("&");
    case "new-chat": return "new";
    case "chats": return "history";
    case "board": return item("task", target.id);
    case "apps": return [item("app", target.id), target.id ? item("page", target.pageId) : ""].filter(Boolean).join("&");
    case "scripted": case "automations": case "schedules": return item(target.place, target.id) || target.place;
    case "clips": return item("clip", target.id);
    case "memory": return item("matter", target.id);
    case "settings": return [item("tab", target.tab), item("join", target.join)].filter(Boolean).join("&");
  }
}

/** `base`: where helmd serves Helm's interface, such as `http://helm.localhost:4242`. */
export function placeUrl(base: string, target: HelmPlace): string {
  const hash = placeHash(target);
  return `${base.replace(/\/+$/, "")}/app/?popout=section:${placeSection(target)}&bare=1${hash && `#${hash}`}`;
}

/** The place a page of `section` shows for its hash. An unknown hash is the section's first page; chats have none. */
export function parsePlaceHash(section: string, hash: string): HelmPlace | undefined {
  const value = new URLSearchParams(hash.replace(/^#/, ""));
  const get = (name: string) => value.get(name) || undefined;
  const id = (name: string) => { const found = get(name); return found ? { id: found } : {}; };
  switch (section) {
    case "agents": {
      const thread = get("thread"), messageId = get("message");
      return thread ? { place: "chat", id: thread, ...(messageId && { messageId }) }
        : value.has("history") ? { place: "chats" } : value.has("new") ? { place: "new-chat" } : undefined;
    }
    case "board": return { place: "board", ...id("task") };
    case "apps": {
      for (const place of ["scripted", "automations", "schedules"] as const) if (value.has(place)) return { place, ...id(place) };
      const pageId = get("page");
      return { place: "apps", ...id("app"), ...(pageId && { pageId }) };
    }
    case "clips": return { place: "clips", ...id("clip") };
    case "memory": return { place: "memory", ...id("matter") };
    case "settings": { const tab = get("tab"), join = get("join"); return { place: "settings", ...(tab && { tab }), ...(join && { join }) }; }
    default: return undefined;
  }
}
