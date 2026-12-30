/**
 * Universal ⌘P search: query parsing, multi-token fuzzy scoring, ranking into "Top hits" + category groups,
 * and the deep Settings directory. Pure and dependency-free (no React, no store) so it is cheap to test
 * and fast enough to re-rank every keystroke.
 */

export type PaletteCategory = "all" | "tabs" | "chats" | "apps" | "tasks" | "memory" | "history" | "settings" | "commands";
export type PaletteItemCategory = Exclude<PaletteCategory, "all">;

/** Filter pills, in `Tab` / `Shift+Tab` cycle order. */
export const PALETTE_CATEGORIES: readonly { id: PaletteCategory; label: string }[] = [
  { id: "all", label: "All" }, { id: "tabs", label: "Tabs" }, { id: "chats", label: "Chats" }, { id: "apps", label: "Apps" },
  { id: "tasks", label: "Tasks" }, { id: "memory", label: "Memory" }, { id: "history", label: "History" },
  { id: "settings", label: "Settings" }, { id: "commands", label: "Commands" },
];

/** Optional one-character prefixes that scope a query to a category (`>new tab`, `#HLM-12`, `@codex`…). */
export const PALETTE_PREFIXES: Readonly<Record<string, PaletteItemCategory>> = {
  ">": "commands", "#": "tasks", "@": "chats", "/": "tabs", "?": "memory", ",": "settings",
};

export interface ParsedPaletteQuery {
  /** Category the prefix asked for (`undefined` without a prefix). */
  category?: PaletteItemCategory;
  /** The query without its prefix, trimmed. */
  text: string;
}

/** Split an optional category prefix off the raw input (`"#hlm-12"` → tasks / `"hlm-12"`). */
export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const trimmed = raw.trimStart();
  const category = PALETTE_PREFIXES[trimmed.charAt(0)];
  return category ? { category, text: trimmed.slice(1).trim() } : { text: raw.trim() };
}

/** The pill `delta` steps away from `current` (wraps). */
export function cyclePaletteCategory(current: PaletteCategory, delta: 1 | -1): PaletteCategory {
  const index = PALETTE_CATEGORIES.findIndex((item) => item.id === current);
  const next = (Math.max(0, index) + delta + PALETTE_CATEGORIES.length) % PALETTE_CATEGORIES.length;
  return PALETTE_CATEGORIES[next]!.id;
}

/** What the scorer reads from an item (the palette's rows extend this with an icon and an action). */
export interface PaletteSearchable {
  key: string;
  category: PaletteItemCategory;
  /** Section heading when results are grouped (`Open tabs`, `Chats`, `Settings`…). */
  group: string;
  title: string;
  subtitle?: string;
  /** Right-aligned hint (shortcut, key, host); also searchable. */
  meta?: string;
  keywords?: readonly string[];
  /** Epoch ms of the last use / update: recent items float up. */
  recencyMs?: number;
  /** Flat score bonus for items that should win ties (the open tab over a history entry for the same page). */
  boost?: number;
  /** The pod already matched this item server-side (message contents, memory search): never drop it. */
  remote?: boolean;
}

export function paletteTokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

const WORD_START = /[^a-z0-9]+/;

/** Words of a field (separators and camelCase both split). */
function words(text: string): string[] {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(WORD_START).filter(Boolean);
}

/**
 * How well one query token matches one field, 0–100:
 * exact 100 › prefix 85 › whole word 78 › word prefix 70 › initials 60 › substring 45 › fuzzy subsequence ≤ 32.
 */
export function matchToken(field: string, token: string): number {
  if (!field || !token) return 0;
  const text = field.toLowerCase();
  if (text === token) return 100;
  if (text.startsWith(token)) return 85;
  const parts = words(field);
  if (parts.includes(token)) return 78;
  if (parts.some((word) => word.startsWith(token))) return 70;
  if (token.length >= 2 && parts.length >= token.length && parts.map((word) => word[0]).join("").startsWith(token)) return 60;
  if (text.includes(token)) return 45;
  return fuzzy(text, token);
}

/** Ordered-subsequence match (`slk` → "slack"), scored by how tight it is; must start at a word start. */
function fuzzy(text: string, token: string): number {
  if (token.length < 2) return 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === token[0] && (i === 0 || WORD_START.test(text[i - 1]!))) { start = i; break; }
  }
  if (start < 0) return 0;
  let at = start;
  for (let t = 1; t < token.length; t++) {
    at = text.indexOf(token[t]!, at + 1);
    if (at < 0) return 0;
  }
  const span = at - start + 1;
  if (span > token.length * 4) return 0;
  return Math.round(32 * (token.length / span));
}

const RECENCY_TIERS: readonly [number, number][] = [[3_600_000, 10], [86_400_000, 6], [7 * 86_400_000, 3]];

/** Up to +10 for things touched in the last hour, fading out over a week. */
export function recencyBonus(recencyMs: number | undefined, now = Date.now()): number {
  if (!recencyMs) return 0;
  const age = Math.max(0, now - recencyMs);
  return RECENCY_TIERS.find(([within]) => age <= within)?.[1] ?? 0;
}

/**
 * Relevance of `item` for `rawQuery` (0 = no match). Every token must match somewhere; title matches weigh
 * most, then keywords, then subtitle / meta. The whole phrase in the title and how much of a short title the
 * query covers add a little; recency scales the match (so it reorders close calls but never lifts a weak match
 * over a strong one); `boost` adds last.
 */
export function scorePaletteItem(item: PaletteSearchable, rawQuery: string, now = Date.now()): number {
  const tokens = paletteTokens(rawQuery);
  const recency = recencyBonus(item.recencyMs, now);
  const boost = item.boost ?? 0;
  if (!tokens.length) return 1 + recency + boost;
  const fields: [string | undefined, number][] = [
    [item.title, 1], [item.subtitle, 0.6], [item.meta, 0.55], ...(item.keywords ?? []).map((keyword): [string, number] => [keyword, 0.75]),
  ];
  let total = 0;
  for (const token of tokens) {
    let best = 0;
    for (const [field, weight] of fields) {
      if (!field) continue;
      const score = matchToken(field, token) * weight;
      if (score > best) best = score;
    }
    if (!best) return item.remote ? 25 * (1 + recency / 100) + boost : 0;
    total += best;
  }
  const title = item.title.toLowerCase();
  const phrase = tokens.length > 1 && title.includes(tokens.join(" ")) ? 12 : 0;
  const titleHits = tokens.filter((token) => matchToken(item.title, token) > 0);
  const coverage = titleHits.length ? 8 * Math.min(1, titleHits.join("").length / Math.max(1, title.replace(/\s+/g, "").length)) : 0;
  return (total / tokens.length + phrase + coverage) * (1 + recency / 100) + boost;
}

export interface ScoredPaletteItem<T extends PaletteSearchable> {
  item: T;
  score: number;
}

/** Items matching `query` (and `category` unless `"all"`), best first; ties keep the input order. */
export function rankPaletteItems<T extends PaletteSearchable>(items: readonly T[], query: string, category: PaletteCategory = "all", now = Date.now()): ScoredPaletteItem<T>[] {
  const seen = new Set<string>();
  const out: (ScoredPaletteItem<T> & { order: number })[] = [];
  items.forEach((item, order) => {
    if (seen.has(item.key) || (category !== "all" && item.category !== category)) return;
    const score = scorePaletteItem(item, query, now);
    if (score <= 0) return;
    seen.add(item.key);
    out.push({ item, score, order });
  });
  return out.sort((a, b) => b.score - a.score || a.order - b.order).map(({ item, score }) => ({ item, score }));
}

export interface PaletteSection<T> {
  title: string;
  items: T[];
}

/**
 * Raycast-style layout for a ranked list: in `All`, the best `topHits` across every category lead as
 * "Top hits", then the rest grouped by `group` (the group with the best remaining match first), each capped
 * at `perGroup`. Inside a single category there is no Top hits section and groups are allowed more rows.
 */
export function groupPaletteResults<T extends PaletteSearchable>(
  ranked: readonly ScoredPaletteItem<T>[],
  opts: { category?: PaletteCategory; topHits?: number; perGroup?: number } = {},
): PaletteSection<T>[] {
  const all = (opts.category ?? "all") === "all";
  const topCount = all ? (opts.topHits ?? 4) : 0;
  const perGroup = opts.perGroup ?? (all ? 5 : 40);
  const sections: PaletteSection<T>[] = [];
  const top = ranked.slice(0, topCount).map(({ item }) => item);
  if (top.length && ranked.length > topCount) sections.push({ title: "Top hits", items: top });
  const rest = top.length && ranked.length > topCount ? ranked.slice(topCount) : ranked;
  const groups = new Map<string, T[]>();
  for (const { item } of rest) {
    const list = groups.get(item.group) ?? [];
    if (list.length < perGroup) list.push(item);
    groups.set(item.group, list);
  }
  for (const [title, items] of groups) sections.push({ title, items });
  return sections;
}

/* ------------------------------------------------------------------------ */
/* Deep Settings directory                                                  */
/* ------------------------------------------------------------------------ */

/** Mirrors the store's `SettingsTab` (kept local so this module stays dependency-free). */
export type PaletteSettingsTab = "general" | "habits" | "memory" | "shortcuts" | "quiet" | "permissions" | "dictation" | "browser" | "pods" | "hub" | "integrations" | "skills" | "harnesses" | "secrets" | "updates";

export const DEVELOPER_MODE_STORAGE_KEY = "helm.developerMode";

/** Read the persisted Developer Mode preference (`localStorage["helm.developerMode"] === "on"`). */
export function readDeveloperMode(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

export interface SettingsEntry {
  id: string;
  tab: PaletteSettingsTab;
  title: string;
  keywords: readonly string[];
  /** Hidden in the palette when Developer Mode is off. */
  devOnly?: boolean;
}

/** Filter out developer-only Settings entries when `developerMode` is off (defaults to `readDeveloperMode()`). */
export function filterSettingsEntries<T extends Pick<SettingsEntry, "devOnly">>(
  entries: readonly T[],
  developerMode: boolean = readDeveloperMode(),
): T[] {
  return developerMode ? [...entries] : entries.filter((entry) => !entry.devOnly);
}

/** Settings pages, in rail order. */
export const SETTINGS_TABS: readonly SettingsEntry[] = [
  { id: "general", tab: "general", title: "General", keywords: ["appearance", "theme", "pod", "connection", "typing", "preferences"] },
  { id: "habits", tab: "habits", title: "Habits", keywords: ["approvals", "always ask", "allow", "permissions", "confirm", "force push", "send"] },
  { id: "memory", tab: "memory", title: "Memory", keywords: ["memory", "matters", "remember", "facts", "context", "knowledge"] },
  { id: "shortcuts", tab: "shortcuts", title: "Shortcuts", keywords: ["keyboard", "hotkeys", "keybindings", "navigation", "remap", "apps", "screens"] },
  { id: "quiet", tab: "quiet", title: "Quiet Time", keywords: ["do not disturb", "dnd", "focus", "schedule", "notifications", "hours"] },
  { id: "permissions", tab: "permissions", title: "Permissions", keywords: ["os access", "privacy", "site permissions"] },
  { id: "dictation", tab: "dictation", title: "Dictation", keywords: ["voice", "speech", "transcribe"] },
  { id: "browser", tab: "browser", title: "Browser & Extensions", keywords: ["chrome", "extensions", "ublock", "search engine", "bookmarks"] },
  { id: "pods", tab: "pods", title: "Pods & Mesh", keywords: ["pod", "mesh", "sync", "tailscale", "local engine"] },
  { id: "hub", tab: "hub", title: "Helm Hub", keywords: ["team", "server", "proxy", "issues"] },
  { id: "integrations", tab: "integrations", title: "Integrations", keywords: ["connectors", "routing rules", "mcp", "events"] },
  { id: "skills", tab: "skills", title: "Skills", keywords: ["skills", "runbooks", "guides", "playbooks", "browser", "builder", "instructions"] },
  { id: "harnesses", tab: "harnesses", title: "Harnesses & Runs", keywords: ["acp", "cli", "runs", "tokens", "cost", "spend"], devOnly: true },
  { id: "secrets", tab: "secrets", title: "Secrets & Data", keywords: ["api keys", "vault", "import", "data", "secret requests", "credentials"] },
  { id: "updates", tab: "updates", title: "Updates", keywords: ["release", "version", "upgrade"] },
];

/** Specific settings people look for by name, each pointing at the page that holds it. */
export const SETTINGS_DIRECTORY: readonly SettingsEntry[] = [
  { id: "theme", tab: "general", title: "Theme & Appearance", keywords: ["dark mode", "light mode", "system theme", "colors", "appearance"] },
  { id: "developer-mode", tab: "general", title: "Developer Mode", keywords: ["developer mode", "dev mode", "t3", "github pr", "diagnostics", "debug", "mcp", "harnesses", "advanced"] },
  { id: "pod-connection", tab: "general", title: "Pod connection", keywords: ["connect to another pod", "pod selection", "server url"] },
  { id: "spellcheck", tab: "general", title: "Autocorrect & spellcheck", keywords: ["typing", "spelling", "autocorrect"] },
  { id: "crash-reporting", tab: "general", title: "Crash & error reporting", keywords: ["sentry", "crash logs", "telemetry", "diagnostics"] },
  { id: "nav-shortcuts", tab: "shortcuts", title: "App & screen keyboard shortcuts", keywords: ["shortcuts", "hotkeys", "keybindings", "work", "board", "browser", "chat", "slack", "remap"] },
  { id: "internal-model", tab: "harnesses", title: "Internal model", keywords: ["background model", "codex", "gpt-6-luna", "memory writer", "judge", "studio", "acp", "cloud"], devOnly: true },
  { id: "habit-new", tab: "habits", title: "Add a standing habit", keywords: ["always ask", "don't ask", "approval", "allow without asking"] },
  { id: "os-permissions", tab: "permissions", title: "Microphone, Camera & Screen Recording", keywords: ["permissions", "mic", "camera", "screen recording", "screen capture", "privacy", "os access"] },
  { id: "notifications", tab: "permissions", title: "Notifications & site permissions", keywords: ["notifications", "allow", "block", "site rules", "activity log"] },
  { id: "dictation-hotkey", tab: "dictation", title: "Voice dictation & hotkey", keywords: ["whisper", "voice", "speech to text", "hotkey", "push to talk", "auto paste"] },
  { id: "dictation-mics", tab: "dictation", title: "Microphones & desk setups", keywords: ["mic", "microphone", "input device", "audio", "select microphone"] },
  { id: "dictation-polish", tab: "dictation", title: "Smart polish & personal dictionary", keywords: ["cleanup", "vocabulary", "dictionary", "gemini"] },
  { id: "point-ask", tab: "dictation", title: "Ask Helm shortcut", keywords: ["voice", "talk", "point and ask", "screen question", "hotkey", "crosshair"] },
  { id: "ublock", tab: "browser", title: "uBlock Origin & ad blocking", keywords: ["ublock", "ad blocker", "adblock", "content blocker"] },
  { id: "extensions", tab: "browser", title: "Chrome extensions", keywords: ["extensions", "unpacked", "add-ons", "plugins"] },
  { id: "search-engine", tab: "browser", title: "Default search engine", keywords: ["google", "duckduckgo", "kagi", "bing", "search"] },
  { id: "session-restore", tab: "browser", title: "Restore tabs on startup", keywords: ["session restore", "reopen tabs", "startup"] },
  { id: "browsing-data", tab: "browser", title: "Browsing data & history", keywords: ["clear history", "cookies", "cache", "bookmarks bar"] },
  { id: "tailscale", tab: "pods", title: "Tailscale & remote pods", keywords: ["tailscale", "tailnet", "remote pod", "join code", "pairing"] },
  { id: "mesh", tab: "pods", title: "Mesh sync & browser routing", keywords: ["mesh", "sync", "replication", "browser control", "anchor"] },
  { id: "local-engine", tab: "pods", title: "Local engine (this computer)", keywords: ["helmd", "helm", "cli", "path", "terminal", "local pod", "start automatically"] },
  { id: "hub-connect", tab: "hub", title: "Helm Hub connection & API key", keywords: ["hub", "team server", "api key", "sync"] },
  { id: "hub-proxy", tab: "hub", title: "LLM & dictation proxy via Helm Hub", keywords: ["hub proxy", "proxy", "llm proxy", "dictation proxy"] },
  { id: "hub-clips", tab: "hub", title: "Clips upload & shared scripts", keywords: ["clips upload", "share clips", "master template", "onboarding"] },
  { id: "hub-issues", tab: "hub", title: "Issue reports", keywords: ["issues", "feedback"] },
  { id: "hub-webhooks", tab: "integrations", title: "Webhooks", keywords: ["webhook", "hub", "github", "slack", "linear", "secret"] },
  { id: "mcp-servers", tab: "integrations", title: "MCP servers", keywords: ["mcp", "model context protocol", "tools", "oauth"], devOnly: true },
  { id: "connectors", tab: "integrations", title: "Event connectors & routing rules", keywords: ["slack", "github", "stripe", "linear", "gmail", "connectors", "routing", "webhooks"] },
  { id: "t3-code", tab: "integrations", title: "T3 Code delegation", keywords: ["t3", "mcp", "coding agent", "delegate"], devOnly: true },
  { id: "diagnostics", tab: "integrations", title: "Pod diagnostics", keywords: ["diagnostics bundle", "logs", "debug", "crash logs"], devOnly: true },
  { id: "harness-list", tab: "harnesses", title: "Agent harnesses (Codex, Claude, OpenCode…)", keywords: ["codex", "claude", "claude code", "opencode", "antigravity", "gemini", "acp", "harness"], devOnly: true },
  { id: "models", tab: "harnesses", title: "Models & reasoning effort", keywords: ["model", "reasoning effort", "thinking", "llm"], devOnly: true },
  { id: "runs-spend", tab: "harnesses", title: "Runs, tokens & spend", keywords: ["usage", "cost", "tokens", "runs", "billing"], devOnly: true },
  { id: "secrets-vault", tab: "secrets", title: "API keys & secrets vault", keywords: ["api keys", "secrets", "vault", "credentials", "tokens"] },
  { id: "import-export", tab: "secrets", title: "Import & export data", keywords: ["import", "export", "muse", "helm v1", "backup"], devOnly: true },
  { id: "auto-update", tab: "updates", title: "Auto-update & release channel", keywords: ["auto update", "release channel", "beta", "stable", "version"] },
];
