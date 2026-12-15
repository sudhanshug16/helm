/**
 * Pop-out windows: one shared, Electron-free model for Electron main (`BrowserManager`, `main.ts`) and the
 * React renderer. A pop-out is keyed by what it shows:
 *
 * - `app:<appId>`: a Web App with every one of its tabs.
 * - `section:<section>`: a Helm section (`section:browser` owns every regular Browser tab; the others carry no tabs).
 *
 * The pop-out window loads the same shell with `?popout=<key>`.
 */
import type { WebApp } from "@helm/protocol";

export const POPOUT_SECTIONS = ["browser", "board", "inbox", "macros", "agents", "clips", "memory", "settings"] as const;
export type PopoutSectionId = (typeof POPOUT_SECTIONS)[number];
export type PopoutKey = `app:${string}` | `section:${PopoutSectionId}`;
export type PopoutTarget =
  | { kind: "app"; appId: string; key: `app:${string}` }
  | { kind: "section"; section: PopoutSectionId; key: `section:${PopoutSectionId}` };

/** Query parameter a pop-out shell window is loaded with. */
export const POPOUT_QUERY_PARAM = "popout";

const SECTION_LABELS: Record<PopoutSectionId, string> = {
  browser: "Browser", board: "Board", inbox: "Inbox", macros: "Apps", agents: "Chat", clips: "Clips", memory: "Memory", settings: "Settings",
};

export const popoutKeyForApp = (appId: string): PopoutKey => `app:${appId}`;
export const popoutKeyForSection = (section: PopoutSectionId): PopoutKey => `section:${section}`;

export function isPopoutSection(value: string): value is PopoutSectionId {
  return (POPOUT_SECTIONS as readonly string[]).includes(value);
}

/** Parse a canonical `app:<appId>` / `section:<section>` key (anything else is `undefined`). */
export function parsePopoutKey(raw: string | null | undefined): PopoutTarget | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw.startsWith("app:")) {
    const appId = raw.slice("app:".length);
    return appId.trim() ? { kind: "app", appId, key: `app:${appId}` } : undefined;
  }
  if (raw.startsWith("section:")) {
    const section = raw.slice("section:".length);
    return isPopoutSection(section) ? { kind: "section", section, key: `section:${section}` } : undefined;
  }
  return undefined;
}

/**
 * A canonical key, or a bare legacy Web App id (older `popOutApp(appId)` callers) as `app:<appId>`.
 * A bare id that collides with the `app:` / `section:` prefixes is never reinterpreted.
 */
export function normalizePopoutKey(raw: string | null | undefined): PopoutKey | undefined {
  if (typeof raw !== "string") return undefined;
  const parsed = parsePopoutKey(raw);
  if (parsed) return parsed.key;
  if (raw.startsWith("app:") || raw.startsWith("section:") || !raw.trim()) return undefined;
  return popoutKeyForApp(raw);
}

/** The pop-out a shell window was opened for (`?popout=<key>`), if any. */
export function popoutTargetFromSearch(search: string): PopoutTarget | undefined {
  try {
    return parsePopoutKey(new URLSearchParams(search).get(POPOUT_QUERY_PARAM));
  } catch {
    return undefined;
  }
}

/** Pop-outs that host native tab views (a Web App, or the Browser). */
export function isBrowserPopoutTarget(target: PopoutTarget | undefined): boolean {
  return target?.kind === "app" || (target?.kind === "section" && target.section === "browser");
}

/** Every Web App id among popped-out keys (the legacy `poppedOutApps` list). */
export function poppedOutAppIds(keys: readonly string[]): string[] {
  const ids: string[] = [];
  for (const key of keys) {
    const target = parsePopoutKey(key);
    if (target?.kind === "app") ids.push(target.appId);
  }
  return ids;
}

export function isTargetPoppedOut(keys: readonly string[], key: PopoutKey): boolean {
  return keys.includes(key);
}

export function popoutSectionLabel(section: PopoutSectionId): string {
  return SECTION_LABELS[section];
}

/** Window / menu label: the Web App's name (falling back to its id) or the section's name. */
export function popoutLabel(target: PopoutTarget, webApps: readonly Pick<WebApp, "id" | "name">[]): string {
  if (target.kind === "section") return popoutSectionLabel(target.section);
  return webApps.find((app) => app.id === target.appId)?.name || target.appId;
}
