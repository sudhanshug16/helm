/**
 * Which of Helm's pages an address opens: `/app/?popout=section:<name>&bare=1`. See `places-url.ts` for what follows
 * the `#`.
 */
export const POPOUT_SECTIONS = ["board", "apps", "agents", "clips", "memory", "settings"] as const;
export type PopoutSectionId = (typeof POPOUT_SECTIONS)[number];
export type PopoutKey = `section:${PopoutSectionId}`;
export type PopoutTarget = { section: PopoutSectionId; key: PopoutKey };

/** Where an address that is none of Helm's pages goes, such as a bare `/app/`. Relative: the dev page has no `/app/`. */
export const NEW_CHAT_SEARCH = "?popout=section:agents&bare=1#new";

const SECTION_LABELS: Record<PopoutSectionId, string> = {
  board: "Work", apps: "Apps", agents: "Chat", clips: "Clips", memory: "Memory", settings: "Settings",
};

/** Parse a `section:<section>` key (anything else is `undefined`). */
export function parsePopoutKey(raw: string | null | undefined): PopoutTarget | undefined {
  const section = POPOUT_SECTIONS.find((name) => raw === `section:${name}`);
  return section && { section, key: `section:${section}` };
}

/** The page an address asks for, if it is one. */
export function popoutTargetFromSearch(search: string): PopoutTarget | undefined {
  const params = new URLSearchParams(search);
  return params.get("bare") === "1" ? parsePopoutKey(params.get("popout")) : undefined;
}

export const popoutLabel = (target: PopoutTarget): string => SECTION_LABELS[target.section];
