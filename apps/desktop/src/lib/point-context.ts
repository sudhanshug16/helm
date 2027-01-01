import { dictationShortcut } from "@helm/protocol";
import { create } from "zustand";

/**
 * Point & Ask: what the owner pointed at on screen, and the `<helm_point_context>` block that
 * carries it to the agent. The question stays first; the block follows with the source app,
 * the element's role + text, surrounding context and a screenshot path. `ThreadMessages`
 * folds the block into a "Pointed at …" / "Viewing …" chip, like `<helm_view_context>`.
 */

/** The Dictate & Paste hotkey, which Ask Helm must not reuse. */
export function reservedHotkeys(dictation: { enabled?: boolean; shortcut?: string } | undefined, platform: string): Array<{ label: string; shortcut: string }> {
  return dictation?.enabled ? [{ label: "Dictate & Paste", shortcut: dictationShortcut(dictation, platform) }] : [];
}

export interface PointRect { x: number; y: number; width: number; height: number }

/** Where a point target came from. Only `os` and `region` are made now; the `helm-*` ones are in older chats. */
export type PointSource =
  /** Any OS app, via the macOS Accessibility helper. */
  | "os"
  /** A tab of the browser Helm used to have. */
  | "helm-tab"
  /** Helm's own window. */
  | "helm-shell"
  /** A dragged rectangle (no element). */
  | "region";

export interface PointTarget {
  /** `screen`: the whole window that was in front when Ask Helm opened. */
  kind: "element" | "region" | "screen";
  source: PointSource;
  /** Global screen rect in logical points / DIP (top-left origin). */
  bounds: PointRect;
  appName?: string;
  bundleId?: string;
  pid?: number;
  windowTitle?: string;
  role?: string;
  title?: string;
  description?: string;
  value?: string;
  /** One-line preview for the floating chip. */
  snippet?: string;
  /** Element + surrounding context, capped (~4 KB). */
  contextText?: string;
  /** `helm-tab` only. */
  tabId?: number;
  appId?: string;
  /** The page's address: a browser's front page when macOS reports it. */
  url?: string;
}

/** A cropped screenshot of the pointed-at element / region saved by the main process. */
export interface PointScreenshot {
  path: string;
  width: number;
  height: number;
  sizeBytes: number;
  /** Small data URL preview for the composer chip (never sent to the agent). */
  thumbDataUrl?: string;
}

export const POINT_CONTEXT_OPEN = "<helm_point_context>";
export const POINT_CONTEXT_CLOSE = "</helm_point_context>";
/** Cap for the element / surrounding context text inside the block. */
export const POINT_CONTEXT_MAX = 6000;

const one = (text: string | undefined, max = 160): string => {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Strip characters that would let pointed-at text forge or close the context block. */
function sanitizeBlockText(text: string): string {
  return text.replace(/<\/?helm_(?:point|view)_context>/gi, "").replace(/\r\n?/g, "\n");
}

function capText(text: string, max: number): string {
  const clean = sanitizeBlockText(text).trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** `AXStaticText` → `static text`, `button` stays `button`. */
export function friendlyRole(role: string | undefined): string | undefined {
  if (!role) return undefined;
  const bare = role.replace(/^AX/, "");
  if (!bare) return undefined;
  return bare.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

/** Display label for the source app (`Slack`, `Helm`, `Admin (Helm Web App)`). */
export function pointAppLabel(target: Pick<PointTarget, "source" | "appName">): string {
  const name = one(target.appName, 60);
  if (target.source === "helm-shell") return "Helm";
  if (target.source === "helm-tab") return name || "Helm Browser";
  return name || (target.source === "region" ? "Screen region" : "App");
}

/** {@link pointAppLabel} for the composer, summary and chat title: a whole screen with no known app is just "Screen". */
export function pointContextLabel(target: PointTarget): string {
  return target.kind === "screen" && target.source === "os" && !one(target.appName) ? "Screen" : pointAppLabel(target);
}

/**
 * What is on a captured screen besides its app: the window title without a trailing app name
 * (`Pull requests - Google Chrome` → `Pull requests`), else the snippet; empty when that only repeats the app.
 */
export function pointScreenDetail(target: PointTarget, max = 60): string {
  const app = pointAppLabel(target);
  const distinct = (value: string | undefined) => {
    const flat = one(value, 300);
    if (flat.toLowerCase() === app.toLowerCase()) return "";
    const head = flat.toLowerCase().endsWith(app.toLowerCase()) ? /^(.+?)\s[-–—|·]\s$/.exec(flat.slice(0, -app.length)) : null;
    return one(head ? head[1] : flat, max);
  };
  return distinct(target.windowTitle) || distinct(target.snippet || target.title);
}

/** Semantic icon shown in the hover chip / composer header for a point target. */
export type PointIconKind =
  | "chat" | "mail" | "calendar" | "terminal" | "code" | "sheet" | "doc" | "design" | "browser" | "region" | "helm" | "app";

const ICON_RULES: ReadonlyArray<[PointIconKind, RegExp]> = [
  ["chat", /slack|discord|teams|messages|whatsapp|telegram|signal|messenger|mattermost|zulip|intercom|\bchat/],
  ["mail", /mail|outlook|superhuman|spark|airmail|mimestream|hey\.com|proton\.me/],
  ["calendar", /calendar|fantastical|\bcron\b|busycal|ical/],
  ["terminal", /terminal|iterm|warp|ghostty|alacritty|kitty|wezterm|hyper\b|tmux/],
  ["code", /xcode|vscode|visual studio|cursor|\bzed\b|jetbrains|intellij|webstorm|pycharm|goland|sublime|nova\b|neovim|\bvim\b|github|gitlab|bitbucket|\bcode\b/],
  ["sheet", /excel|numbers|spreadsheet|airtable|\bsheets?\b|smartsheet/],
  ["design", /figma|sketch|photoshop|illustrator|pixelmator|affinity|canva|framer|miro/],
  ["doc", /notes|notion|obsidian|\bbear\b|craft|textedit|pages|\bword\b|docs?\b|quip|confluence|preview|pdf|readme/],
  ["browser", /safari|chrome|chromium|firefox|\barc\b|brave|edge|opera|orion|vivaldi|browser/],
];

/** Which icon to show for a target: by source, then app name / bundle id / URL keywords. */
export function pointIconKind(target: Pick<PointTarget, "kind" | "source" | "appName" | "bundleId" | "url">): PointIconKind {
  if (target.kind === "region" || target.source === "region") return "region";
  if (target.source === "helm-shell") return "helm";
  if (target.kind === "screen" && target.source === "os" && !target.appName) return "region";
  let host = "";
  try { host = target.url ? `${new URL(target.url).hostname} ${new URL(target.url).pathname}` : ""; } catch { /* not a URL */ }
  const haystack = `${target.appName ?? ""} ${target.bundleId ?? ""} ${host}`.toLowerCase();
  for (const [kind, rule] of ICON_RULES) if (rule.test(haystack)) return kind;
  return target.source === "helm-tab" ? "browser" : "app";
}

/** Human-friendly live status for a running tool call: `browser_click` → `Clicking…`. */
export function pointToolStatus(tool: string): string {
  const bare = tool.replace(/^mcp__.+?__/, "").replace(/^helm_/, "").toLowerCase();
  const rules: Array<[RegExp, string]> = [
    [/snapshot|screenshot|read_page|page_text|extract|get_text|scrape/, "Reading page…"],
    [/navigate|open|goto|visit/, "Opening page…"],
    [/click|press|tap/, "Clicking…"],
    [/type|fill|input|keyboard/, "Typing…"],
    [/scroll/, "Scrolling…"],
    [/search|find|query|grep/, "Searching…"],
    [/memory|fact|recall/, "Checking memory…"],
    [/task_(create|update|move)/, "Updating tasks…"],
    [/task/, "Looking at tasks…"],
    [/schedule_list/, "Checking schedules…"],
    [/schedule/, "Updating schedules…"],
    [/thread_(send|reply)|send_message|post/, "Sending a message…"],
    [/thread|message|inbox/, "Reading messages…"],
    [/bash|shell|exec|terminal|command|run/, "Running a command…"],
    [/read|file|fetch|get|list|view/, "Reading…"],
    [/write|edit|save|upsert|create/, "Writing…"],
  ];
  for (const [rule, label] of rules) if (rule.test(bare)) return label;
  const words = bare.replace(/[_\-.]+/g, " ").trim();
  return words ? `Running ${words}…` : "Working…";
}

/** One-line chip summary: `Slack · "I'll write back to all three…"`, `Helm · Board`. */
export function pointSummary(target: PointTarget): string {
  const app = pointContextLabel(target);
  if (target.kind === "screen") {
    const detail = pointScreenDetail(target);
    if (!detail) return app;
    return target.source === "helm-shell" ? `${app} · ${detail}` : `${app} · "${detail}"`;
  }
  if (target.kind === "region") return `${app} · region ${Math.round(target.bounds.width)}×${Math.round(target.bounds.height)}`;
  const snippet = one(target.snippet || target.title || target.value || target.description, 60);
  return snippet ? `${app} · "${snippet}"` : app;
}

function sourceLine(target: PointTarget): string {
  switch (target.source) {
    case "helm-tab": {
      const handle = target.tabId !== undefined ? ` (tabId=${target.tabId})` : "";
      const kind = target.appId ? "Helm Web App" : "Helm Browser tab";
      // A whole screen lists its address on a `URL:` line of its own.
      return `Source: ${kind} · ${pointAppLabel(target)}${handle}${target.url && target.kind !== "screen" ? ` · ${one(target.url, 300)}` : ""}`;
    }
    case "helm-shell":
      return `Source: Helm app UI${target.windowTitle ? ` · "${one(target.windowTitle)}"` : ""}`;
    case "region":
      return `Source: dragged screen region${target.appName ? ` over ${one(target.appName, 80)}` : ""}${target.windowTitle ? ` — "${one(target.windowTitle)}"` : ""}`;
    default: {
      const app = one(target.appName, 80) || (target.kind === "screen" ? "the owner's screen" : "another app");
      const bundle = target.bundleId ? ` (${one(target.bundleId, 120)})` : "";
      return `Source: ${app}${bundle}${target.windowTitle ? ` · window "${one(target.windowTitle)}"` : ""}`;
    }
  }
}

export interface FormatPointMessageInput {
  question: string;
  target: PointTarget;
  /** `path` is a file on the owner's computer; leave it out once the image is stored on the pod. */
  screenshot?: Pick<PointScreenshot, "width" | "height"> & { path?: string };
}

const POINTED_AT = "Pointed at: ";
const VIEWING = "Viewing: ";

/**
 * The message sent to the agent: the question, then the `<helm_point_context>` block.
 * Pointed-at text is capped and can never close or forge the block.
 */
export function formatPointMessage({ question, target, screenshot }: FormatPointMessageInput): string {
  const text = question.trim();
  const lines: string[] = [`${target.kind === "screen" ? VIEWING : POINTED_AT}${pointSummary(target)}`, sourceLine(target)];
  if (target.kind === "element") {
    const role = friendlyRole(target.role);
    const label = one(target.title || target.description, 200);
    if (role || label) lines.push(`Element: ${role ?? "element"}${label ? ` "${label}"` : ""}`);
    if (target.value && target.value !== target.title) lines.push(`Value: ${one(target.value, 300)}`);
  }
  if (target.kind === "screen") {
    if (target.url) lines.push(`URL: ${one(target.url, 1000)}`);
  } else {
    const b = target.bounds;
    lines.push(`Bounds: x=${Math.round(b.x)} y=${Math.round(b.y)} ${Math.round(b.width)}×${Math.round(b.height)} (screen points)`);
  }
  if (screenshot) {
    const size = `${screenshot.width}×${screenshot.height} PNG`;
    lines.push(`Screenshot: ${screenshot.path ? `${screenshot.path} (${size}, attached)` : `attached (${size})`}`);
  }
  const context = target.contextText ? capText(target.contextText, POINT_CONTEXT_MAX) : "";
  if (context) lines.push("Context:", context);
  else if (target.kind === "region") lines.push("(No text captured for this region; see the screenshot.)");
  else if (target.kind === "screen") lines.push(screenshot ? "(No text captured for this screen; see the attached screenshot.)" : "(No text or screenshot captured for this screen.)");
  const block = lines.map(sanitizeBlockText).join("\n");
  return `${text}\n\n${POINT_CONTEXT_OPEN}\n${block}\n${POINT_CONTEXT_CLOSE}`;
}

export interface ParsedPointContext {
  body: string;
  /** Lines inside the block (undefined when the message has none). */
  context?: string[];
  /** One-line summary for the chip: `Slack · "Launch review"`. */
  summary?: string;
  /** The block describes the whole screen the owner was on, not something they picked. */
  viewing?: true;
}

const BLOCK = /\n*<helm_point_context>\n([\s\S]*?)\n<\/helm_point_context>\s*$/;

/** Inverse of {@link formatPointMessage}: split the trailing point block from the question. */
export function parsePointContext(content: string): ParsedPointContext {
  const match = BLOCK.exec(content);
  if (!match) return { body: content };
  const context = match[1]!.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  const head = context.find((line) => line.startsWith(POINTED_AT) || line.startsWith(VIEWING));
  const viewing = head?.startsWith(VIEWING);
  const summary = head?.slice((viewing ? VIEWING : POINTED_AT).length).trim();
  return { body: content.slice(0, match.index).trimEnd(), context, summary: summary || undefined, ...(viewing && { viewing }) };
}

/* ------------------------- hotkey settings (local) ------------------------ */

export const POINT_ASK_DEFAULT_SHORTCUT = "CommandOrControl+J";

export interface PointAskConfig {
  enabled: boolean;
  /** Electron accelerator; empty = no hotkey. */
  shortcut: string;
  /** Agent to ask; empty = Talk to Agent target, else the default agent. */
  agentRoleId?: string;
}

export const POINT_ASK_STORAGE_KEY = "helm.pointAsk";
const STORAGE_KEY = POINT_ASK_STORAGE_KEY;

export function defaultPointAskConfig(): PointAskConfig {
  return { enabled: true, shortcut: POINT_ASK_DEFAULT_SHORTCUT };
}

/** Coerce stored JSON into a config (unknown / malformed → defaults). */
export function parsePointAskConfig(raw: unknown): PointAskConfig {
  const base = defaultPointAskConfig();
  if (!raw || typeof raw !== "object") return base;
  const value = raw as Record<string, unknown>;
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : base.enabled,
    shortcut: typeof value.shortcut === "string" ? value.shortcut.trim() : base.shortcut,
    ...(typeof value.agentRoleId === "string" && value.agentRoleId && { agentRoleId: value.agentRoleId }),
  };
}

export function readPointAskConfig(): PointAskConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return parsePointAskConfig(raw ? JSON.parse(raw) : undefined);
  } catch {
    return defaultPointAskConfig();
  }
}

let pointAskPrefSync: ((config: PointAskConfig) => void) | undefined;

export function savePointAskConfig(config: PointAskConfig): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch { /* storage may be disabled */ }
  pointAskPrefSync?.(config);
}

export interface PointAskPrefState {
  config: PointAskConfig;
  setConfig(config: PointAskConfig): void;
  refresh(): void;
}

/** Reactive store for device-local Ask Helm hotkey config (kept in sync with `savePointAskConfig` and cross-window `storage` events). */
export const usePointAskPref = /* @__PURE__ */ create<PointAskPrefState>((set) => {
  const apply = (config: PointAskConfig) => {
    usePointAskPref.getInitialState().config = config;
    set({ config });
  };
  pointAskPrefSync = apply;
  return {
    config: readPointAskConfig(),
    setConfig: (config) => {
      savePointAskConfig(config);
      apply(config);
    },
    refresh: () => apply(readPointAskConfig()),
  };
});

/** Subscribe to cross-window `localStorage` changes for Ask Helm config. Returns a cleanup function. */
export function subscribePointAskStorage(): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== POINT_ASK_STORAGE_KEY) return;
    usePointAskPref.getState().refresh();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/* ---------------------- floating mini-chat (IPC shapes) ------------------- */

export interface PointChatMessage {
  id: string;
  role: "owner" | "agent";
  text: string;
  /** Still streaming from the pod. */
  streaming?: boolean;
}

/** Live state of a Point & Ask conversation, pushed from the Helm renderer (which owns the pod stream). */
export interface PointChatSnapshot {
  sessionId: string;
  threadId?: string;
  agentName?: string;
  phase: "sending" | "working" | "done" | "error";
  /** `Running browser_click…`, `Thinking…`. */
  status?: string;
  messages: PointChatMessage[];
  error?: string;
}

export interface PointAgentOption { id: string; name: string }

/** Main → popover render state. */
export interface PointPopoverState {
  phase: "compose" | "chat";
  theme: "dark" | "light";
  isMac: boolean;
  kind: PointTarget["kind"] | "plain";
  appLabel: string;
  summary: string;
  snippet: string;
  thumb?: string;
  /** Semantic icon for the context header (`pointIconKind`). */
  icon?: PointIconKind;
  /** The screen behind the composer is still being read. */
  capturing?: boolean;
  /** The context was attached automatically: offer × to ask without it. */
  clearable?: boolean;
  /** The popover sits above its anchor: it grows upward (keeps its bottom edge). */
  growUp?: boolean;
  agents: PointAgentOption[];
  agentRoleId?: string;
  dictationAvailable: boolean;
  chat?: PointChatSnapshot;
  /** Dictated text to append to the input (id increments per insert). */
  insert?: { id: number; text: string };
  error?: string;
}

/** Main → overlay render state. */
export interface PointOverlayState {
  mode: "pointing" | "anchored";
  theme: "dark" | "light";
  isMac: boolean;
  /** Overlay-local rect kept highlighted after a selection. */
  anchor?: PointRect;
}

/** Overlay `hit` response: what to highlight (overlay-local rect) plus an optional hint pill. */
export interface PointHoverResult {
  token?: number;
  local?: PointRect;
  appLabel?: string;
  icon?: PointIconKind;
  snippet?: string;
  hint?: "accessibility" | "region-only";
}
