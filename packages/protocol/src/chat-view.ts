/**
 * Canonical, pure, DOM-free reading of Helm chats:
 * - `messageParts(message, opts)` → ordered `MessagePart[]`
 * - `liveParts(stream, opts)` → the exact same `MessagePart[]` for streaming replies
 * - `timeline(input)` → `TimelineRow[]` with grouped tools, folded repeats (`×N`), cut-short/waiting/moved/failed/missed/handoff/usage
 * - `plainText(parts, opts)` → clean text for search, notifications, lists, Slack, copy, and LLM history
 * - `chatPreview(input)` → canonical title, shortTitle, one-line summary, and status for every list
 *
 * Unites the parsing rules from `tool-format.ts`, `chat-list.ts`, `point-context.ts`,
 * `talk-context.ts`, `composer-quotes.ts`, `browser.ts`, `core/threads.ts`, `chat-titler.ts`,
 * `attention.ts`, and `ardia-plugin/model.ts`.
 */
import {
  HANDOFF_RESULT_AUTHOR_ID,
  isTerminalRunStatus,
  waitingMessages,
  type AgentRun,
  type MessageOrder,
  type MessageOrderEntry,
  type Thread,
  type ThreadMessage,
  type ThreadNotices,
} from "./agents";
import type { ChatUi } from "./chat-ui";
import type { Attachment, ToolCall } from "./common";
import { cleanName } from "./device-name";
import { stripBidiControls } from "./text-safety";
import { redactChatDebugText } from "./redact";
import { isIdOf, type ChatUiId, type MessageId, type PodId, type ProjectId, type ThreadId } from "./ids";
import type { SecretRequest } from "./secret-requests";
import type { LiveMessage } from "./rpc";
import type { T3CodeWatch } from "./t3-code";
import { cutShortNotes, formatToolCall, nonZeroExit, whoWaits, type FormattedToolCall } from "./tool-format";
import type { Task } from "./work-graph";

/* ========================================================================== */
/* Message parts                                                              */
/* ========================================================================== */

export type ContextSource = "tab" | "point" | "view" | "app";
export type EventSourceKind = "t3" | "handoff" | "continuity" | "system";
export type EventTone = "ok" | "warn" | "bad" | "quiet";

export interface CitationAnchor {
  start?: number;
  end?: number;
  prefix?: string;
  suffix?: string;
}

export type MessagePart =
  | { kind: "text"; markdown: string }
  | { kind: "tool"; call: ToolCall }
  | { kind: "ui"; ui: ChatUi; call?: ToolCall }
  | { kind: "attachment"; attachment: Attachment }
  | {
      kind: "context";
      source: ContextSource;
      label: string;
      url?: string;
      detail: string;
      tabId?: number;
      appName?: string;
      viewing?: boolean;
      appId?: string;
      pageId?: string;
      componentId?: string;
    }
  | {
      kind: "citation";
      id?: string;
      messageId?: string;
      author?: string;
      quote: string;
      comment?: string;
      anchor?: CitationAnchor;
    }
  | {
      kind: "event";
      source: EventSourceKind;
      tone: EventTone;
      summary: string;
      detail?: string;
      url?: string;
      threadId?: ThreadId;
    };

export type ChatUiLookup = readonly ChatUi[] | ReadonlyMap<string, ChatUi>;

export interface MessagePartsOptions {
  uis?: ChatUiLookup;
}

/* ========================================================================== */
/* Order helpers (shared with daemon harnesses & live stream)                 */
/* ========================================================================== */

/** Merge adjacent `{ text }` entries and drop zero-length `{ text: 0 }` entries. */
export function normalizeMessageOrder(order: readonly MessageOrderEntry[]): MessageOrder {
  const out: MessageOrder = [];
  for (const entry of order) {
    if ("text" in entry) {
      if (entry.text <= 0) continue;
      const prev = out.at(-1);
      if (prev && "text" in prev) prev.text += entry.text;
      else out.push({ text: entry.text });
    } else if (entry.tool) {
      out.push({ tool: entry.tool });
    }
  }
  return out;
}

/**
 * Trim leading/trailing whitespace from `raw` while adjusting the `{ text }` counts in `order`
 * by the exact number of trimmed characters so `messageParts` on the stored message equals
 * `liveParts` on the raw stream.
 */
export function trimOrderedText(raw: string, order: readonly MessageOrderEntry[]): { content: string; order: MessageOrder } {
  const trimmedStart = raw.trimStart();
  const lead = raw.length - trimmedStart.length;
  const content = trimmedStart.trimEnd();
  const trail = trimmedStart.length - content.length;
  const out: MessageOrder = order.map((e) => ({ ...e }));

  let dropLead = lead;
  for (let i = 0; i < out.length && dropLead > 0; i++) {
    const entry = out[i]!;
    if (!("text" in entry)) continue;
    const take = Math.min(entry.text, dropLead);
    entry.text -= take;
    dropLead -= take;
  }

  let dropTrail = trail;
  for (let i = out.length - 1; i >= 0 && dropTrail > 0; i--) {
    const entry = out[i]!;
    if (!("text" in entry)) continue;
    const take = Math.min(entry.text, dropTrail);
    entry.text -= take;
    dropTrail -= take;
  }

  return { content, order: normalizeMessageOrder(out) };
}

/** Convert a `LiveMessage`'s `(textLength, tools[{ at, call }])` into canonical `MessageOrder`. */
export function orderFromLive(textLength: number, tools: readonly { at: number; call: Pick<ToolCall, "id"> }[]): MessageOrder {
  const out: MessageOrder = [];
  let pos = 0;
  for (const { at, call } of tools) {
    const clamped = Math.max(pos, Math.min(at, textLength));
    if (clamped > pos) {
      out.push({ text: clamped - pos });
      pos = clamped;
    }
    out.push({ tool: call.id });
  }
  if (textLength > pos) out.push({ text: textLength - pos });
  return normalizeMessageOrder(out);
}

/* ========================================================================== */
/* UI indexing & matching                                                     */
/* ========================================================================== */

interface UiIndex {
  byId: Map<string, ChatUi>;
  byToolCallId: Map<string, ChatUi>;
}

const uiIndexCache = new WeakMap<object, UiIndex>();

function indexUis(uis: ChatUiLookup | undefined): UiIndex | undefined {
  if (!uis) return undefined;
  const cached = uiIndexCache.get(uis as object);
  if (cached) return cached;
  const byId = new Map<string, ChatUi>();
  const byToolCallId = new Map<string, ChatUi>();
  const iter = Array.isArray(uis) ? uis : (uis as ReadonlyMap<string, ChatUi>).values();
  for (const ui of iter) {
    byId.set(ui.id, ui);
    if (ui.toolCallId) byToolCallId.set(ui.toolCallId, ui);
  }
  const idx = { byId, byToolCallId };
  uiIndexCache.set(uis as object, idx);
  return idx;
}

const SHOWN_UI_RE = /\bshown as (ui_[0-9A-HJKMNP-TV-Z]{26})\b/;

/** Extract a `ui_…` id returned by `helm_show` (or an MCP app) from a tool call's output. */
export function extractUiIdFromToolCall(call: Pick<ToolCall, "tool" | "output">): ChatUiId | undefined {
  const out = call.output;
  if (typeof out === "string") {
    const m = SHOWN_UI_RE.exec(out);
    return m ? (m[1] as ChatUiId) : undefined;
  }
  if (out && typeof out === "object" && !Array.isArray(out)) {
    const rec = out as Record<string, unknown>;
    if (typeof rec.uiId === "string" && isIdOf("chatUi", rec.uiId)) return rec.uiId;
    if (typeof rec.id === "string" && isIdOf("chatUi", rec.id)) return rec.id;
    if (typeof rec.text === "string") {
      const m = SHOWN_UI_RE.exec(rec.text);
      if (m) return m[1] as ChatUiId;
    }
    if (typeof rec.result === "string") {
      const m = SHOWN_UI_RE.exec(rec.result);
      if (m) return m[1] as ChatUiId;
    }
    // MCP tools/call result shape: `{ content: [{ type: "text", text: "shown as ui_…" }] }`
    if (Array.isArray(rec.content)) {
      for (const block of rec.content) {
        if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
          const m = SHOWN_UI_RE.exec((block as { text: string }).text);
          if (m) return m[1] as ChatUiId;
        }
      }
    }
  }
  return undefined;
}

function findUiForCall(call: ToolCall, index: UiIndex | undefined): ChatUi | undefined {
  if (!index) return undefined;
  const direct = index.byToolCallId.get(call.id);
  if (direct) return direct;
  const id = extractUiIdFromToolCall(call);
  return id ? index.byId.get(id) : undefined;
}

/** Find all `ChatUi` snapshots associated with a stored message (by `toolCallId`, `helm_show` output, or `runId`). */
export function matchMessageUis(
  message: Pick<ThreadMessage, "id" | "runId" | "toolCalls">,
  uis: ChatUiLookup | undefined,
): ChatUi[] {
  const idx = indexUis(uis);
  if (!idx || idx.byId.size === 0) return [];
  const found: ChatUi[] = [];
  const seen = new Set<string>();
  for (const call of message.toolCalls ?? []) {
    const ui = findUiForCall(call, idx);
    if (ui && !seen.has(ui.id)) {
      seen.add(ui.id);
      found.push(ui);
    }
  }
  return found;
}

/* ========================================================================== */
/* System event parsers (T3 Code, handoff, continuity)                        */
/* ========================================================================== */

const HANDOFF_RE = /^Background chat "(.*)" \((thr_\w+)\) (finished|answered|failed)\./;

export function isHandoffEventMessage(message: Pick<ThreadMessage, "authorType" | "authorId">): boolean {
  return message.authorType === "system" && message.authorId === HANDOFF_RESULT_AUTHOR_ID;
}

export function isT3EventMessage(message: Pick<ThreadMessage, "authorType" | "authorId" | "authorName">): boolean {
  return message.authorType === "system" && (message.authorId === "t3-mcp-watcher" || message.authorName === "T3 Code");
}

export function isContinuityEventMessage(message: Pick<ThreadMessage, "authorType" | "authorId">): boolean {
  return message.authorType === "system" && message.authorId === "helm-continuity";
}

export function parseHandoffEvent(content: string): Extract<MessagePart, { kind: "event" }> {
  const match = HANDOFF_RE.exec(content.trimStart());
  const title = match?.[1];
  const threadId = match?.[2] as ThreadId | undefined;
  const state = match?.[3];
  return {
    kind: "event",
    source: "handoff",
    tone: state === "failed" ? "bad" : "ok",
    summary: `${title || "Background chat"} ${state ?? "finished"}`,
    detail: content,
    ...(threadId && { threadId }),
  };
}

export function parseT3Event(content: string): Extract<MessagePart, { kind: "event" }> {
  const first = content.trimStart().split("\n", 1)[0] ?? "";
  const url = first.match(/https?:\/\/[^\s)]+/)?.[0];
  const status = (first.match(/settled:\s*\*{0,2}([^*.\n]+?)\*{0,2}\.?\s*$/i)?.[1] ?? "").trim().toLowerCase();
  let summary: string;
  let tone: EventTone;
  if (/waiting|input/.test(status)) {
    summary = "T3 Code waiting for input";
    tone = "warn";
  } else if (/still running|timed? ?out/.test(status)) {
    summary = "T3 Code timed out";
    tone = "warn";
  } else if (/fail|error|unknown/.test(status)) {
    summary = "T3 Code failed";
    tone = "bad";
  } else if (/cancel|interrupt|stop/.test(status)) {
    summary = "T3 Code cancelled";
    tone = "quiet";
  } else if (/complete|idle|done|success/.test(status)) {
    summary = "T3 Code completed";
    tone = "ok";
  } else {
    summary = status ? `T3 Code ${status}` : "T3 Code update";
    tone = "quiet";
  }
  return {
    kind: "event",
    source: "t3",
    tone,
    summary,
    detail: content,
    ...(url && { url }),
  };
}

/* ========================================================================== */
/* Inline context & citation parsers (<helm_…> + [Browser Tab #…])            */
/* ========================================================================== */

const TAB_CONTEXT_RE = /^\[Browser Tab #(\d+)(?: \(([^()\n]*)\))?: ([^\n]*) — (\S+)\]\n\n/;
const POINTED_AT = "Pointed at: ";
const VIEWING = "Viewing: ";

function urlHostSafe(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

export function parseTabContextPrefix(content: string): { part?: Extract<MessagePart, { kind: "context" }>; rest: string } {
  const match = TAB_CONTEXT_RE.exec(content);
  if (!match) return { rest: content };
  const [whole, id, appName, title, url] = match as unknown as [string, string, string | undefined, string, string];
  const label = appName || title || urlHostSafe(url);
  return {
    part: {
      kind: "context",
      source: "tab",
      label,
      url,
      detail: `${title || url} — ${url}`,
      tabId: Number(id),
      ...(appName && { appName }),
    },
    rest: content.slice(whole.length),
  };
}

export function parsePointContextBlock(inner: string): Extract<MessagePart, { kind: "context" }> | undefined {
  const lines = inner.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  if (!lines.length) return undefined;
  const head = lines.find((line) => line.startsWith(POINTED_AT) || line.startsWith(VIEWING));
  const viewing = Boolean(head?.startsWith(VIEWING));
  const label = (head ? head.slice((viewing ? VIEWING : POINTED_AT).length).trim() : "") || "your screen";
  const urlLine = lines.find((line) => line.startsWith("URL: "))?.slice(5).trim();
  const sourceUrl = !urlLine ? lines.find((line) => line.startsWith("Source: "))?.match(/https?:\/\/\S+/)?.[0] : undefined;
  const url = urlLine || sourceUrl;
  return {
    kind: "context",
    source: "point",
    label,
    ...(url && { url }),
    detail: lines.join("\n"),
    ...(viewing && { viewing: true }),
  };
}

export function parseViewContextBlock(inner: string): Extract<MessagePart, { kind: "context" }> | undefined {
  const lines = inner.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  if (!lines.length) return undefined;
  const head = lines[0] ?? "";
  const summary = head
    .replace(/^Viewing in Helm: /, "")
    .replace(/^Viewing outside Helm: /, "")
    .replace(/ \((?:tabId|taskId|threadId|agentId|appId|clipId|T-\d+)[^)]*\)/, "")
    .replace(/ · \S+$/, "")
    .trim();
  return {
    kind: "context",
    source: "view",
    label: summary || "your screen",
    detail: lines.join("\n"),
    viewing: true,
  };
}

export function parseAppContextBlock(inner: string): Extract<MessagePart, { kind: "context" }> | undefined {
  const trimmed = inner.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const label = typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : "App element";
        const detail = typeof parsed.detail === "string" && parsed.detail.trim() ? parsed.detail.trim() : trimmed;
        const url = typeof parsed.url === "string" && parsed.url.trim() ? parsed.url.trim() : undefined;
        const appId = typeof parsed.appId === "string" && parsed.appId.trim() ? parsed.appId.trim() : undefined;
        const pageId = typeof parsed.pageId === "string" && parsed.pageId.trim() ? parsed.pageId.trim() : undefined;
        const componentId = typeof parsed.componentId === "string" && parsed.componentId.trim() ? parsed.componentId.trim() : undefined;
        return {
          kind: "context",
          source: "app",
          label,
          ...(url && { url }),
          detail,
          ...(appId && { appId }),
          ...(pageId && { pageId }),
          ...(componentId && { componentId }),
        };
      }
    } catch {
      return undefined;
    }
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  if (!lines.length) return undefined;
  return { kind: "context", source: "app", label: lines[0]!.slice(0, 120), detail: lines.join("\n") };
}

function normalizeOptionalOffset(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

export function parseCitationsBlock(inner: string): Extract<MessagePart, { kind: "citation" }>[] | undefined {
  const jsonStart = inner.indexOf("[");
  if (jsonStart === -1) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(inner.slice(jsonStart));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const out: Extract<MessagePart, { kind: "citation" }>[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.text !== "string" || !rec.text.trim()) continue;
    const start = normalizeOptionalOffset(rec.start);
    const end = normalizeOptionalOffset(rec.end);
    const hasSpan = start !== undefined && end !== undefined && end > start;
    const prefix = typeof rec.prefix === "string" ? rec.prefix : undefined;
    const suffix = typeof rec.suffix === "string" ? rec.suffix : undefined;
    const anchor: CitationAnchor | undefined =
      hasSpan || prefix !== undefined || suffix !== undefined
        ? { ...(hasSpan && { start, end }), ...(prefix !== undefined && { prefix }), ...(suffix !== undefined && { suffix }) }
        : undefined;
    out.push({
      kind: "citation",
      ...(typeof rec.id === "string" && { id: rec.id }),
      ...(typeof rec.messageId === "string" && { messageId: rec.messageId }),
      ...(typeof rec.author === "string" && { author: rec.author }),
      quote: rec.text,
      ...(typeof rec.comment === "string" && rec.comment.trim() && { comment: rec.comment.trim() }),
      ...(anchor && { anchor }),
    });
  }
  return out.length ? out : undefined;
}

const HELM_TAG_RE = /<(\/?)(helm_[a-z][a-z0-9_]*)>/gi;

function isFenceCloser(text: string, start: number, end: number, ch: string, minCount: number): boolean {
  let l = start;
  let r = end;
  while (l < r && (text[l] === " " || text[l] === "\t" || text[l] === "\r")) l++;
  while (r > l && (text[r - 1] === " " || text[r - 1] === "\t" || text[r - 1] === "\r")) r--;
  if (r - l < minCount) return false;
  for (let k = l; k < r; k++) {
    if (text[k] !== ch) return false;
  }
  return true;
}

/**
 * Find ranges of fenced code blocks (``` / ~~~) and inline code spans (`…`) so we never parse
 * documentation/code mentioning `<helm_point_context>` as a live context block.
 * Strictly O(N) even on adversarial backtick / fence inputs.
 */
function findCodeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  let i = 0;
  const n = text.length;
  let noTicksAtOrAbove = Infinity;
  while (i < n) {
    // Fenced code block at start of line
    if ((i === 0 || text[i - 1] === "\n") && (text[i] === "`" || text[i] === "~")) {
      const ch = text[i]!;
      let count = 0;
      while (i + count < n && text[i + count] === ch) count++;
      if (count >= 3) {
        const start = i;
        const lineEnd = text.indexOf("\n", i + count);
        if (lineEnd === -1) {
          ranges.push([start, n]);
          break;
        }
        i = lineEnd + 1;
        let closed = false;
        while (i < n) {
          const nextNl = text.indexOf("\n", i);
          const end = nextNl === -1 ? n : nextNl;
          if (isFenceCloser(text, i, end, ch, count)) {
            ranges.push([start, end]);
            i = nextNl === -1 ? n : nextNl + 1;
            closed = true;
            break;
          }
          i = nextNl === -1 ? n : nextNl + 1;
        }
        if (!closed) ranges.push([start, n]);
        continue;
      }
    }
    // Inline code span
    if (text[i] === "`") {
      let ticks = 0;
      while (i + ticks < n && text[i + ticks] === "`") ticks++;
      const start = i;
      if (ticks < noTicksAtOrAbove) {
        const delim = "`".repeat(ticks);
        const close = text.indexOf(delim, i + ticks);
        if (close !== -1) {
          ranges.push([start, close + ticks]);
          i = close + ticks;
          continue;
        }
        noTicksAtOrAbove = ticks;
      }
      i += ticks;
      continue;
    }
    i++;
  }
  return ranges;
}

function pushTextPart(out: MessagePart[], raw: string): void {
  const markdown = raw.trim();
  if (!markdown) return;
  const prev = out.at(-1);
  if (prev?.kind === "text") prev.markdown = `${prev.markdown}\n\n${markdown}`;
  else out.push({ kind: "text", markdown });
}

/**
 * Parse a slice of `content` into `text`, `context`, and `citation` parts.
 * - `[Browser Tab #…]` at the start becomes `context { source: "tab" }`.
 * - Well-formed `<helm_point_context>`, `<helm_view_context>`, `<helm_app_context>`, and `<helm_citations>`
 *   become typed `context` / `citation` parts.
 * - Broken, unclosed, empty, or unknown `<helm_…>` blocks never throw and never leave raw XML on screen:
 *   their XML tags are stripped and any readable inner content becomes plain text.
 * - `<helm_…>` inside Markdown code spans or fenced code blocks is left untouched.
 */
function parseContentSlice(slice: string, allowTabPrefix: boolean, out: MessagePart[]): void {
  let text = slice;
  if (allowTabPrefix) {
    const tab = parseTabContextPrefix(text);
    if (tab.part) out.push(tab.part);
    text = tab.rest;
  }
  if (!text) return;
  // Fast path: no `<helm_` marker anywhere (true for >99% of messages)
  if (!text.includes("<helm_") && !text.includes("</helm_") && !text.includes("<HELM_") && !text.includes("</HELM_")) {
    pushTextPart(out, text);
    return;
  }

  const codeRanges = findCodeRanges(text);
  const tags: { index: number; end: number; closing: boolean; name: string }[] = [];
  const closingByName = new Map<string, { list: number[]; ptr: number }>();
  HELM_TAG_RE.lastIndex = 0;
  let rangeIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = HELM_TAG_RE.exec(text)) !== null) {
    while (rangeIdx < codeRanges.length && codeRanges[rangeIdx]![1] <= m.index) rangeIdx++;
    if (rangeIdx < codeRanges.length && m.index >= codeRanges[rangeIdx]![0] && m.index < codeRanges[rangeIdx]![1]) {
      continue;
    }
    const closing = m[1] === "/";
    const name = m[2]!.toLowerCase();
    const tagIdx = tags.length;
    tags.push({ index: m.index, end: m.index + m[0].length, closing, name });
    if (closing) {
      let bucket = closingByName.get(name);
      if (!bucket) closingByName.set(name, bucket = { list: [], ptr: 0 });
      bucket.list.push(tagIdx);
    }
  }
  if (!tags.length) {
    pushTextPart(out, text);
    return;
  }

  let cursor = 0;
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i]!;
    if (tag.index < cursor) continue;
    if (tag.index > cursor) pushTextPart(out, text.slice(cursor, tag.index));

    if (tag.closing) {
      // Stray closing tag `</helm_…>`: drop the raw XML tag so it never renders.
      cursor = tag.end;
      continue;
    }

    // Amortized O(1) lookup for the next closing tag `</name>` after `i`.
    let closeIdx = -1;
    const bucket = closingByName.get(tag.name);
    if (bucket) {
      while (bucket.ptr < bucket.list.length && bucket.list[bucket.ptr]! <= i) bucket.ptr++;
      if (bucket.ptr < bucket.list.length) closeIdx = bucket.list[bucket.ptr]!;
    }

    if (closeIdx === -1) {
      // Unclosed `<helm_…>` block: drop the raw XML tag; remaining text continues cleanly as text.
      cursor = tag.end;
      continue;
    }

    const closeTag = tags[closeIdx]!;
    const inner = text.slice(tag.end, closeTag.index);
    cursor = closeTag.end;
    i = closeIdx;

    if (tag.name === "helm_point_context") {
      const part = parsePointContextBlock(inner);
      if (part) out.push(part);
      else pushTextPart(out, stripRawHelmTags(inner));
    } else if (tag.name === "helm_view_context") {
      const part = parseViewContextBlock(inner);
      if (part) out.push(part);
      else pushTextPart(out, stripRawHelmTags(inner));
    } else if (tag.name === "helm_app_context") {
      const part = parseAppContextBlock(inner);
      if (part) out.push(part);
      else pushTextPart(out, stripRawHelmTags(inner));
    } else if (tag.name === "helm_citations") {
      const citations = parseCitationsBlock(inner);
      if (citations?.length) out.push(...citations);
      else pushTextPart(out, stripRawHelmTags(inner));
    } else {
      // Unknown `<helm_…>` block: never show raw XML tags; keep inner content as plain text.
      pushTextPart(out, stripRawHelmTags(inner));
    }
  }

  if (cursor < text.length) pushTextPart(out, text.slice(cursor));
}

function stripRawHelmTags(text: string): string {
  return text.replace(/<\/?helm_[a-z][a-z0-9_]*>/gi, "");
}

/* ========================================================================== */
/* messageParts & liveParts                                                   */
/* ========================================================================== */

function toolOrUiPart(call: ToolCall, uiIdx: UiIndex | undefined): MessagePart {
  const ui = findUiForCall(call, uiIdx);
  return ui ? { kind: "ui", ui, call } : { kind: "tool", call };
}

function assembleOrderedParts(
  content: string,
  toolCalls: readonly ToolCall[],
  order: readonly MessageOrderEntry[] | undefined,
  uiIdx: UiIndex | undefined,
): MessagePart[] {
  const out: MessagePart[] = [];
  const callsById = new Map<string, ToolCall>();
  for (const call of toolCalls) callsById.set(call.id, call);

  const namedIds = new Set<string>();
  if (order?.length) {
    for (const entry of order) {
      if ("tool" in entry && callsById.has(entry.tool)) namedIds.add(entry.tool);
    }
  }

  // Calls not named in `order` come first (as before schema v22).
  const emittedTools = new Set<string>();
  for (const call of toolCalls) {
    if (!namedIds.has(call.id) && !emittedTools.has(call.id)) {
      emittedTools.add(call.id);
      out.push(toolOrUiPart(call, uiIdx));
    }
  }

  let pos = 0;
  let firstText = true;
  if (order?.length) {
    for (const entry of order) {
      if ("text" in entry) {
        const len = Math.max(0, Math.min(entry.text, content.length - pos));
        if (len > 0) {
          parseContentSlice(content.slice(pos, pos + len), firstText, out);
          pos += len;
          firstText = false;
        }
      } else {
        const call = callsById.get(entry.tool);
        if (call && !emittedTools.has(call.id)) {
          emittedTools.add(call.id);
          out.push(toolOrUiPart(call, uiIdx));
        }
      }
    }
  }

  // Leftover characters become text at the end.
  if (pos < content.length) {
    parseContentSlice(content.slice(pos), firstText, out);
  }

  return out;
}

export type MessagePartsInput = Pick<
  ThreadMessage,
  "id" | "authorType" | "authorId" | "authorName" | "content" | "attachments" | "toolCalls" | "order"
>;

/**
 * Canonical ordered parts of any stored `ThreadMessage`:
 * `text`, `tool`, `ui`, `attachment`, `context`, `citation`, `event`.
 */
export function messageParts(message: MessagePartsInput, opts: MessagePartsOptions = {}): MessagePart[] {
  const uiIdx = indexUis(opts.uis);

  if (isHandoffEventMessage(message)) {
    const parts: MessagePart[] = [parseHandoffEvent(message.content)];
    for (const attachment of message.attachments ?? []) parts.push({ kind: "attachment", attachment });
    return parts;
  }
  if (isT3EventMessage(message)) {
    const parts: MessagePart[] = [parseT3Event(message.content)];
    for (const attachment of message.attachments ?? []) parts.push({ kind: "attachment", attachment });
    return parts;
  }
  if (isContinuityEventMessage(message)) {
    const trimmed = message.content.trim();
    const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? trimmed;
    const parts: MessagePart[] = [{
      kind: "event",
      source: "continuity",
      tone: "quiet",
      summary: firstLine,
      ...(trimmed !== firstLine && { detail: trimmed }),
    }];
    for (const attachment of message.attachments ?? []) parts.push({ kind: "attachment", attachment });
    return parts;
  }

  const parts = assembleOrderedParts(message.content, message.toolCalls ?? [], message.order, uiIdx);
  for (const attachment of message.attachments ?? []) {
    parts.push({ kind: "attachment", attachment });
  }
  return parts;
}

/** Input accepted by `liveParts`: a protocol `LiveMessage` (with optional `order` and `uis`). */
export type LivePartsInput = Pick<LiveMessage, "text" | "tools" | "order" | "uis">;

/**
 * Canonical ordered parts of a streaming reply (`LiveMessage`).
 * Uses the exact same assembly algorithm as `messageParts`, so live and stored agree by construction.
 */
export function liveParts(stream: LivePartsInput, opts: MessagePartsOptions = {}): MessagePart[] {
  const uiIdx = opts.uis
    ? indexUis(opts.uis)
    : stream.uis?.length
      ? indexUis(stream.uis)
      : undefined;
  const calls = stream.tools.map((t) => t.call);
  const order = stream.order?.length ? stream.order : orderFromLive(stream.text.length, stream.tools);
  return assembleOrderedParts(stream.text, calls, order, uiIdx);
}

/* ========================================================================== */
/* Tool grouping & repeat folding (`×N`, identical live and stored)           */
/* ========================================================================== */

export interface ToolStep {
  /** Latest call in the collapsed run (for header display). */
  call: ToolCall;
  /** Every call in the run, oldest first (`calls.length === count`). */
  calls: ToolCall[];
  /** Parallel message id for each call in `calls` (`undefined` for live calls). */
  messageIds: (MessageId | undefined)[];
  count: number;
}

export interface ToolGroupData {
  key: string;
  calls: ToolCall[];
  steps: ToolStep[];
  messageIds: (MessageId | undefined)[];
  anchorIds: MessageId[];
  summary: string;
  /** Short verb hint (e.g. `Read, Ran`), or the single call's agent label. */
  verbSummary: string;
  routine: boolean;
  live: boolean;
}

const signatureCache = new WeakMap<ToolCall, string | null>();
const formatCache = new WeakMap<ToolCall, FormattedToolCall>();

function cachedFormatToolCall(call: ToolCall): FormattedToolCall {
  let formatted = formatCache.get(call);
  if (!formatted) {
    formatted = formatToolCall(call);
    formatCache.set(call, formatted);
  }
  return formatted;
}

function canonicalInputKey(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalInputKey).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalInputKey(v)}`).join(",")}}`;
}

function toolStepSignature(call: ToolCall): string | undefined {
  if (call.status !== "succeeded") return undefined;
  const cached = signatureCache.get(call);
  if (cached !== undefined) return cached ?? undefined;
  let sig: string | null;
  if (call.omitted?.includes("input")) {
    sig = !call.inputLine || call.inputLine.endsWith("…") ? null : `${call.tool}\0line:${call.inputLine}`;
  } else if (call.input !== undefined && call.input !== null) {
    sig = `${call.tool}\0json:${canonicalInputKey(call.input)}`;
  } else if (call.inputLine !== undefined) {
    sig = call.inputLine.endsWith("…") ? null : `${call.tool}\0line:${call.inputLine}`;
  } else {
    sig = `${call.tool}\0empty`;
  }
  signatureCache.set(call, sig);
  return sig ?? undefined;
}

/**
 * Collapse consecutive identical settled (`succeeded`) calls into `{ call, calls, messageIds, count }`.
 * Running, pending, blocked, failed, stopped, and truncated-input calls are never collapsed.
 */
export function collapseToolSteps(
  calls: readonly ToolCall[],
  messageIds?: readonly (MessageId | undefined)[],
): ToolStep[] {
  const out: ToolStep[] = [];
  let prevSig: string | undefined;
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    const msgId = messageIds?.[i];
    const sig = toolStepSignature(call);
    const prev = out.at(-1);
    if (sig !== undefined && prev && prev.call.status === "succeeded" && prevSig === sig) {
      prev.call = call;
      prev.calls.push(call);
      prev.messageIds.push(msgId);
      prev.count += 1;
    } else {
      out.push({ call, calls: [call], messageIds: [msgId], count: 1 });
      prevSig = sig;
    }
  }
  return out;
}

const isCallFailure = (call: ToolCall): boolean => call.status === "failed" && !nonZeroExit(call);

/** True when every call in the group succeeded with no error exit code. */
export function isRoutineToolGroup(calls: readonly ToolCall[]): boolean {
  return calls.length > 0 && calls.every((call) => call.status === "succeeded" && nonZeroExit(call)?.harmless !== false);
}

/** Plain-English summary for a collapsed group of steps (no "tool call", "run", or "thread"). */
export function toolGroupSummary(calls: readonly ToolCall[]): string {
  const count = calls.length;
  const base = count === 1 ? "1 step" : `${count} steps`;
  let running = 0;
  let blocked = 0;
  let failed = 0;
  let errors = 0;
  let stopped = 0;
  for (const call of calls) {
    if (call.status === "running") running++;
    else if (call.status === "blocked") blocked++;
    else if (call.status === "stopped") stopped++;
    if (isCallFailure(call)) failed++;
    else if (nonZeroExit(call)?.harmless === false) errors++;
  }
  const notes: string[] = [];
  if (running) notes.push(count === 1 ? "working" : `${running} working`);
  if (blocked) notes.push(count === 1 ? "not allowed" : `${blocked} not allowed`);
  if (failed) notes.push(count === 1 ? "failed" : `${failed} failed`);
  if (errors) notes.push(count === 1 ? `exit ${nonZeroExit(calls[0]!)!.code}` : `${errors} exited with an error`);
  if (stopped) notes.push(count === 1 ? "stopped" : `${stopped} stopped`);
  return notes.length ? `${base} · ${notes.join(" · ")}` : base;
}

function buildVerbSummary(calls: readonly ToolCall[]): string {
  if (!calls.length) return "";
  if (calls.length === 1) {
    const f = cachedFormatToolCall(calls[0]!);
    return f.label ?? f.verb;
  }
  const seen: string[] = [];
  for (const call of calls) {
    const verb = cachedFormatToolCall(call).verb;
    if (verb && !seen.includes(verb)) {
      seen.push(verb);
      if (seen.length === 2) break;
    }
  }
  return seen.join(", ");
}

function buildToolGroup(
  key: string,
  calls: ToolCall[],
  messageIds: (MessageId | undefined)[],
  anchorIds: MessageId[],
  live: boolean,
): ToolGroupData {
  return {
    key,
    calls,
    steps: collapseToolSteps(calls, messageIds),
    messageIds,
    anchorIds,
    summary: toolGroupSummary(calls),
    verbSummary: buildVerbSummary(calls),
    routine: isRoutineToolGroup(calls),
    live,
  };
}

/* ========================================================================== */
/* Message blocks & Timeline                                                  */
/* ========================================================================== */

export type MessageBlock =
  | { kind: "part"; part: Exclude<MessagePart, { kind: "tool" }> }
  | { kind: "tools"; group: ToolGroupData };

/** Group neighbouring `tool` parts inside a message/live stream into `ToolGroupData` blocks. */
export function groupMessageParts(
  keyPrefix: string,
  parts: readonly MessagePart[],
  opts: { messageId?: MessageId; live?: boolean } = {},
): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  let pendingTools: ToolCall[] = [];
  let groupIdx = 0;

  const flushTools = () => {
    if (!pendingTools.length) return;
    const calls = pendingTools;
    pendingTools = [];
    const messageIds = calls.map(() => opts.messageId);
    blocks.push({
      kind: "tools",
      group: buildToolGroup(`${keyPrefix}:tools:${groupIdx++}`, calls, messageIds, [], Boolean(opts.live)),
    });
  };

  for (const part of parts) {
    if (part.kind === "tool") {
      pendingTools.push(part.call);
    } else {
      flushTools();
      blocks.push({ kind: "part", part });
    }
  }
  flushTools();
  return blocks;
}

export type TimelineRow =
  | {
      kind: "message";
      key: string;
      message: ThreadMessage;
      parts: MessagePart[];
      blocks: MessageBlock[];
      continued: boolean;
      waiting?: boolean;
      usage?: { run: AgentRun; toolCount: number };
      cutShort?: string;
    }
  | {
      kind: "tools";
      key: string;
      group: ToolGroupData;
      opensTurn: boolean;
      between: boolean;
      cutShort?: string;
    }
  | {
      kind: "ui";
      key: string;
      ui: ChatUi;
      continued: boolean;
      createdAt: string;
      cutShort?: string;
    }
  | {
      kind: "live";
      key: string;
      stream: LiveMessage;
      parts: MessagePart[];
      blocks: MessageBlock[];
      continued: boolean;
    }
  | {
      kind: "event";
      key: string;
      messageId?: MessageId;
      event: Extract<MessagePart, { kind: "event" }>;
      createdAt: string;
    }
  | {
      kind: "moved";
      key: string;
      from: PodId;
      to: PodId;
      back: boolean;
      createdAt?: string;
    }
  | {
      kind: "settled_handoff";
      key: string;
      thread: Thread;
      projectName?: string;
      failed: boolean;
      createdAt: string;
    }
  | {
      kind: "settled_t3";
      key: string;
      watch: T3CodeWatch;
      createdAt: string;
    }
  | {
      kind: "waiting_note";
      key: string;
      run: AgentRun;
      who: "owner" | "report";
    }
  | {
      kind: "failed_run";
      key: string;
      run: AgentRun;
    }
  | {
      kind: "missed_run";
      key: string;
      run: AgentRun;
    };

export interface TimelineInput {
  threadId?: ThreadId;
  messages: readonly ThreadMessage[];
  runs?: readonly AgentRun[];
  live?: readonly LiveMessage[];
  uis?: ChatUiLookup;
  /** Settled child handoff threads (optional, for chronological handoff rows when no report message exists). */
  handoffs?: readonly Thread[];
  /** Pending secret requests (to tell active vs settled handoffs). */
  secretRequests?: readonly Pick<SecretRequest, "threadId" | "status">[];
  /** Project names by id (for settled handoff labels). */
  projectNames?: ReadonlyMap<ProjectId, string> | Readonly<Record<string, string>>;
  /** T3 Code watches for this thread (shown only when `developerMode` is true). */
  t3Watches?: readonly T3CodeWatch[];
  /** Freshly moved run info (from live stream) before the moved run posts its first message. */
  moved?: { from: PodId; to: PodId; back: boolean };
  /** Hide routine succeeded tool groups and routine settled handoff/T3 rows. */
  hideRoutineTools?: boolean;
  /** Show T3 Code developer events and settled T3 watches. */
  developerMode?: boolean;
  /** True when older messages exist before `messages[0]` (caps settled handoff/T3 insertion to the loaded window). */
  hasOlder?: boolean;
}

export interface TimelineHistoryCacheEntry {
  runs: readonly AgentRun[] | undefined;
  uis: ChatUiLookup | undefined;
  handoffs: readonly Thread[] | undefined;
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[] | undefined;
  projectNames: TimelineInput["projectNames"];
  t3Watches: readonly T3CodeWatch[] | undefined;
  moved: TimelineInput["moved"];
  hideRoutineTools: boolean;
  developerMode: boolean;
  hasOlder: boolean;
  threadId: ThreadId | undefined;
  settledRows: TimelineRow[];
  waitingRows: TimelineRow[];
  tailRows: TimelineRow[];
  movedRow: TimelineRow | undefined;
  lastAuthorBeforeLive: string | undefined;
}

const historyCache = new WeakMap<readonly ThreadMessage[], TimelineHistoryCacheEntry>();
const partsCache = new WeakMap<ThreadMessage, { uis: ChatUiLookup | undefined; parts: MessagePart[] }>();

function cachedMessageParts(message: ThreadMessage, uis: ChatUiLookup | undefined): MessagePart[] {
  const hit = partsCache.get(message);
  if (hit && hit.uis === uis) return hit.parts;
  const parts = messageParts(message, { uis });
  partsCache.set(message, { uis, parts });
  return parts;
}

function isSortedAsc(messages: readonly ThreadMessage[]): boolean {
  for (let i = 1; i < messages.length; i++) {
    const prev = messages[i - 1]!;
    const cur = messages[i]!;
    const cmp = prev.createdAt.localeCompare(cur.createdAt);
    if (cmp > 0 || (cmp === 0 && prev.id.localeCompare(cur.id) > 0)) return false;
  }
  return true;
}

function getProjectName(
  projectNames: TimelineInput["projectNames"],
  projectId: ProjectId | undefined,
): string | undefined {
  if (!projectNames || !projectId) return undefined;
  if (projectNames instanceof Map) return projectNames.get(projectId);
  return (projectNames as Record<string, string>)[projectId];
}

function isWatchActive(watch: T3CodeWatch): boolean {
  if (watch.status === "watching") return true;
  const s = (watch.t3Status ?? "").toLowerCase();
  return s === "running" || s === "working" || s === "waiting_input";
}

function latestRunForThread(runs: readonly AgentRun[], threadId: string): AgentRun | undefined {
  let latest: AgentRun | undefined;
  for (const run of runs) {
    if (run.threadId !== threadId) continue;
    const a = run.finishedAt ?? run.startedAt ?? "";
    const b = latest ? (latest.finishedAt ?? latest.startedAt ?? "") : "";
    if (!latest || a > b || (a === b && run.id > latest.id)) latest = run;
  }
  return latest;
}

function buildHistoryTimeline(input: TimelineInput): TimelineHistoryCacheEntry {
  const {
    threadId,
    messages,
    runs = [],
    uis,
    handoffs,
    secretRequests = [],
    projectNames,
    t3Watches,
    moved,
    hideRoutineTools = false,
    developerMode = false,
    hasOlder = false,
  } = input;

  const sorted = isSortedAsc(messages)
    ? messages
    : [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  const effectiveThreadId = threadId ?? sorted[0]?.threadId;
  const runsById = new Map<string, AgentRun>();
  let goingRun: AgentRun | undefined;
  let latestFailed: AgentRun | undefined;
  let latestMissed: AgentRun | undefined;

  for (const run of runs) {
    runsById.set(run.id, run);
    if (effectiveThreadId && run.threadId === effectiveThreadId) {
      if (run.status !== "queued" && !isTerminalRunStatus(run.status) && !goingRun) goingRun = run;
      if (run.status === "failed") {
        const at = run.finishedAt ?? run.startedAt ?? "";
        const prevAt = latestFailed ? (latestFailed.finishedAt ?? latestFailed.startedAt ?? "") : "";
        if (!latestFailed || at > prevAt || (at === prevAt && run.id > latestFailed.id)) latestFailed = run;
      } else if (run.status === "skipped" && run.error) {
        const at = run.finishedAt ?? run.dueAt ?? run.startedAt ?? "";
        const prevAt = latestMissed ? (latestMissed.finishedAt ?? latestMissed.dueAt ?? latestMissed.startedAt ?? "") : "";
        if (!latestMissed || at > prevAt || (at === prevAt && run.id > latestMissed.id)) latestMissed = run;
      }
    }
  }

  const settledMessages = sorted.map((msg) => {
    if (!msg.runId || !msg.toolCalls.length) return msg;
    const run = runsById.get(msg.runId);
    if (!run || !isTerminalRunStatus(run.status)) return msg;
    if (!msg.toolCalls.some((c) => c.status === "running" || c.status === "pending")) return msg;
    return {
      ...msg,
      toolCalls: msg.toolCalls.map((c) =>
        c.status === "running" || c.status === "pending" ? { ...c, status: "stopped" as const } : c,
      ),
    };
  });

  const cutShort = cutShortNotes(settledMessages, runs);
  const waitingIds = effectiveThreadId && goingRun ? waitingMessages(runs, effectiveThreadId) : undefined;

  // Compute run usage (attached to each run's last rendered agent message).
  const usageByMsgId = new Map<string, { run: AgentRun; toolCount: number }>();
  {
    const byRun = new Map<string, { last?: string; tools: number }>();
    for (const msg of settledMessages) {
      if (!msg.runId) continue;
      const entry = byRun.get(msg.runId) ?? { tools: 0 };
      entry.tools += msg.toolCalls.length;
      if (msg.authorType === "agent" && (msg.content.trim() || msg.attachments.length > 0)) entry.last = msg.id;
      byRun.set(msg.runId, entry);
    }
    for (const [runId, entry] of byRun) {
      if (!entry.last) continue;
      const run = runsById.get(runId);
      if (run && isTerminalRunStatus(run.status) && (run.inputTokens + run.outputTokens + run.cachedTokens > 0)) {
        usageByMsgId.set(entry.last, { run, toolCount: entry.tools });
      }
    }
  }

  // Raw entries before chronological merge with settled handoffs/T3 watches and standalone shown UIs.
  type RawItem =
    | { kind: "tools"; key: string; calls: ToolCall[]; messageIds: (MessageId | undefined)[]; anchorIds: MessageId[]; createdAt: string; order: number }
    | { kind: "message"; message: ThreadMessage; parts: MessagePart[]; blocks: MessageBlock[]; createdAt: string; order: number }
    | { kind: "ui"; ui: ChatUi; createdAt: string; order: number; cutShort?: string }
    | { kind: "event"; messageId: MessageId; event: Extract<MessagePart, { kind: "event" }>; createdAt: string; order: number }
    | { kind: "moved"; key: string; from: PodId; to: PodId; back: boolean; createdAt: string; order: number }
    | { kind: "settled_handoff"; thread: Thread; projectName?: string; failed: boolean; createdAt: string; order: number }
    | { kind: "settled_t3"; watch: T3CodeWatch; createdAt: string; order: number };

  const raw: RawItem[] = [];
  let toolGroupBroken = false;
  const podsOfRun = new Map<string, PodId[]>();
  const mentionedHandoffs = new Set<string>();
  const t3EventContents: string[] = [];
  const referencedUiIds = new Set<string>();
  const agentMessageRunIds = new Set<string>();

  const pushLeadingTools = (key: string, calls: ToolCall[], msg: ThreadMessage, anchorId?: MessageId) => {
    if (!calls.length) return;
    const msgIds = calls.map(() => msg.id);
    const prev = toolGroupBroken ? undefined : raw.at(-1);
    toolGroupBroken = false;
    if (prev?.kind === "tools") {
      prev.calls.push(...calls);
      prev.messageIds.push(...msgIds);
      if (anchorId) prev.anchorIds.push(anchorId);
      return;
    }
    raw.push({
      kind: "tools",
      key,
      calls: [...calls],
      messageIds: msgIds,
      anchorIds: anchorId ? [anchorId] : [],
      createdAt: msg.createdAt,
      order: raw.length,
    });
  };

  for (const msg of settledMessages) {
    if (msg.authorType === "agent" && msg.runId) agentMessageRunIds.add(msg.runId);
    if (msg.authorType === "agent" && msg.runId && msg.podId) {
      const pods = podsOfRun.get(msg.runId) ?? [];
      const from = pods.at(-1);
      const to = msg.podId;
      if (from && from !== to) {
        raw.push({ kind: "moved", key: `moved:${msg.id}`, from, to, back: pods.includes(to), createdAt: msg.createdAt, order: raw.length });
        toolGroupBroken = false;
      }
      if (from !== to) podsOfRun.set(msg.runId, [...pods, to]);
    }

    const parts = cachedMessageParts(msg, uis);
    for (const part of parts) {
      if (part.kind === "ui") referencedUiIds.add(part.ui.id);
    }

    // System event messages (handoff, T3, continuity)
    if (parts.length === 1 && parts[0]!.kind === "event") {
      const ev = parts[0]!;
      if (ev.source === "handoff" && ev.threadId) mentionedHandoffs.add(ev.threadId);
      if (ev.source === "t3") {
        t3EventContents.push(msg.content);
        if (!developerMode) {
          toolGroupBroken = true;
          continue;
        }
      }
      if (hideRoutineTools && (ev.source === "t3" || ev.source === "handoff") && (ev.tone === "ok" || ev.tone === "quiet")) {
        toolGroupBroken = true;
        continue;
      }
      raw.push({ kind: "event", messageId: msg.id, event: ev, createdAt: msg.createdAt, order: raw.length });
      toolGroupBroken = false;
      continue;
    }

    // Count leading `tool` parts (before first non-tool part).
    let leadingCount = 0;
    while (leadingCount < parts.length && parts[leadingCount]!.kind === "tool") leadingCount++;

    if (leadingCount === parts.length && leadingCount > 0) {
      // Tool-only message: merges with neighbouring tool groups.
      const calls = parts.map((p) => (p as Extract<MessagePart, { kind: "tool" }>).call);
      pushLeadingTools(msg.id, calls, msg, msg.id);
      continue;
    }

    if (leadingCount > 0) {
      const leadingCalls = parts.slice(0, leadingCount).map((p) => (p as Extract<MessagePart, { kind: "tool" }>).call);
      pushLeadingTools(`${msg.id}:tools`, leadingCalls, msg);
    }

    const restParts = leadingCount > 0 ? parts.slice(leadingCount) : parts;
    const blocks = groupMessageParts(msg.id, restParts, { messageId: msg.id, live: false });
    raw.push({ kind: "message", message: msg, parts, blocks, createdAt: msg.createdAt, order: raw.length });
  }

  // Chronological standalone shown views (e.g. a turn showed a view via `helm_show` and then failed or stopped
  // before saving a message that referenced it: what was shown stays shown, whatever happens to the turn).
  const oldestLoaded = hasOlder && sorted.length > 0 ? sorted[0]!.createdAt : undefined;
  let addedChrono = false;

  if (uis) {
    const uiIter = Array.isArray(uis) ? uis : (uis as ReadonlyMap<string, ChatUi>).values();
    const orphanUis: ChatUi[] = [];
    for (const ui of uiIter) {
      if (referencedUiIds.has(ui.id)) continue;
      if (effectiveThreadId && ui.threadId !== effectiveThreadId) continue;
      if (oldestLoaded && ui.createdAt < oldestLoaded) continue;
      orphanUis.push(ui);
    }
    if (orphanUis.length > 0) {
      orphanUis.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const lastCancelledUiByRun = new Map<string, string>();
      for (const ui of orphanUis) {
        if (!ui.runId || agentMessageRunIds.has(ui.runId)) continue;
        const run = runsById.get(ui.runId);
        if (run?.status === "cancelled") lastCancelledUiByRun.set(ui.runId, ui.id);
      }
      orphanUis.forEach((ui, idx) => {
        const isLastCancelled = ui.runId ? lastCancelledUiByRun.get(ui.runId) === ui.id : false;
        raw.push({
          kind: "ui",
          ui,
          createdAt: ui.createdAt,
          order: 500_000 + idx,
          ...(isLastCancelled ? { cutShort: "Stopped before it was finished." } : {}),
        });
      });
      addedChrono = true;
    }
  }

  if (effectiveThreadId && handoffs?.length) {
    for (const child of handoffs) {
      if (child.parentThreadId !== effectiveThreadId || !child.handoff || mentionedHandoffs.has(child.id)) continue;
      if (isHandoffActive(child, runs, secretRequests)) continue;
      const last = latestRunForThread(runs, child.id);
      const failed = last?.status === "failed";
      if (hideRoutineTools && !failed) continue;
      const ts = last?.finishedAt ?? child.updatedAt;
      if (oldestLoaded && ts < oldestLoaded) continue;
      const projectName = getProjectName(projectNames, child.handoff.projectId);
      raw.push({ kind: "settled_handoff", thread: child, ...(projectName && { projectName }), failed, createdAt: ts, order: 1_000_000 });
      addedChrono = true;
    }
  }

  if (developerMode && effectiveThreadId && t3Watches?.length) {
    for (const watch of t3Watches) {
      if (watch.helmThreadId !== effectiveThreadId || isWatchActive(watch)) continue;
      const alreadyReported = t3EventContents.some(
        (c) => c.includes(watch.t3ThreadId) || Boolean(watch.link && c.includes(watch.link)),
      );
      if (alreadyReported) continue;
      if (hideRoutineTools && (watch.status === "completed" || watch.status === "cancelled")) continue;
      const ts = watch.updatedAt || watch.createdAt;
      if (oldestLoaded && ts < oldestLoaded) continue;
      raw.push({ kind: "settled_t3", watch, createdAt: ts, order: 1_000_001 });
      addedChrono = true;
    }
  }

  if (addedChrono) {
    raw.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.order - b.order);
  }

  // Convert raw items into TimelineRows, splitting out waiting messages (shown below live replies).
  const AGENT_TURN = "agent:*";
  const convert = (items: readonly RawItem[], startAuthor?: string): { rows: TimelineRow[]; lastAuthor: string | undefined } => {
    let lastAuthor = startAuthor;
    const rows: TimelineRow[] = [];
    for (const item of items) {
      if (item.kind === "moved") {
        rows.push({ kind: "moved", key: item.key, from: item.from, to: item.to, back: item.back, createdAt: item.createdAt });
        continue;
      }
      if (item.kind === "event") {
        lastAuthor = `system:${item.event.source}`;
        rows.push({ kind: "event", key: item.messageId, messageId: item.messageId, event: item.event, createdAt: item.createdAt });
        continue;
      }
      if (item.kind === "settled_handoff") {
        lastAuthor = "system:handoff";
        rows.push({
          kind: "settled_handoff",
          key: `handoff:${item.thread.id}`,
          thread: item.thread,
          ...(item.projectName && { projectName: item.projectName }),
          failed: item.failed,
          createdAt: item.createdAt,
        });
        continue;
      }
      if (item.kind === "settled_t3") {
        lastAuthor = "system:t3";
        rows.push({ kind: "settled_t3", key: `t3:${item.watch.id}`, watch: item.watch, createdAt: item.createdAt });
        continue;
      }
      if (item.kind === "ui") {
        const continued = Boolean(lastAuthor?.startsWith("agent:"));
        lastAuthor = AGENT_TURN;
        rows.push({
          kind: "ui",
          key: `ui:${item.ui.id}`,
          ui: item.ui,
          continued,
          createdAt: item.createdAt,
          ...(item.cutShort && { cutShort: item.cutShort }),
        });
        continue;
      }
      if (item.kind === "tools") {
        const group = buildToolGroup(item.key, item.calls, item.messageIds, item.anchorIds, false);
        if (hideRoutineTools && group.routine) continue;
        const opensTurn = !lastAuthor?.startsWith("agent:");
        if (opensTurn) lastAuthor = AGENT_TURN;
        const lastAnchor = item.anchorIds.at(-1);
        const cut = lastAnchor ? cutShort.get(lastAnchor) : undefined;
        rows.push({ kind: "tools", key: item.key, group, opensTurn, between: !opensTurn, ...(cut && { cutShort: cut }) });
        continue;
      }
      const { message, parts, blocks } = item;
      const authorKey = `${message.authorType}:${message.authorId}`;
      const continued = message.authorType !== "owner" && (lastAuthor === authorKey || (lastAuthor === AGENT_TURN && message.authorType === "agent"));
      lastAuthor = authorKey;
      const usage = usageByMsgId.get(message.id);
      const cut = cutShort.get(message.id);
      rows.push({
        kind: "message",
        key: message.id,
        message,
        parts,
        blocks,
        continued,
        ...(waitingIds?.has(message.id) && { waiting: true }),
        ...(usage && { usage }),
        ...(cut && { cutShort: cut }),
      });
    }
    return { rows, lastAuthor };
  };

  const isWaitingItem = (item: RawItem) => !!waitingIds && item.kind === "message" && waitingIds.has(item.message.id);
  const settledItems = waitingIds ? raw.filter((item) => !isWaitingItem(item)) : raw;
  const waitingItems = waitingIds ? raw.filter(isWaitingItem) : [];

  const { rows: settledRows, lastAuthor: lastAuthorBeforeLive } = convert(settledItems);
  const { rows: waitingRows } = convert(waitingItems);

  const movedRow: TimelineRow | undefined = moved
    ? { kind: "moved", key: `moved:live:${moved.from}:${moved.to}`, from: moved.from, to: moved.to, back: moved.back }
    : undefined;

  const tailRows: TimelineRow[] = [];
  if (waitingRows.length > 0 && goingRun && effectiveThreadId) {
    const who = whoWaits(runs, effectiveThreadId, sorted) ?? "owner";
    tailRows.push({ kind: "waiting_note", key: `waiting:${goingRun.id}`, run: goingRun, who });
  }
  if (latestFailed) {
    const cutoff = latestFailed.finishedAt ?? latestFailed.startedAt ?? "";
    if (!sorted.some((m) => m.createdAt > cutoff)) {
      tailRows.push({ kind: "failed_run", key: `failed:${latestFailed.id}`, run: latestFailed });
    }
  }
  if (latestMissed) {
    const cutoff = latestMissed.finishedAt ?? latestMissed.dueAt ?? latestMissed.startedAt ?? "";
    if (!sorted.some((m) => m.createdAt > cutoff)) {
      tailRows.push({ kind: "missed_run", key: `missed:${latestMissed.id}`, run: latestMissed });
    }
  }

  return {
    runs: input.runs,
    uis: input.uis,
    handoffs: input.handoffs,
    secretRequests: input.secretRequests,
    projectNames: input.projectNames,
    t3Watches: input.t3Watches,
    moved: input.moved,
    hideRoutineTools,
    developerMode,
    hasOlder,
    threadId: input.threadId,
    settledRows,
    waitingRows,
    tailRows,
    movedRow,
    lastAuthorBeforeLive,
  };
}

function getCachedHistory(input: TimelineInput): TimelineHistoryCacheEntry {
  const cached = historyCache.get(input.messages);
  if (
    cached &&
    cached.runs === input.runs &&
    cached.uis === input.uis &&
    cached.handoffs === input.handoffs &&
    cached.secretRequests === input.secretRequests &&
    cached.projectNames === input.projectNames &&
    cached.t3Watches === input.t3Watches &&
    cached.moved === input.moved &&
    cached.hideRoutineTools === Boolean(input.hideRoutineTools) &&
    cached.developerMode === Boolean(input.developerMode) &&
    cached.hasOlder === Boolean(input.hasOlder) &&
    cached.threadId === input.threadId
  ) {
    return cached;
  }
  const built = buildHistoryTimeline(input);
  historyCache.set(input.messages, built);
  return built;
}

/**
 * Project a chat's messages, runs, live streams, and inline UIs into ordered `TimelineRow[]`.
 *
 * History rows are cached by reference on `input.messages` (and supporting collections), so streaming
 * a new word into `live` does NOT rebuild the history of a 5,000-message chat, and settled tool call
 * signatures/formatting are WeakMap-cached so a 400-tool turn stays sub-millisecond per word.
 */
export function timeline(input: TimelineInput): TimelineRow[] {
  const history = getCachedHistory(input);
  const liveList = input.live;
  const hasLive = Boolean(liveList && liveList.length > 0);
  if (!hasLive && !history.movedRow && !history.waitingRows.length && !history.tailRows.length) {
    return history.settledRows;
  }

  const liveRows: Extract<TimelineRow, { kind: "live" }>[] = [];
  let liveUiIds: Set<string> | undefined;
  if (hasLive) {
    const streamingContinues = Boolean(history.lastAuthorBeforeLive?.startsWith("agent:"));
    for (let i = 0; i < liveList!.length; i++) {
      const stream = liveList![i]!;
      const parts = liveParts(stream, { uis: input.uis });
      for (const part of parts) {
        if (part.kind === "ui") (liveUiIds ??= new Set()).add(part.ui.id);
      }
      const blocks = groupMessageParts(stream.messageId, parts, { live: true });
      liveRows.push({
        kind: "live",
        key: `live:${stream.messageId}`,
        stream,
        parts,
        blocks,
        continued: i > 0 || streamingContinues,
      });
    }
  }

  const out: TimelineRow[] = liveUiIds
    ? history.settledRows.filter((row) => !(row.kind === "ui" && liveUiIds!.has(row.ui.id)))
    : [...history.settledRows];
  if (history.movedRow) out.push(history.movedRow);
  if (liveRows.length) out.push(...liveRows);

  if (history.waitingRows.length) out.push(...history.waitingRows);
  if (history.tailRows.length) out.push(...history.tailRows);
  return out;
}

/* ========================================================================== */
/* plainText, stripMarkdown, searchSnippet, stripChatContext                  */
/* ========================================================================== */

const MARKDOWN_SYNTAX_RE = /[*_`#~\[|>\-]/;

function isWordCharCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/** Strictly O(L) check for a Markdown table separator row (`| --- | :---: |`). */
function isMarkdownTableSep(line: string, minDashes = 1): boolean {
  const s = line.trim();
  if (!s.includes("|")) return false;
  const start = s.startsWith("|") ? 1 : 0;
  const end = s.endsWith("|") ? s.length - 1 : s.length;
  if (end <= start) return false;
  let cellCount = 0;
  let i = start;
  while (i <= end) {
    let pipe = s.indexOf("|", i);
    if (pipe === -1 || pipe > end) pipe = end;
    let l = i;
    let r = pipe;
    while (l < r && isSpaceCode(s.charCodeAt(l))) l++;
    while (r > l && isSpaceCode(s.charCodeAt(r - 1))) r--;
    if (l >= r) return false;
    if (s[l] === ":") l++;
    if (r > l && s[r - 1] === ":") r--;
    if (r - l < minDashes) return false;
    for (let k = l; k < r; k++) {
      if (s[k] !== "-") return false;
    }
    cellCount++;
    i = pipe + 1;
  }
  return cellCount > 0;
}

/** Strictly O(L) check for a Markdown horizontal rule (`---`, `***`, `___`). */
function isHorizontalRule(line: string): boolean {
  let mark = "";
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    if (ch !== "-" && ch !== "*" && ch !== "_") return false;
    if (!mark) mark = ch;
    else if (ch !== mark) return false;
    count++;
  }
  return count >= 3;
}

/** Strictly O(L) check for a fenced code opener (``` or ~~~). */
function parseFenceOpen(line: string): { ch: string; count: number } | undefined {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return undefined;
  let count = 0;
  while (i + count < line.length && line[i + count] === ch) count++;
  return count >= 3 ? { ch, count } : undefined;
}

/** Strictly O(L) heading parser (`# Title ###` -> `{ level, text }`). */
function parseHeadingLine(line: string): { level: number; text: string } | undefined {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  let level = 0;
  while (i + level < line.length && level < 6 && line[i + level] === "#") level++;
  if (level === 0) return undefined;
  const after = i + level;
  if (after >= line.length || (line[after] !== " " && line[after] !== "\t")) return undefined;
  let start = after;
  while (start < line.length && (line[start] === " " || line[start] === "\t")) start++;
  let end = line.length;
  while (end > start && (line[end - 1] === " " || line[end - 1] === "\t" || line[end - 1] === "\r")) end--;
  let trimHash = end;
  while (trimHash > start && line[trimHash - 1] === "#") trimHash--;
  if (trimHash < end && (trimHash === start || line[trimHash - 1] === " " || line[trimHash - 1] === "\t")) {
    end = trimHash;
    while (end > start && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  }
  return start < end ? { level, text: line.slice(start, end) } : { level, text: "" };
}

/**
 * Strictly O(L) inline Markdown stripper (no backtracking regexes).
 * Maintains lazy "no more delimiter" cutoffs so adversarial inputs with tens of thousands
 * of unclosed `[`, `*`, `_`, `` ` ``, or `~~` finish in linear time.
 */
function stripInlineMarkdown(line: string, depth = 0): string {
  const n = line.length;
  let out = "";
  let i = 0;
  let noBacktick = false;
  let nextCloseBracket = -1; // -1 unknown, n none
  let noCloseParen = false;
  let noDStar = false;
  let nextDUnder = -1; // -1 unknown, n none
  let noDTilde = false;
  let nextEmStar = -1; // -1 unknown, n none
  let nextEmUnder = -1;

  const findEmClose = (mark: string, from: number): number => {
    for (let k = from; k < n; k++) {
      if (line[k] !== mark) continue;
      if (k > 0 && (isSpaceCode(line.charCodeAt(k - 1)) || line[k - 1] === "*" || line[k - 1] === "_")) continue;
      if (k + 1 < n && isWordCharCode(line.charCodeAt(k + 1))) continue;
      return k;
    }
    return n;
  };

  const findDoubleUnderClose = (from: number): number => {
    for (let k = from; k + 1 < n; k++) {
      if (line[k] !== "_" || line[k + 1] !== "_") continue;
      if (k > 0 && isSpaceCode(line.charCodeAt(k - 1))) continue;
      if (k + 2 < n && isWordCharCode(line.charCodeAt(k + 2))) continue;
      return k;
    }
    return n;
  };

  while (i < n) {
    const ch = line[i]!;

    // Inline code span `` `code` ``
    if (ch === "`" && !noBacktick) {
      const close = line.indexOf("`", i + 1);
      if (close === -1) {
        noBacktick = true;
      } else if (close > i + 1) {
        out += line.slice(i + 1, close);
        i = close + 1;
        continue;
      }
    }

    // Images `![alt](url)` and links `[label](url)`
    if ((ch === "[" || (ch === "!" && line[i + 1] === "[")) && nextCloseBracket !== n && !noCloseParen) {
      const isImg = ch === "!";
      const labelStart = isImg ? i + 2 : i + 1;
      if (nextCloseBracket < labelStart) {
        const found = line.indexOf("]", labelStart);
        nextCloseBracket = found === -1 ? n : found;
      }
      const closeBracket = nextCloseBracket;
      if (closeBracket < n && line[closeBracket + 1] === "(" && (isImg || closeBracket > labelStart)) {
        const closeParen = line.indexOf(")", closeBracket + 2);
        if (closeParen === -1) {
          noCloseParen = true;
        } else {
          const label = line.slice(labelStart, closeBracket);
          out += depth < 3 ? stripInlineMarkdown(label, depth + 1) : label;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Double-character marks: `**`, `__`, `~~` (CommonMark word boundaries for `__` so snake_case stays intact)
    if ((ch === "*" || ch === "_" || ch === "~") && line[i + 1] === ch) {
      if (ch === "_") {
        if (
          nextDUnder !== n &&
          (i === 0 || !isWordCharCode(line.charCodeAt(i - 1))) &&
          i + 2 < n &&
          !isSpaceCode(line.charCodeAt(i + 2))
        ) {
          if (nextDUnder <= i + 1) nextDUnder = findDoubleUnderClose(i + 2);
          if (nextDUnder < n) {
            const inner = line.slice(i + 2, nextDUnder);
            out += depth < 3 ? stripInlineMarkdown(inner, depth + 1) : inner;
            i = nextDUnder + 2;
            continue;
          }
        }
      } else {
        const dead = ch === "*" ? noDStar : noDTilde;
        if (!dead) {
          const mark = ch + ch;
          const close = line.indexOf(mark, i + 2);
          if (close === -1) {
            if (ch === "*") noDStar = true;
            else noDTilde = true;
          } else {
            const inner = line.slice(i + 2, close);
            out += depth < 3 ? stripInlineMarkdown(inner, depth + 1) : inner;
            i = close + 2;
            continue;
          }
        }
      }
    }

    // Single-character emphasis `*em*` / `_em_` with word boundaries
    if ((ch === "*" || ch === "_") && (i === 0 || !isWordCharCode(line.charCodeAt(i - 1)))) {
      const nextCh = line[i + 1];
      if (nextCh !== undefined && !isSpaceCode(line.charCodeAt(i + 1)) && nextCh !== "*" && nextCh !== "_") {
        let close = ch === "*" ? nextEmStar : nextEmUnder;
        if (close !== n && close <= i) {
          close = findEmClose(ch, i + 2);
          if (ch === "*") nextEmStar = close;
          else nextEmUnder = close;
        }
        if (close < n) {
          const inner = line.slice(i + 1, close);
          out += depth < 3 ? stripInlineMarkdown(inner, depth + 1) : inner;
          i = close + 1;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/** Remove Markdown formatting signs while preserving readable text (for lists, search, Slack, notifications). Strictly O(N). */
export function stripMarkdown(markdown: string): string {
  if (!MARKDOWN_SYNTAX_RE.test(markdown)) {
    return markdown.replace(/\s+/g, " ").trim();
  }
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: { ch: string; count: number } | undefined;

  for (const rawLine of lines) {
    if (fence) {
      if (isFenceCloser(rawLine, 0, rawLine.length, fence.ch, fence.count)) {
        fence = undefined;
      } else {
        out.push(rawLine);
      }
      continue;
    }

    const open = parseFenceOpen(rawLine);
    if (open) {
      fence = open;
      continue;
    }

    if (isHorizontalRule(rawLine)) continue;
    if (isMarkdownTableSep(rawLine, 1)) continue;

    let line = rawLine;
    // Strip leading blockquote markers `> ` (linear, handles nested `> > `)
    let bq = 0;
    while (bq < line.length) {
      let sp = bq;
      while (sp < line.length && sp - bq < 3 && line[sp] === " ") sp++;
      if (line[sp] === ">") {
        bq = sp + 1;
        if (line[bq] === " ") bq++;
      } else {
        break;
      }
    }
    if (bq > 0) line = line.slice(bq);

    // Strip heading prefix
    const heading = parseHeadingLine(line);
    if (heading) line = heading.text;

    // Strip task checkbox prefix (`- [x] `, `* [ ] `, `+ [X] `)
    const taskMatch = /^\s*[-*+]\s+\[[ xX]\]\s+/.exec(line);
    if (taskMatch) line = line.slice(taskMatch[0].length);

    // Flatten table pipe rows (`| a | b |` -> `a · b`)
    const trimmed = line.trim();
    if (trimmed.length >= 2 && trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => stripInlineMarkdown(c.trim()).trim())
        .filter(Boolean);
      if (cells.length) out.push(cells.join(" · "));
      continue;
    }

    out.push(stripInlineMarkdown(line));
  }

  return out.join(" ").replace(/\s+/g, " ").trim();
}

function findSlackUrlEnd(line: string, start: number): number {
  if (!line.startsWith("https://", start) && !line.startsWith("http://", start)) return -1;
  for (let i = start; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === ")") return i;
    if (isSpaceCode(line.charCodeAt(i))) return -1;
  }
  return -1;
}

/** Strictly O(L) inline Markdown → Slack `mrkdwn` converter (preserves inline code verbatim). */
function convertInlineToSlack(line: string, depth = 0): string {
  const n = line.length;
  let out = "";
  let i = 0;
  let noBacktick = false;
  let nextCloseBracket = -1; // -1 unknown, n none
  let lastUrlStart = -1;
  let lastUrlEnd = -1;
  let noDStar = false;
  let nextDUnder = -1; // -1 unknown, n none
  let noDTilde = false;

  const findDoubleUnderClose = (from: number): number => {
    for (let k = from; k + 1 < n; k++) {
      if (line[k] !== "_" || line[k + 1] !== "_") continue;
      if (k > 0 && isSpaceCode(line.charCodeAt(k - 1))) continue;
      if (k + 2 < n && isWordCharCode(line.charCodeAt(k + 2))) continue;
      return k;
    }
    return n;
  };

  while (i < n) {
    const ch = line[i]!;

    // Inline code spans stay verbatim
    if (ch === "`" && !noBacktick) {
      const close = line.indexOf("`", i + 1);
      if (close === -1) {
        noBacktick = true;
      } else {
        out += line.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    }

    // Links `[label](https://...)` -> `<url|label>`
    if (ch === "[" && nextCloseBracket !== n) {
      const labelStart = i + 1;
      if (nextCloseBracket < labelStart) {
        const found = line.indexOf("]", labelStart);
        nextCloseBracket = found === -1 ? n : found;
      }
      const closeBracket = nextCloseBracket;
      if (closeBracket < n && closeBracket > labelStart && line[closeBracket + 1] === "(") {
        const urlStart = closeBracket + 2;
        if (urlStart !== lastUrlStart) {
          lastUrlStart = urlStart;
          lastUrlEnd = findSlackUrlEnd(line, urlStart);
        }
        if (lastUrlEnd > urlStart) {
          const url = line.slice(urlStart, lastUrlEnd);
          const label = line.slice(labelStart, closeBracket);
          const renderedLabel = depth < 3 ? convertInlineToSlack(label, depth + 1) : label;
          out += `<${url}|${renderedLabel}>`;
          i = lastUrlEnd + 1;
          continue;
        }
      }
    }

    // Bold `**...**` / `__...__` -> `*...*`, strike `~~...~~` -> `~...~` (word boundaries for `__`)
    if ((ch === "*" || ch === "_" || ch === "~") && line[i + 1] === ch) {
      if (ch === "_") {
        if (
          nextDUnder !== n &&
          (i === 0 || !isWordCharCode(line.charCodeAt(i - 1))) &&
          i + 2 < n &&
          !isSpaceCode(line.charCodeAt(i + 2))
        ) {
          if (nextDUnder <= i + 1) nextDUnder = findDoubleUnderClose(i + 2);
          if (nextDUnder < n && nextDUnder > i + 2) {
            const inner = line.slice(i + 2, nextDUnder);
            const rendered = depth < 3 ? convertInlineToSlack(inner, depth + 1) : inner;
            out += `*${rendered}*`;
            i = nextDUnder + 2;
            continue;
          }
        }
      } else {
        const dead = ch === "*" ? noDStar : noDTilde;
        if (!dead) {
          const mark = ch + ch;
          const close = line.indexOf(mark, i + 2);
          if (close === -1) {
            if (ch === "*") noDStar = true;
            else noDTilde = true;
          } else if (close > i + 2) {
            const inner = line.slice(i + 2, close);
            const rendered = depth < 3 ? convertInlineToSlack(inner, depth + 1) : inner;
            const slackMark = ch === "~" ? "~" : "*";
            out += `${slackMark}${rendered}${slackMark}`;
            i = close + 2;
            continue;
          }
        }
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Convert standard Markdown to Slack `mrkdwn`: bold, strikethrough, links, headings, bullet lists,
 * and tables. Fenced code blocks and inline code spans stay untouched. Strictly O(N).
 */
export function markdownToSlack(markdown: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith("```")) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    // Drop Markdown table separator rows (`| --- | --- |`) and flatten table cells cleanly.
    if (isMarkdownTableSep(line, 2)) continue;
    let next = line;
    const trimmed = next.trim();
    if (trimmed.length >= 2 && trimmed.startsWith("|") && trimmed.endsWith("|")) {
      next = trimmed.slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean).join(" · ");
    }
    const heading = parseHeadingLine(next);
    if (heading && heading.text) {
      next = `*${heading.text.replace(/\*\*/g, "")}*`;
    } else {
      const bullet = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(next);
      if (bullet) next = `${bullet[1]!.replace(/ {2}/g, "    ")}• ${bullet[2]}`;
    }
    out.push(convertInlineToSlack(next));
  }
  return out.join("\n");
}

function blockquote(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function clipPlain(text: string, maxLength: number | undefined): string {
  if (maxLength === undefined || maxLength <= 0 || text.length <= maxLength) return text;
  if (maxLength === 1) return "…";
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function formatContextForModel(part: Extract<MessagePart, { kind: "context" }>): string {
  if (part.source === "tab") {
    const id = part.tabId !== undefined ? `#${part.tabId}` : "";
    const app = part.appName ? ` (${part.appName})` : "";
    return `[Browser Tab ${id}${app}: ${part.detail}]`.replace("[Browser Tab :", "[Browser Tab:");
  }
  const head = `[Context: ${part.label}${part.url && !part.detail.includes(part.url) ? ` — ${part.url}` : ""}]`;
  return part.detail.trim() ? `${head}\n${part.detail.trim()}` : head;
}

export interface PlainTextOptions {
  /**
   * - `"plain"` (default): single-line clean text without XML or Markdown signs (lists, search, notifications).
   * - `"copy"`: human-readable multi-line Markdown + blockquoted citations + UI fallback (Copy / export).
   * - `"model"`: what a model reads of a message in history (keeps Markdown + expands UI fallbacks + clean context).
   * - `"slack"`: Slack `mrkdwn` (bold, links, bullets, code blocks, UI fallback; no raw XML).
   */
  mode?: "plain" | "copy" | "model" | "slack";
  /** Redact secrets before returning (default false; set true for search snippets / previews / exports). */
  redact?: boolean;
  /** Whether to include `context` parts in `"model"` mode (default true; pass false for memory writer / peeks). */
  includeContext?: boolean;
  /** Optional character limit (clips with `…`). */
  maxLength?: number;
}

/** Project `MessagePart[]` into clean text with no raw `<helm_…>` XML. */
export function plainText(parts: readonly MessagePart[], opts: PlainTextOptions = {}): string {
  const mode = opts.mode ?? "plain";
  const chunks: string[] = [];

  if (mode === "copy") {
    const attachmentNames: string[] = [];
    for (const part of parts) {
      if (part.kind === "citation") {
        const quoted = blockquote(part.quote);
        chunks.push(part.comment?.trim() ? `${quoted}\n${part.comment.trim()}` : quoted);
      } else if (part.kind === "text") {
        if (part.markdown.trim()) chunks.push(part.markdown.trim());
      } else if (part.kind === "ui") {
        const body = part.ui.fallback.trim() || part.ui.title;
        if (body) chunks.push(body);
      } else if (part.kind === "event") {
        chunks.push(part.detail?.trim() || part.summary);
      } else if (part.kind === "attachment") {
        if (part.attachment.name.trim()) attachmentNames.push(part.attachment.name.trim());
      }
    }
    const text = chunks.length ? chunks.join("\n\n") : attachmentNames.map((n) => `_Attachment: ${n}_`).join("\n");
    return clipPlain(opts.redact ? redactChatDebugText(text) : text, opts.maxLength);
  }

  if (mode === "model") {
    const includeContext = opts.includeContext !== false;
    for (const part of parts) {
      if (part.kind === "text") {
        if (part.markdown.trim()) chunks.push(part.markdown.trim());
      } else if (part.kind === "ui") {
        chunks.push(`[UI "${part.ui.title}" (${part.ui.id})]\n${part.ui.fallback.trim()}`);
      } else if (part.kind === "citation") {
        const quoted = blockquote(part.quote);
        chunks.push(part.comment?.trim() ? `${quoted}\n${part.comment.trim()}` : quoted);
      } else if (part.kind === "context" && includeContext) {
        chunks.push(formatContextForModel(part));
      } else if (part.kind === "event") {
        chunks.push(part.detail?.trim() || part.summary);
      }
    }
    const text = chunks.join("\n\n");
    return clipPlain(opts.redact ? redactChatDebugText(text) : text, opts.maxLength);
  }

  if (mode === "slack") {
    for (const part of parts) {
      if (part.kind === "text") {
        const formatted = markdownToSlack(part.markdown.trim());
        if (formatted) chunks.push(formatted);
      } else if (part.kind === "ui") {
        const title = part.ui.title.trim();
        const body = markdownToSlack(part.ui.fallback.trim());
        if (title && body && !body.startsWith(`*${title}*`)) chunks.push(`*${title}*\n${body}`);
        else if (body) chunks.push(body);
        else if (title) chunks.push(`*${title}*`);
      } else if (part.kind === "citation") {
        const quoted = blockquote(part.quote);
        const comment = part.comment?.trim() ? markdownToSlack(part.comment.trim()) : "";
        chunks.push(comment ? `${quoted}\n${comment}` : quoted);
      } else if (part.kind === "attachment") {
        if (part.attachment.name.trim()) chunks.push(`_Attachment: ${part.attachment.name.trim()}_`);
      } else if (part.kind === "event") {
        const formatted = markdownToSlack(part.detail?.trim() || part.summary);
        if (formatted) chunks.push(formatted);
      }
    }
    const text = chunks.join("\n\n");
    return clipPlain(opts.redact ? redactChatDebugText(text) : text, opts.maxLength);
  }

  // Default: `"plain"` — single-line, no XML, no Markdown signs.
  const citationChunks: string[] = [];
  const attachmentNames: string[] = [];
  for (const part of parts) {
    if (part.kind === "text") {
      const clean = stripMarkdown(part.markdown);
      if (clean) chunks.push(clean);
    } else if (part.kind === "ui") {
      const clean = stripMarkdown(part.ui.fallback || part.ui.title);
      if (clean) chunks.push(clean);
    } else if (part.kind === "event") {
      if (part.summary.trim()) chunks.push(part.summary.trim());
    } else if (part.kind === "citation") {
      const c = (part.comment?.trim() || part.quote).replace(/\s+/g, " ").trim();
      if (c) citationChunks.push(c);
    } else if (part.kind === "attachment") {
      if (part.attachment.name.trim()) attachmentNames.push(part.attachment.name.trim());
    }
  }

  const raw = chunks.length
    ? chunks.join(" ")
    : citationChunks.length
      ? citationChunks[0]!
      : attachmentNames.join(", ");
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return clipPlain(opts.redact ? redactChatDebugText(collapsed) : collapsed, opts.maxLength);
}

/** Drop attached context/citation blocks from raw message content, returning plain body (or citation summary if citations-only). */
export function stripChatContext(content: string): string {
  const parts: MessagePart[] = [];
  parseContentSlice(content, true, parts);
  const body = parts
    .filter((p): p is Extract<MessagePart, { kind: "text" }> => p.kind === "text")
    .map((p) => p.markdown)
    .join("\n\n")
    .trim();
  if (body) return body;
  const firstCitation = parts.find((p): p is Extract<MessagePart, { kind: "citation" }> => p.kind === "citation");
  if (firstCitation) return (firstCitation.comment?.trim() || firstCitation.quote).replace(/\s+/g, " ").trim();
  return "";
}

/** Clean a truncated JSON fragment produced when SQLite FTS slices inside a `<helm_citations>` payload. */
function cleanTruncatedCitationJson(raw: string): string {
  // Fast linear-time precheck (prevents backtracking on long whitespace or plain-text inputs).
  if (!raw.includes('":')) return raw;
  const trimmed = raw.trimStart();
  const afterEllipsis = trimmed.startsWith("…") ? trimmed.slice(1).trimStart() : trimmed;
  const hasLeading = afterEllipsis.startsWith('":"') || afterEllipsis.startsWith('": "');
  const hasKey = /",\s*"(?:text|comment|author|messageId)"\s*:\s*"/.test(raw);
  if (!hasLeading && !hasKey) return raw;
  const pieces: string[] = [];
  if (hasLeading) {
    const leading = /^":\s*"((?:\\.|[^"\\])+)"/.exec(afterEllipsis);
    if (leading?.[1]) pieces.push(leading[1]);
  }
  for (const m of raw.matchAll(/"(?:text|comment)"\s*:\s*"((?:\\.|[^"\\])+)(?:"|$)/g)) {
    if (m[1]) pieces.push(m[1]);
  }
  if (!pieces.length) return raw;
  const unescaped = pieces
    .map((s) => s.replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim())
    .filter(Boolean);
  return unescaped.join(" — ");
}

const PROTOCOL_PREFIX_RE = /^\[helm\s+[a-z0-9._-]+\]\s*/i;
const HELM_ID_TOKEN = "(?:thr|run|msg|tsk|pod|trg|agt|prj|att|cui|req|skl|mem|conn|app|ver|rule)_[0-9A-Za-z]{16,32}";
const PAREN_HELM_IDS_RE = new RegExp(`\\s*\\(\\s*${HELM_ID_TOKEN}(?:\\s*,\\s*${HELM_ID_TOKEN})*\\s*\\)`, "g");
const BARE_HELM_ID_RE = new RegExp(`\\b${HELM_ID_TOKEN}\\b`, "g");

/**
 * Strip internal protocol prefixes (`[helm run.failed]`) and raw Helm ULIDs (`(thr_…, run_…)`)
 * so chat list previews and search snippets stay readable on every surface (desktop, phone, sidebar).
 */
export function cleanPreviewText(raw: string): string {
  return raw
    .replace(PROTOCOL_PREFIX_RE, "")
    .replace(PAREN_HELM_IDS_RE, "")
    .replace(BARE_HELM_ID_RE, "")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Redacted plain-text excerpt centred on the first matching search token (no raw XML, Markdown, or internal ids). */
export function searchSnippet(contentOrParts: string | readonly MessagePart[], tokens: readonly string[], width = 120): string {
  const parts = typeof contentOrParts === "string"
    ? (() => {
        const out: MessagePart[] = [];
        parseContentSlice(cleanTruncatedCitationJson(contentOrParts), true, out);
        return out;
      })()
    : contentOrParts;
  const text = cleanPreviewText(plainText(parts, { mode: "plain", redact: true }));
  if (text.length <= width) return text;
  const lower = text.toLowerCase();
  const hits = tokens
    .map((token) => ({ at: lower.indexOf(token.toLowerCase()), len: token.length }))
    .filter((hit) => hit.at >= 0);
  const first = hits.sort((a, b) => a.at - b.at)[0];
  if (!first) return `${text.slice(0, width - 1).trimEnd()}…`;
  const center = first.at + Math.floor(first.len / 2);
  const start = Math.max(0, Math.min(text.length - width, center - Math.floor(width / 2)));
  const end = Math.min(text.length, start + width);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

/* ========================================================================== */
/* Chat previews, titles, waiting & run status (for every list)               */
/* ========================================================================== */

const SOURCE_TITLE_RE = /^(?:Point & )?Ask · (.+)$/i;
const KEYED_TITLE_RE = /^((?:Branch · )*)(T-[1-9]\d*): (.+)$/s;
const PLACEHOLDER_TITLES = new Set(["", "new chat", "main"]);
const JUNK_TITLES = new Set(["untitled", "untitled chat", "new chat", "chat", "title", "main", "conversation", "new conversation", "none", "n/a", "null"]);
const DAY_MS = 86_400_000;

/** Active chats the owner sees in lists (not archived, not background handoffs, not hidden internal threads). */
export function isListedChat(thread: Pick<Thread, "status" | "handoff" | "kind">): boolean {
  return thread.status === "active" && !thread.handoff && thread.kind !== "system_internal";
}

/** Whether a child handoff thread is still active (running or waiting on secret input). */
export function isHandoffActive(
  thread: Pick<Thread, "id">,
  runs: readonly Pick<AgentRun, "threadId" | "status">[],
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[],
): boolean {
  return (
    runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status)) ||
    secretRequests.some((req) => req.status === "pending" && req.threadId === thread.id)
  );
}

/** Earliest owner message content in an unsorted or newest-first message list. */
export function earliestOwnerMessage(messages: readonly ThreadMessage[] | undefined): string | undefined {
  let first: ThreadMessage | undefined;
  for (const m of messages ?? []) {
    if (m.authorType !== "owner") continue;
    if (!first || m.createdAt < first.createdAt || (m.createdAt === first.createdAt && m.id < first.id)) first = m;
  }
  return first?.content;
}

/** Strip a leading `T-N: ` task key for narrow chrome (tabs, notifications, menu bar), keeping user-typed lookalikes. */
export function withoutTaskKey(
  title: string,
  thread: Pick<Thread, "taskId">,
  task?: Pick<Task, "key" | "title">,
): { title: string; key?: string } {
  const [, lead = "", key, rest = ""] = KEYED_TITLE_RE.exec(title) ?? [];
  if (!key || !thread.taskId) return { title };
  const branch = !!lead || rest.endsWith(" (branch)");
  return !task || (key === task.key && (rest === task.title || branch)) ? { title: lead + rest, key } : { title };
}

/** Initial title for a chat started from a blank draft (first non-empty line without context, ~60 chars). */
export function draftChatTitle(
  content: string,
  max = 60,
  attachments: readonly Pick<Attachment, "name">[] = [],
): string {
  const visible = stripChatContext(content);
  const line = visible.split(/\r?\n/).map((item) => item.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  if (!line) return attachments[0]?.name.trim() ? draftChatTitle(attachments[0].name, max) : "New chat";
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > max / 2 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** True when `title` is a placeholder that automatic titling may replace. */
export function isPlaceholderChatTitle(title: string, firstOwnerContent: string): boolean {
  const t = squash(title);
  if (PLACEHOLDER_TITLES.has(t.toLowerCase())) return true;
  if (SOURCE_TITLE_RE.test(t)) return true;
  const truncated = /(?:…|\.\.\.)$/.test(t);
  const prefix = squash(t.replace(/(?:…|\.\.\.)$/, "")).toLowerCase();
  if (!prefix) return false;
  const visible = stripChatContext(firstOwnerContent);
  const line = (visible.split(/\r?\n/).map(squash).find(Boolean) ?? "").toLowerCase();
  if (line === prefix) return true;
  return truncated && (line.startsWith(prefix) || squash(visible).toLowerCase().startsWith(prefix));
}

const TITLE_QUOTE_CHARS = new Set(['"', "'", "`", "“", "”", "‘", "’", "«", "»"]);
const TITLE_END_PUNCT = new Set([".", "。", "!", "！", " ", "\t", "\r", "\n"]);

/** Normalize a model-generated chat title; `undefined` when empty or junk. Strictly O(N). */
export function cleanChatTitle(raw: string, maxChars = 72): string | undefined {
  let s = cleanName(raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "", maxChars * 4);
  // Strip leading Markdown list / heading / blockquote prefixes in one linear pass.
  let pos = 0;
  while (pos < s.length) {
    const ch = s[pos]!;
    if (ch === "#") {
      while (pos < s.length && s[pos] === "#") pos++;
      while (pos < s.length && isSpaceCode(s.charCodeAt(pos))) pos++;
    } else if (ch === ">") {
      pos++;
      while (pos < s.length && isSpaceCode(s.charCodeAt(pos))) pos++;
    } else if ((ch === "-" || ch === "*" || ch === "•") && pos + 1 < s.length && isSpaceCode(s.charCodeAt(pos + 1))) {
      pos++;
      while (pos < s.length && isSpaceCode(s.charCodeAt(pos))) pos++;
    } else {
      break;
    }
  }
  if (pos > 0) s = s.slice(pos);
  if ((s.startsWith("**") && s.endsWith("**") && s.length >= 4) || (s.startsWith("__") && s.endsWith("__") && s.length >= 4)) {
    s = s.slice(2, -2);
  }
  s = s.replace(/^(?:chat\s+)?title\s*[:：-]\s*/i, "");
  s = squash(s);
  for (let i = 0; i < 3; i++) {
    let l = 0;
    let r = s.length;
    while (l < r && TITLE_QUOTE_CHARS.has(s[l]!)) l++;
    while (r > l && TITLE_QUOTE_CHARS.has(s[r - 1]!)) r--;
    const unq = s.slice(l, r).trim();
    if (unq === s) break;
    s = unq;
  }
  let end = s.length;
  while (end > 0 && TITLE_END_PUNCT.has(s[end - 1]!)) end--;
  s = s.slice(0, end).trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars + 1);
    const word = cut.lastIndexOf(" ");
    s = (word > maxChars / 2 ? cut.slice(0, word) : cut.slice(0, maxChars)).replace(/[\s,;:–—-]+$/u, "").trim();
  }
  if (!s || !/[\p{L}\p{N}]/u.test(s)) return undefined;
  if (JUNK_TITLES.has(s.toLowerCase())) return undefined;
  if (SOURCE_TITLE_RE.test(s)) return undefined;
  return s;
}

/** Canonical plain-English label for a turn/schedule status (shared by desktop & mobile). */
export function runStatusLabel(run: Pick<AgentRun, "status" | "error" | "summary">): string {
  switch (run.status) {
    case "completed": return "Done";
    case "running": return "Working";
    case "waiting_input": return "Waiting";
    case "queued": return "Queued";
    case "failed": return "Failed";
    case "cancelled": return "Stopped";
    case "skipped": return run.error ? "Missed" : "Called off";
  }
}

/** Ids of chats waiting on the owner (pending secret request or remote `waiting_input` run). */
export function waitingChatIds(input: {
  threads: readonly Pick<Thread, "id" | "kind" | "status" | "taskId" | "handoff" | "parentThreadId" | "createdAt">[];
  runs: readonly Pick<AgentRun, "id" | "threadId" | "taskId" | "status" | "startedAt">[];
  secretRequests: readonly Pick<SecretRequest, "id" | "threadId" | "taskId" | "runId" | "status">[];
  now?: number;
}): Set<ThreadId> {
  const now = input.now ?? Date.now();
  const activeThreads = input.threads.filter((t) => t.status === "active");
  const byId = new Map(activeThreads.map((t) => [t.id as string, t]));
  const pending = input.secretRequests.filter((r) => r.status === "pending");
  const here = new Set(pending.map((r) => r.runId));
  const waiting = new Set<ThreadId>();

  const targets: { threadId?: string; taskId?: string }[] = [
    ...pending,
    ...input.runs.filter(
      (r) => r.status === "waiting_input" && !here.has(r.id) && !(r.startedAt && now - Date.parse(r.startedAt) > DAY_MS),
    ),
  ];

  for (const { threadId, taskId } of targets) {
    let chat = threadId ? byId.get(threadId) : undefined;
    for (let up = 0; chat?.handoff && chat.parentThreadId && up < 10; up++) {
      waiting.add(chat.id);
      chat = byId.get(chat.parentThreadId);
    }
    if ((!chat || !isListedChat(chat)) && taskId) {
      const own = (t: Pick<Thread, "kind">) => (t.kind === "task_thread" ? 0 : 1);
      chat = activeThreads
        .filter((t) => t.taskId === taskId && isListedChat(t))
        .sort((a, b) => own(a) - own(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
    }
    if (chat && isListedChat(chat)) waiting.add(chat.id);
  }
  return waiting;
}

export type ChatPreviewStatus = "waiting" | "running" | "failed" | "missed" | "unread" | "idle";

export interface ChatPreview {
  /** Full list title (e.g. `T-42: Fix login`, first question, or `thread.title`). */
  title: string;
  /** Compact title without the task key prefix (for tabs, notifications, Mac menu). */
  shortTitle: string;
  /** Task key stripped from `shortTitle`, if any (`T-42`). */
  taskKey?: string;
  /** App source when an `Ask · <source>` title was replaced by the first question. */
  source?: string;
  /** One-line plain-text preview (no XML, no Markdown signs, secrets redacted). */
  line: string;
  /** Canonical status: `waiting` > `running` > `failed`/`missed` > `unread` > `idle`. */
  status: ChatPreviewStatus;
  /** Plain-English status label (`Needs input`, `2 waiting`, `Working`, `Failed`, `Missed`, `Unread`, or `""`). */
  statusLabel: string;
  unreadCount: number;
  listed: boolean;
}

export interface ChatPreviewInput {
  thread: Pick<Thread, "id" | "title" | "kind" | "status" | "taskId" | "unreadCount" | "firstQuestion" | "lastMessage" | "handoff" | "parentThreadId" | "createdAt" | "updatedAt">;
  task?: Pick<Task, "id" | "key" | "title" | "threadId">;
  messages?: readonly ThreadMessage[];
  firstOwnerMessage?: string;
  latestMessage?: ThreadMessage;
  runs?: readonly Pick<AgentRun, "id" | "threadId" | "taskId" | "status" | "summary" | "error" | "startedAt" | "finishedAt" | "dueAt">[];
  secretRequests?: readonly Pick<SecretRequest, "id" | "threadId" | "taskId" | "runId" | "status">[];
  uis?: ChatUiLookup;
  now?: number;
}

/**
 * Canonical title, one-line plain preview, and status for a chat across every list
 * (All chats, Board, Mobile chat list, Ardia sidebar, notifications, Mac menu bar).
 */
export function chatPreview(input: ChatPreviewInput): ChatPreview {
  const { thread, task, messages, runs = [], secretRequests = [], uis, now = Date.now() } = input;
  const firstMsg = input.firstOwnerMessage ?? earliestOwnerMessage(messages);

  // 1. Title & source (unites `chatLabel` + `withoutTaskKey` + `ardia-plugin/model.ts`)
  let title: string;
  let source: string | undefined;
  const rawSource = SOURCE_TITLE_RE.exec(thread.title)?.[1];
  const generic = Boolean(rawSource) || !thread.title || thread.title === "Main";
  if (task?.title && (thread.kind === "task_thread" || task.threadId === thread.id || generic || thread.title === "New chat")) {
    title = `${task.key}: ${task.title}`;
  } else {
    const cleanFirst = firstMsg ? searchSnippet(firstMsg, [], 120) : "";
    const question = generic ? (thread.firstQuestion ? searchSnippet(thread.firstQuestion, [], 120) : cleanFirst) : "";
    title = question || rawSource || thread.title || "Untitled chat";
    source = question ? rawSource : undefined;
  }
  const stripped = withoutTaskKey(title, thread, task);

  // 2. One-line preview
  let latest = input.latestMessage;
  if (!latest && messages?.length) {
    for (const m of messages) {
      if (!latest || m.createdAt > latest.createdAt || (m.createdAt === latest.createdAt && m.id > latest.id)) latest = m;
    }
  }
  let line = "";
  if (latest) {
    line = cleanPreviewText(plainText(messageParts(latest, { uis }), { mode: "plain", redact: true })).slice(0, 140);
  } else if (thread.lastMessage?.text) {
    line = thread.lastMessage.text;
  } else if (thread.firstQuestion) {
    line = searchSnippet(thread.firstQuestion, [], 140);
  }

  // 3. Status: waiting > running > failed/missed > unread > idle
  const pendingSecrets = secretRequests.filter(
    (req) => req.status === "pending" && (req.threadId === thread.id || (Boolean(thread.taskId) && req.taskId === thread.taskId)),
  );
  const threadRuns = runs.filter((r) => r.threadId === thread.id);
  const hereRunIds = new Set(pendingSecrets.map((r) => r.runId));
  const remoteWaiting = threadRuns.some(
    (r) => r.status === "waiting_input" && !hereRunIds.has(r.id) && !(r.startedAt && now - Date.parse(r.startedAt) > DAY_MS),
  );
  const running = threadRuns.some((r) => !isTerminalRunStatus(r.status));
  const newestRun = threadRuns.reduce<typeof threadRuns[number] | undefined>((best, r) => {
    const a = r.finishedAt ?? r.startedAt ?? r.dueAt ?? "";
    const b = best ? (best.finishedAt ?? best.startedAt ?? best.dueAt ?? "") : "";
    return !best || a > b || (a === b && r.id > best.id) ? r : best;
  }, undefined);
  const latestMsgAt = latest?.createdAt ?? "";
  const failed = newestRun?.status === "failed" && (!latestMsgAt || (newestRun.finishedAt ?? newestRun.startedAt ?? "") >= latestMsgAt);
  const missed = newestRun?.status === "skipped" && Boolean(newestRun.error) && (!latestMsgAt || (newestRun.finishedAt ?? newestRun.dueAt ?? "") >= latestMsgAt);

  let status: ChatPreviewStatus;
  let statusLabel: string;
  if (pendingSecrets.length > 0 || remoteWaiting) {
    status = "waiting";
    statusLabel = pendingSecrets.length > 1 ? `${pendingSecrets.length} waiting` : "Needs input";
  } else if (running) {
    status = "running";
    statusLabel = "Working";
  } else if (failed) {
    status = "failed";
    statusLabel = "Failed";
  } else if (missed) {
    status = "missed";
    statusLabel = "Missed";
  } else if (thread.unreadCount > 0) {
    status = "unread";
    statusLabel = "Unread";
  } else {
    status = "idle";
    statusLabel = "";
  }

  return {
    title,
    shortTitle: stripped.title || "Chat",
    ...(stripped.key && { taskKey: stripped.key }),
    ...(source && { source }),
    line,
    status,
    statusLabel,
    unreadCount: thread.unreadCount,
    listed: isListedChat(thread),
  };
}

/* ========================================================================== */
/* Clean Markdown copy & export                                               */
/* ========================================================================== */

function formatAttachmentBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Clean Markdown copy of a single message (no raw XML, citations blockquoted, inline UI fallbacks expanded). */
export function copyMessageMarkdown(
  message: MessagePartsInput,
  opts: MessagePartsOptions & { redact?: boolean } = {},
): string {
  return plainText(messageParts(message, opts), { mode: "copy", redact: opts.redact });
}

export interface ExportChatMarkdownInput {
  title: string;
  messages: readonly ThreadMessage[];
  uis?: ChatUiLookup;
  /** Include collapsed step summaries (default false for clean human Markdown). */
  includeTools?: boolean;
  /** Redact credentials (default true). */
  redact?: boolean;
}

/**
 * Export a whole chat (or copy an entire conversation) as clean, readable Markdown:
 * chronological order, interleaved text and UI fallbacks, blockquoted citations, named
 * attachments, clean context summaries (never raw `<helm_…>` XML), and optional folded steps.
 */
export function exportChatMarkdown(input: ExportChatMarkdownInput): string {
  const redact = input.redact !== false;
  const clean = (s: string) => (redact ? redactChatDebugText(s) : s);
  const title = clean(stripMarkdown(input.title || "Chat")) || "Chat";
  const sorted = isSortedAsc(input.messages)
    ? input.messages
    : [...input.messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  const out: string[] = [`# ${title}`, ""];
  if (!sorted.length) {
    out.push("_No messages._", "");
    return out.join("\n");
  }

  for (const msg of sorted) {
    const parts = messageParts(msg, { uis: input.uis });
    const blocks = groupMessageParts(msg.id, parts, { messageId: msg.id, live: false });
    const body: string[] = [];

    for (const block of blocks) {
      if (block.kind === "tools") {
        if (!input.includeTools) continue;
        const lines = block.group.steps.map((step) => {
          const f = cachedFormatToolCall(step.call);
          const label = f.label ?? (f.detail ? `${f.verb} ${f.detail}` : f.verb);
          const count = step.count > 1 ? ` ×${step.count}` : "";
          const status = step.call.status === "succeeded" ? "" : ` (${step.call.status})`;
          return `- ${clean(label)}${count}${status}`;
        });
        if (lines.length) body.push(lines.join("\n"));
        continue;
      }
      const part = block.part;
      if (part.kind === "text") {
        const text = clean(part.markdown.trim());
        if (text) body.push(text);
      } else if (part.kind === "ui") {
        const uiTitle = clean(part.ui.title.trim());
        const fb = clean(part.ui.fallback.trim());
        if (uiTitle && fb) body.push(`### ${uiTitle}\n\n${fb}`);
        else if (fb) body.push(fb);
        else if (uiTitle) body.push(`### ${uiTitle}`);
      } else if (part.kind === "citation") {
        const quoted = blockquote(clean(part.quote));
        const by = part.author?.trim() ? ` — ${clean(part.author.trim())}` : "";
        const comment = part.comment?.trim() ? `\n${clean(part.comment.trim())}` : "";
        body.push(`${quoted}${by}${comment}`);
      } else if (part.kind === "context") {
        const label = clean(part.label.trim());
        const url = part.url && /^https?:\/\//i.test(part.url) ? ` (${clean(part.url)})` : "";
        if (label) body.push(`_Context: ${label}${url}_`);
      } else if (part.kind === "attachment") {
        const name = clean(part.attachment.name.trim() || "Attachment");
        const meta = [part.attachment.mimeType, formatAttachmentBytes(part.attachment.sizeBytes)].filter(Boolean).join(", ");
        body.push(`_Attachment: ${name}${meta ? ` (${meta})` : ""}_`);
      } else if (part.kind === "event") {
        body.push(`_${clean(part.summary)}_`);
      }
    }

    if (!body.length) continue;
    const author = clean(msg.authorName?.trim() || (msg.authorType === "owner" ? "You" : msg.authorType === "agent" ? "Helm" : msg.authorType));
    out.push(`## ${author} · ${msg.createdAt}`, "");
    out.push(body.join("\n\n"), "");
  }

  return out.join("\n");
}

/* ========================================================================== */
/* Canonical notification texts (Mac, Linux, desktop, phone)                  */
/* ========================================================================== */

/** Canonical finished display & notification texts for one chat, computed via `chatPreview`. */
export function threadNotices(input: ChatPreviewInput): ThreadNotices {
  const preview = chatPreview(input);
  const shortTitle = stripBidiControls(preview.shortTitle || "Chat");
  return {
    shortTitle,
    replyReady: input.thread.kind === "role_main" ? "Your reply is ready in Chat" : `Reply ready · ${shortTitle}`,
    waiting: `Waiting for you · ${shortTitle}`,
    handoffFailed: "Background work needs attention in Chat",
  };
}

function cleanNoticeDetail(error: string | undefined, maxChars = 200): string {
  if (!error) return "";
  const cleaned = stripBidiControls(redactChatDebugText(stripMarkdown(error))).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

/** Finished notification text for a failed agent turn (redacted, no Markdown/XML). */
export function failedRunNoticeText(error?: string, maxChars = 200): string {
  const detail = cleanNoticeDetail(error, maxChars);
  return `Agent run failed: ${detail || "unknown error"}`;
}

/** Finished notification text for a missed scheduled turn (`skipped` with an error). */
export function missedRunNoticeText(error?: string, maxChars = 200): string | undefined {
  const detail = cleanNoticeDetail(error, maxChars);
  return detail ? `Missed: ${detail}` : undefined;
}

/** Finished notification text for a `run.finished` event, or `undefined` when silent. */
export function runNoticeText(input: {
  run: Pick<AgentRun, "status" | "error">;
  thread?: ChatPreviewInput["thread"];
  task?: ChatPreviewInput["task"];
  firstOwnerMessage?: string;
}): string | undefined {
  const { run, thread, task, firstOwnerMessage } = input;
  if (run.status === "failed") return failedRunNoticeText(run.error);
  if (run.status === "skipped") return missedRunNoticeText(run.error);
  if (run.status === "completed" && thread) {
    return threadNotices({ thread, task, firstOwnerMessage }).replyReady;
  }
  return undefined;
}

/** Privacy-safe notification text when an agent waits on the owner (never names the secret). */
export function waitingNoticeText(input?: ChatPreviewInput): string {
  return input ? threadNotices(input).waiting : "Waiting for you";
}
