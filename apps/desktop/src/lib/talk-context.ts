import {
  activityLabel,
  activityTargetKey,
  formatActivityAge,
  type UserActivityInput,
  type UserViewContext,
} from "@helm/protocol";

/**
 * Talk to Agent context block. The spoken request stays first; a compact
 * `<helm_view_context>` block follows with what the owner was looking at and
 * a few recent places, each with the handle an agent needs (`tabId`,
 * `taskId`, `threadId`, …). `ThreadMessages` folds the block into a chip.
 */

export const VIEW_CONTEXT_OPEN = "<helm_view_context>";
export const VIEW_CONTEXT_CLOSE = "</helm_view_context>";
/** Recent views listed under the current one. */
export const TALK_RECENT_LIMIT = 4;

type RecentEntry = Pick<UserActivityInput, "ts" | "kind" | "title" | "subtitle" | "appName" | "tabId" | "entityId" | "url" | "section" | "appId">;

const one = (text: string, max = 160) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The id an agent passes to follow up (`tabId=7`, `taskId=task_…`, `threadId=thr_…`). */
function handleOf(e: Pick<RecentEntry, "kind" | "tabId" | "entityId" | "subtitle">): string | undefined {
  switch (e.kind) {
    case "web_app":
    case "browser_tab":
      return e.tabId !== undefined ? `tabId=${e.tabId}` : undefined;
    case "task":
      return e.entityId ? `${e.subtitle ? `${e.subtitle}, ` : ""}taskId=${e.entityId}` : undefined;
    case "thread":
      return e.entityId ? `threadId=${e.entityId}` : undefined;
    case "agent":
      return e.entityId ? `agentId=${e.entityId}` : undefined;
    case "macro":
      return e.entityId ? `macroId=${e.entityId}` : undefined;
    case "clip":
      return e.entityId ? `clipId=${e.entityId}` : undefined;
    default:
      return undefined;
  }
}

/** Label without the parenthesized key a task label already carries (the handle repeats it). */
function labelOf(e: RecentEntry): string {
  return one(activityLabel(e.kind === "task" ? { ...e, subtitle: undefined } : e));
}

function describeEntry(e: RecentEntry, withUrl: boolean): string {
  const handle = handleOf(e);
  const url = withUrl && e.url ? ` · ${one(e.url, 200)}` : "";
  return `${labelOf(e)}${handle ? ` (${handle})` : ""}${url}`;
}

/** The current Helm view as an entry-shaped record (so it shares labels / handles with history). */
function viewAsEntry(view: UserViewContext, recent: readonly RecentEntry[]): RecentEntry | undefined {
  // The tracker's own visit for this entity knows its kind exactly; fall back to the section.
  const known = view.entityId ? recent.find((e) => e.entityId === view.entityId && e.section === view.section) : undefined;
  const kind: RecentEntry["kind"] | undefined = known?.kind ?? ({
    app: "web_app", browser: "browser_tab", board: view.entityId ? "task" : "board", inbox: view.entityId ? "task" : "inbox",
    agents: view.entityId?.startsWith("thr_") ? "thread" : "agent", macros: "macro", clips: "clip", memory: "memory", settings: "settings",
  } as const)[view.section as "app"];
  if (!kind) return undefined;
  return {
    ts: view.capturedAt, kind, section: view.section, title: view.entityTitle ?? view.title ?? "", appName: view.appName, appId: view.appId,
    tabId: view.tabId, entityId: view.entityId, url: view.url,
    subtitle: kind === "board" || kind === "inbox" ? view.projectName : known?.subtitle,
  };
}

/**
 * Append what the owner was looking at to a Talk to Agent transcript.
 * Returns the transcript unchanged when there is no context (sharing off).
 */
export function formatTalkToAgentMessage(
  transcript: string,
  context: UserViewContext | undefined,
  recent: readonly RecentEntry[] = [],
  nowMs: number = Date.now(),
): string {
  const text = transcript.trim();
  if (!context) return text;
  const lines: string[] = [];
  const current = viewAsEntry(context, recent);
  const currentKey = current ? activityTargetKey(current) : undefined;
  if (context.helmFocused && current) {
    lines.push(`Viewing in Helm: ${describeEntry(current, true)}`);
  } else {
    const app = context.focusedOsApp?.trim();
    const title = context.focusedOsWindowTitle?.trim();
    lines.push(`Viewing outside Helm: ${app ? one(app, 80) : "another app"}${title ? ` — "${one(title)}"` : ""}`);
    if (current) lines.push(`Last Helm view: ${describeEntry(current, true)}`);
  }
  const seen = new Set<string>(currentKey ? [currentKey] : []);
  const earlier: string[] = [];
  for (const entry of recent) {
    if (earlier.length >= TALK_RECENT_LIMIT) break;
    if (entry.kind === "os_app") continue;
    const key = activityTargetKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    const ago = formatActivityAge((nowMs - Date.parse(entry.ts)) / 1000);
    earlier.push(`- ${ago}: ${describeEntry(entry, false)}`);
  }
  if (earlier.length) lines.push("Recently:", ...earlier);
  lines.push("(Captured when I started talking. Fuller history: helm_user_activity.)");
  return `${text}\n\n${VIEW_CONTEXT_OPEN}\n${lines.join("\n")}\n${VIEW_CONTEXT_CLOSE}`;
}

export interface ParsedTalkContext {
  body: string;
  /** Lines inside the block (undefined when the message has none). */
  context?: string[];
  /** One-line summary for the chip: `Admin — "Order #4821"`. */
  summary?: string;
}

const BLOCK = /\n*<helm_view_context>\n([\s\S]*?)\n<\/helm_view_context>\s*$/;

/** Inverse of {@link formatTalkToAgentMessage}: split the trailing context block from the spoken text. */
export function parseTalkToAgentContext(content: string): ParsedTalkContext {
  const match = BLOCK.exec(content);
  if (!match) return { body: content };
  const context = match[1]!.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  const head = context[0] ?? "";
  const summary = head
    .replace(/^Viewing in Helm: /, "")
    .replace(/^Viewing outside Helm: /, "")
    .replace(/ \((?:tabId|taskId|threadId|agentId|macroId|clipId|T-\d+)[^)]*\)/, "")
    .replace(/ · \S+$/, "");
  return { body: content.slice(0, match.index).trimEnd(), context, summary: summary || undefined };
}
