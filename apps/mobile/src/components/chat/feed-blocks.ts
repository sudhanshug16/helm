import {
  groupMessageParts,
  liveParts,
  plainText,
  runningCommands,
  type AgentRun,
  type ChatUi,
  type MessageBlock,
  type MessageId,
  type MessagePart,
  type ThreadId,
  type ThreadMessage,
  type TimelineRow,
} from "@helm/protocol";
import type { LiveStream } from "../../lib/stream-store";
import type { OutboxEntry } from "../../lib/outbox";
import type { SecretRequest } from "@helm/protocol";
import {
  isFenceClose,
  matchFenceOpen,
  matchListItemStart,
  stripContainerIndent,
  stripOneBlockquoteMarker,
  type FenceOpen,
} from "./markdown-safety";

export type TranscriptItem =
  | TimelineRow
  | { kind: "unsent"; key: string; entry: OutboxEntry }
  | { kind: "secret"; key: string; request: SecretRequest };

export type MarkdownBlockKind =
  | "paragraph"
  | "heading"
  | "list"
  | "quote"
  | "table"
  | "code"
  | "image"
  | "rule";

export interface FeedMarkdownChunk {
  readonly index: number;
  readonly kind: MarkdownBlockKind;
  readonly markdown: string;
  readonly settled: boolean;
  /** True when this chunk continues a split block (table, code, list, quote, paragraph) above. */
  readonly continuedFromPrev?: boolean;
  /** True when another chunk of the same split block continues directly below (0 px seam). */
  readonly continuedBelow?: boolean;
}

/**
 * Shared metadata attached to every expanded block of one assistant message so
 * whole-message actions (Copy, Try again, Message details menu) work from any block.
 */
export interface AssistantMessageMeta {
  readonly messageId: MessageId;
  readonly message?: ThreadMessage;
  readonly run?: AgentRun;
  readonly usage?: Extract<TimelineRow, { kind: "message" }>["usage"];
  readonly copyBody: string;
  readonly cutShort?: string;
}

export type FeedRow =
  | {
      readonly kind: "assistant_block";
      readonly key: string;
      readonly messageId: MessageId;
      readonly partIndex: number;
      readonly chunkIndex: number;
      readonly blockKind: MarkdownBlockKind;
      readonly markdown: string;
      /** True when another block of the same assistant message follows directly below. */
      readonly sameMessageBelow: boolean;
      /** True when this row is a continuation chunk of a split block directly above. */
      readonly continuedFromPrev?: boolean;
      /** True when another chunk of the same split block continues directly below (0 px seam). */
      readonly continuedBelow?: boolean;
      readonly meta: AssistantMessageMeta;
    }
  | {
      readonly kind: "live_tail";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly partIndex: number;
      readonly chunkIndex: number;
      readonly blockKind: MarkdownBlockKind | "typing";
      readonly sameMessageBelow: boolean;
      readonly continuedFromPrev?: boolean;
      readonly continuedBelow?: boolean;
      readonly fallbackMarkdown?: string;
      readonly uis?: readonly ChatUi[];
      readonly runningCommandCount?: number;
    }
  | {
      readonly kind: "assistant_part";
      readonly key: string;
      readonly messageId: MessageId;
      readonly partIndex: number;
      readonly block: MessageBlock;
      readonly attachments?: readonly Extract<MessagePart, { kind: "attachment" }>["attachment"][];
      readonly sameMessageBelow: boolean;
      readonly meta: AssistantMessageMeta;
    }
  | {
      readonly kind: "assistant_footer";
      readonly key: string;
      readonly messageId: MessageId;
      readonly isLastAssistant: boolean;
      readonly meta: AssistantMessageMeta;
    }
  | {
      readonly kind: "timeline";
      readonly key: string;
      readonly messageId?: MessageId;
      readonly item: TranscriptItem;
    };

/* ------------------------------------------------------------------------ */
/* Deterministic, prefix-stable Markdown block splitter (bounded row height)*/
/* ------------------------------------------------------------------------ */

/** Caps keep every single LegendList row bounded to ~1 phone screen; 18 table rows (~1 viewport) ensures any repeated table header only appears after the first header has scrolled off-screen. */
export const MAX_CODE_CHUNK_LINES = 22;
export const MAX_TABLE_CHUNK_ROWS = 18;
export const MAX_LIST_CHUNK_ITEMS = 8;
export const MAX_QUOTE_CHUNK_LINES = 10;
export const MAX_PARAGRAPH_CHARS = 720;
export const MAX_PARAGRAPH_LINES = 12;

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const RULE_RE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const QUOTE_RE = /^ {0,3}>/;
const STANDALONE_IMAGE_RE = /^ {0,3}!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\s*$/;
const TABLE_SEP_CELL_RE = /^:?-{2,}:?$/;

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed[i + 1]!;
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index]!;
  const sep = lines[index + 1]!;
  if (!header.includes("|") || !sep.includes("-")) return false;
  const cells = splitTableCells(sep);
  if (!cells.length) return false;
  for (const raw of cells) {
    const cell = raw.replace(/\s+/g, "");
    if (!cell || !TABLE_SEP_CELL_RE.test(cell) || !cell.includes("-")) return false;
  }
  const headers = splitTableCells(header);
  return headers.length > 0 && !(headers.length === 1 && !header.trim().includes("|"));
}

/**
 * True when `lines[index]` can interrupt an open paragraph under CommonMark + GFM:
 * fences, headings, thematic breaks, blockquotes, non-empty unordered lists,
 * ordered lists starting at `1.`/`1)`, standalone images, or GFM tables.
 */
function canInterruptParagraph(lines: readonly string[], index: number): boolean {
  const line = lines[index]!;
  if (matchFenceOpen(line) !== null) return true;
  if (HEADING_RE.test(line)) return true;
  if (RULE_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (STANDALONE_IMAGE_RE.test(line)) return true;
  if (isTableStart(lines, index)) return true;
  const listItem = matchListItemStart(line);
  if (listItem && listItem.rest.trim().length > 0) {
    if (!listItem.ordered || listItem.start === 1) return true;
  }
  return false;
}

type InnerContainer =
  | { readonly kind: "quote" }
  | { readonly kind: "list_item"; readonly indent: number };

interface ContainerFenceTracker {
  readonly stack: InnerContainer[];
  openFence: FenceOpen | null;
}

function createTrackerFromRest(rest: string): ContainerFenceTracker {
  const tracker: ContainerFenceTracker = { stack: [], openFence: null };
  let cur = rest;
  while (cur.trim()) {
    const q = stripOneBlockquoteMarker(cur);
    if (q) {
      tracker.stack.push({ kind: "quote" });
      cur = q.rest;
      continue;
    }
    if (RULE_RE.test(cur)) break;
    const item = matchListItemStart(cur);
    if (item) {
      tracker.stack.push({ kind: "list_item", indent: item.contentIndent });
      cur = item.rest;
      continue;
    }
    break;
  }
  const fence = matchFenceOpen(cur);
  if (fence) tracker.openFence = fence;
  return tracker;
}

/** Advances a container+fence tracker by one line already stripped of the outer list item's indent. */
function advanceTracker(tracker: ContainerFenceTracker, lineRest: string): void {
  let rest = lineRest;
  let matched = 0;
  for (; matched < tracker.stack.length; matched++) {
    const frame = tracker.stack[matched]!;
    if (frame.kind === "quote") {
      const q = stripOneBlockquoteMarker(rest);
      if (!q) break;
      rest = q.rest;
    } else {
      if (!rest.trim()) {
        rest = "";
        continue;
      }
      const s = stripContainerIndent(rest, frame.indent);
      if (!s.matched) break;
      rest = s.rest;
    }
  }
  const allMatched = matched === tracker.stack.length;

  if (tracker.openFence !== null) {
    if (allMatched) {
      if (rest.trim() && isFenceClose(rest, tracker.openFence)) {
        tracker.openFence = null;
      }
      return;
    }
    tracker.openFence = null;
  }

  if (!allMatched) tracker.stack.length = matched;
  if (!rest.trim()) return;

  while (rest.trim()) {
    const q = stripOneBlockquoteMarker(rest);
    if (q) {
      tracker.stack.push({ kind: "quote" });
      rest = q.rest;
      continue;
    }
    if (RULE_RE.test(rest)) break;
    const item = matchListItemStart(rest);
    if (item) {
      tracker.stack.push({ kind: "list_item", indent: item.contentIndent });
      rest = item.rest;
      continue;
    }
    break;
  }
  const fence = matchFenceOpen(rest);
  if (fence) tracker.openFence = fence;
}

/** Checks whether a future non-blank line continues a tracker's active stack (used for blank-line lookahead). */
function lineContinuesTracker(tracker: ContainerFenceTracker, lineRest: string): boolean {
  let rest = lineRest;
  for (const frame of tracker.stack) {
    if (frame.kind === "quote") {
      const q = stripOneBlockquoteMarker(rest);
      if (!q) return false;
      rest = q.rest;
    } else {
      const s = stripContainerIndent(rest, frame.indent);
      if (!s.matched) return false;
      rest = s.rest;
    }
  }
  return true;
}

/**
 * Splits blockquote lines into bounded chunks (~MAX_QUOTE_CHUNK_LINES) without EVER slicing
 * in the middle of an open fenced code block inside the blockquote.
 */
function splitBlockquoteSafely(quoteLines: readonly string[]): { chunks: string[]; openFenceAtEnd: boolean } {
  // Compute whether a fenced code block is open after each line inside the blockquote.
  const openAfterLine: boolean[] = new Array(quoteLines.length).fill(false);
  const tracker: ContainerFenceTracker = { stack: [], openFence: null };
  for (let i = 0; i < quoteLines.length; i++) {
    advanceTracker(tracker, quoteLines[i]!);
    openAfterLine[i] = tracker.openFence !== null;
  }
  const openFenceAtEnd = openAfterLine[quoteLines.length - 1] ?? false;

  if (quoteLines.length <= MAX_QUOTE_CHUNK_LINES) {
    return { chunks: [quoteLines.join("\n")], openFenceAtEnd };
  }

  const chunks: string[] = [];
  let start = 0;
  while (start < quoteLines.length) {
    let end = Math.min(quoteLines.length, start + MAX_QUOTE_CHUNK_LINES);
    // Never cut while a fenced code block is still open inside the blockquote.
    while (end < quoteLines.length && openAfterLine[end - 1]) {
      end++;
    }
    chunks.push(quoteLines.slice(start, end).join("\n"));
    start = end;
  }
  return { chunks, openFenceAtEnd };
}

/**
 * Prefix-stable paragraph chunker: only cuts once a paragraph crosses `MAX_PARAGRAPH_CHARS`
 * or `MAX_PARAGRAPH_LINES`, choosing the split strictly inside the leading prefix so earlier
 * chunks never shift as later tokens stream in.
 */
function splitLongParagraph(raw: string): string[] {
  const lines = raw.split("\n");
  if (raw.length <= MAX_PARAGRAPH_CHARS && lines.length <= MAX_PARAGRAPH_LINES) {
    return [raw];
  }
  // First split by line cap if there are many explicit line breaks.
  if (lines.length > MAX_PARAGRAPH_LINES) {
    const out: string[] = [];
    for (let i = 0; i < lines.length; i += MAX_PARAGRAPH_LINES) {
      const slice = lines.slice(i, i + MAX_PARAGRAPH_LINES).join("\n");
      out.push(...splitLongParagraph(slice));
    }
    return out;
  }

  const chunks: string[] = [];
  let rest = raw;
  while (rest.length > MAX_PARAGRAPH_CHARS) {
    const window = rest.slice(0, MAX_PARAGRAPH_CHARS);
    // Prefer a sentence boundary in the back half of the window.
    let cut = -1;
    const minSentence = Math.floor(MAX_PARAGRAPH_CHARS * 0.5);
    for (let i = window.length - 1; i >= minSentence; i--) {
      const ch = window[i]!;
      const prev = window[i - 1] ?? "";
      if ((ch === " " || ch === "\n") && (prev === "." || prev === "!" || prev === "?")) {
        cut = i;
        break;
      }
    }
    if (cut < 0) {
      // Fall back to last whitespace in the back half of the window.
      for (let i = window.length - 1; i >= minSentence; i--) {
        if (window[i] === " " || window[i] === "\n") {
          cut = i;
          break;
        }
      }
    }
    if (cut <= 0) cut = MAX_PARAGRAPH_CHARS;
    const head = rest.slice(0, cut).trimEnd();
    if (head) chunks.push(head);
    rest = rest.slice(cut).replace(/^[ \t]+/, "");
    if (!rest) break;
  }
  if (rest) chunks.push(rest);
  return chunks;
}

const SETTLED_SPLIT_CACHE_MAX = 600;
const settledSplitCache = new Map<string, readonly FeedMarkdownChunk[]>();

export function clearFeedBlockCache(): void {
  settledSplitCache.clear();
}

/**
 * Splits a Markdown string into bounded, prefix-stable `FeedMarkdownChunk`s.
 *
 * Invariant: for any growing prefix `S` of final text `F`, every chunk in `S` except
 * possibly the trailing open chunk has the exact same `(index, kind, markdown)` as in `F`.
 * When streaming ends (`streaming: true -> false`), no chunk changes its index or markdown.
 */
export function splitMarkdownIntoFeedBlocks(
  source: string,
  streaming: boolean,
): readonly FeedMarkdownChunk[] {
  if (!source || !source.trim()) return [];
  if (!streaming) {
    const cached = settledSplitCache.get(source);
    if (cached) return cached;
  }

  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const rawChunks: {
    kind: MarkdownBlockKind;
    markdown: string;
    openFence?: boolean;
    continuedFromPrev?: boolean;
    continuedBelow?: boolean;
  }[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index++;
      continue;
    }

    // 1. CommonMark fenced code block (0..3 spaces indent, backticks/tildes, info strings with spaces, longer fences).
    const fence = matchFenceOpen(line);
    if (fence) {
      const openerLine = line;
      const closingLine = `${" ".repeat(fence.indent)}${fence.marker}`;
      const bodyLines: string[] = [];
      index++;
      let closed = false;
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (isFenceClose(candidate, fence)) {
          closed = true;
          index++;
          break;
        }
        bodyLines.push(candidate);
        index++;
      }
      // For an unclosed fence whose trailing `\n` lands right after a full chunk boundary
      // (`length % MAX_CODE_CHUNK_LINES === 1` with terminal `""`), drop that terminal `""`
      // so we don't emit a phantom empty continuation chunk before line 23 starts, while
      // closing the rendered fence markdown with `openFence: true` kept for streaming.
      let closedForRender = closed;
      if (
        !closed &&
        bodyLines.length > MAX_CODE_CHUNK_LINES &&
        bodyLines.length % MAX_CODE_CHUNK_LINES === 1 &&
        bodyLines[bodyLines.length - 1] === ""
      ) {
        bodyLines.pop();
        closedForRender = true;
      }
      if (bodyLines.length <= MAX_CODE_CHUNK_LINES) {
        const body = bodyLines.length > 0 ? `\n${bodyLines.join("\n")}` : "";
        const md = closedForRender ? `${openerLine}${body}\n${closingLine}` : `${openerLine}${body}`;
        rawChunks.push({ kind: "code", markdown: md, openFence: !closed });
      } else {
        for (let start = 0; start < bodyLines.length; start += MAX_CODE_CHUNK_LINES) {
          const slice = bodyLines.slice(start, start + MAX_CODE_CHUNK_LINES);
          const isLastSlice = start + MAX_CODE_CHUNK_LINES >= bodyLines.length;
          const isOpen = !closed && isLastSlice;
          const md = !closedForRender && isLastSlice
            ? `${openerLine}\n${slice.join("\n")}`
            : `${openerLine}\n${slice.join("\n")}\n${closingLine}`;
          rawChunks.push({
            kind: "code",
            markdown: md,
            openFence: isOpen,
            ...(start > 0 ? { continuedFromPrev: true } : {}),
            ...(!isLastSlice ? { continuedBelow: true } : {}),
          });
        }
      }
      continue;
    }

    // 2. GFM table (split into <= MAX_TABLE_CHUNK_ROWS chunks, repeating header only once the first header scrolls off-screen).
    if (isTableStart(lines, index)) {
      const headerLine = lines[index]!;
      const sepLine = lines[index + 1]!;
      index += 2;
      const dataLines: string[] = [];
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (
          !candidate.trim() ||
          !candidate.includes("|") ||
          matchFenceOpen(candidate) !== null ||
          HEADING_RE.test(candidate) ||
          QUOTE_RE.test(candidate)
        ) {
          break;
        }
        dataLines.push(candidate);
        index++;
      }
      if (dataLines.length <= MAX_TABLE_CHUNK_ROWS) {
        const body = dataLines.length ? `\n${dataLines.join("\n")}` : "";
        rawChunks.push({ kind: "table", markdown: `${headerLine}\n${sepLine}${body}` });
      } else {
        for (let start = 0; start < dataLines.length; start += MAX_TABLE_CHUNK_ROWS) {
          const slice = dataLines.slice(start, start + MAX_TABLE_CHUNK_ROWS);
          const isLastSlice = start + MAX_TABLE_CHUNK_ROWS >= dataLines.length;
          rawChunks.push({
            kind: "table",
            markdown: `${headerLine}\n${sepLine}\n${slice.join("\n")}`,
            ...(start > 0 ? { continuedFromPrev: true } : {}),
            ...(!isLastSlice ? { continuedBelow: true } : {}),
          });
        }
      }
      continue;
    }

    // 3. Thematic break.
    if (RULE_RE.test(line)) {
      rawChunks.push({ kind: "rule", markdown: line.trim() });
      index++;
      continue;
    }

    // 4. Heading.
    if (HEADING_RE.test(line)) {
      rawChunks.push({ kind: "heading", markdown: line.trim() });
      index++;
      continue;
    }

    // 5. Standalone image.
    if (STANDALONE_IMAGE_RE.test(line)) {
      rawChunks.push({ kind: "image", markdown: line.trim() });
      index++;
      continue;
    }

    // 6. Blockquote (container-aware: never splits mid-fence inside a blockquote).
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && QUOTE_RE.test(lines[index]!)) {
        quoteLines.push(lines[index]!);
        index++;
      }
      const { chunks: quoteChunks, openFenceAtEnd } = splitBlockquoteSafely(quoteLines);
      quoteChunks.forEach((chunkMd, chunkIdx) => {
        const isLastSlice = chunkIdx === quoteChunks.length - 1;
        rawChunks.push({
          kind: "quote",
          markdown: chunkMd,
          ...(isLastSlice && openFenceAtEnd ? { openFence: true } : {}),
          ...(chunkIdx > 0 ? { continuedFromPrev: true } : {}),
          ...(!isLastSlice ? { continuedBelow: true } : {}),
        });
      });
      continue;
    }

    // 7. Ordered / unordered list (container-aware: tracks fences & blank lines inside list items).
    const firstListItem = matchListItemStart(line);
    if (firstListItem) {
      const isOrdered = firstListItem.ordered;
      const itemGroups: string[][] = [[line]];
      let itemIndent = firstListItem.contentIndent;
      let tracker = createTrackerFromRest(firstListItem.rest);
      index++;

      while (index < lines.length) {
        const current = lines[index]!;

        if (!current.trim()) {
          // Blank line: keep inside current item if a fence is open or next non-blank line is indented into this item.
          let nextNonBlank = index + 1;
          while (nextNonBlank < lines.length && !lines[nextNonBlank]!.trim()) nextNonBlank++;
          if (nextNonBlank >= lines.length) {
            if (tracker.openFence !== null) {
              itemGroups[itemGroups.length - 1]!.push(current);
              index++;
              continue;
            }
            break;
          }
          const nextLine = lines[nextNonBlank]!;
          const strippedNext = stripContainerIndent(nextLine, itemIndent);
          if (strippedNext.matched) {
            if (tracker.openFence === null || lineContinuesTracker(tracker, strippedNext.rest)) {
              itemGroups[itemGroups.length - 1]!.push(current);
              index++;
              continue;
            }
          }
          break;
        }

        // Check if `current` belongs to the active list item via indentation.
        const stripped = stripContainerIndent(current, itemIndent);
        if (stripped.matched) {
          itemGroups[itemGroups.length - 1]!.push(current);
          advanceTracker(tracker, stripped.rest);
          index++;
          continue;
        }

        // Indentation dropped below `itemIndent` -> active item (and any open fence inside it) ends.
        if (!RULE_RE.test(current)) {
          const sibling = matchListItemStart(current);
          if (sibling && sibling.ordered === isOrdered) {
            itemGroups.push([current]);
            itemIndent = sibling.contentIndent;
            tracker = createTrackerFromRest(sibling.rest);
            index++;
            continue;
          }
        }
        break;
      }

      const listOpenFence = tracker.openFence !== null;
      for (let start = 0; start < itemGroups.length; start += MAX_LIST_CHUNK_ITEMS) {
        const slice = itemGroups
          .slice(start, start + MAX_LIST_CHUNK_ITEMS)
          .map((g) => g.join("\n"))
          .join("\n");
        const isLastSlice = start + MAX_LIST_CHUNK_ITEMS >= itemGroups.length;
        rawChunks.push({
          kind: "list",
          markdown: slice,
          ...(isLastSlice && listOpenFence ? { openFence: true } : {}),
          ...(start > 0 ? { continuedFromPrev: true } : {}),
          ...(!isLastSlice ? { continuedBelow: true } : {}),
        });
      }
      continue;
    }

    // 8. Paragraph (split into prefix-stable chunks if very long).
    const paraLines: string[] = [];
    while (index < lines.length && lines[index]!.trim() && (paraLines.length === 0 || !canInterruptParagraph(lines, index))) {
      paraLines.push(lines[index]!);
      index++;
    }
    const paraText = paraLines.join("\n");
    const paraParts = splitLongParagraph(paraText);
    paraParts.forEach((part, partIdx) => {
      rawChunks.push({
        kind: "paragraph",
        markdown: part,
        ...(partIdx > 0 ? { continuedFromPrev: true } : {}),
        ...(partIdx < paraParts.length - 1 ? { continuedBelow: true } : {}),
      });
    });
  }

  const endsWithBlankLine = /\n[ \t]*\n[ \t]*$/.test(normalized);
  const lastRaw = rawChunks[rawChunks.length - 1];
  const lastSettled = !streaming || (endsWithBlankLine && !lastRaw?.openFence);

  const result: FeedMarkdownChunk[] = rawChunks.map((chunk, chunkIdx) => ({
    index: chunkIdx,
    kind: chunk.kind,
    markdown: chunk.markdown,
    settled: chunkIdx < rawChunks.length - 1 ? true : lastSettled,
    ...(chunk.continuedFromPrev ? { continuedFromPrev: true } : {}),
    ...(chunk.continuedBelow ? { continuedBelow: true } : {}),
  }));

  if (!streaming && source.length <= 24_000) {
    if (settledSplitCache.size >= SETTLED_SPLIT_CACHE_MAX) {
      const oldest = settledSplitCache.keys().next().value;
      if (oldest !== undefined) settledSplitCache.delete(oldest);
    }
    settledSplitCache.set(source, result);
  }
  return result;
}

/* ------------------------------------------------------------------------ */
/* Committed streaming snapshot (zero re-renders within a growing block)    */
/* ------------------------------------------------------------------------ */

export interface LiveCommittedPart {
  readonly partIndex: number;
  readonly block: MessageBlock;
  readonly attachments?: readonly Extract<MessagePart, { kind: "attachment" }>["attachment"][];
}

export interface LiveCommittedTextBlock {
  readonly partIndex: number;
  readonly chunkIndex: number;
  readonly kind: MarkdownBlockKind;
  readonly markdown: string;
  readonly continuedFromPrev?: boolean;
  readonly continuedBelow?: boolean;
}

export interface LiveTailDescriptor {
  readonly partIndex: number;
  readonly chunkIndex: number;
  readonly blockKind: MarkdownBlockKind | "typing";
  readonly continuedFromPrev?: boolean;
}

export interface LiveCommittedLayout {
  readonly messageId: MessageId;
  /** Non-text parts (tools, ui, etc.) and finished markdown chunks, in canonical part order. */
  readonly items: readonly (
    | { readonly kind: "part"; readonly part: LiveCommittedPart }
    | { readonly kind: "text_chunk"; readonly chunk: LiveCommittedTextBlock }
  )[];
  /** The single trailing growing block (or typing dots before first token). */
  readonly tail?: LiveTailDescriptor;
  /** Running commands caption when live text is present alongside active commands. */
  readonly runningCommandCount: number;
  /** Cheap structural signature for Object.is stability in useSyncExternalStore. */
  readonly signature: string;
}

/**
 * Extracts the settled prefix + trailing live-tail coordinates of an active `LiveStream`.
 * Two calls during the same growing block produce the exact same `signature`, letting
 * `ChatConversation` skip re-rendering on every streamed token inside that block.
 */
export function computeLiveCommittedLayout(
  stream: LiveStream,
  uis?: readonly ChatUi[],
): LiveCommittedLayout {
  const mergedUis = stream.uis?.length && uis?.length ? [...uis, ...stream.uis] : (stream.uis ?? uis);
  const parts = liveParts(
    {
      text: stream.text,
      tools: stream.tools,
      ...(stream.order?.length ? { order: stream.order } : {}),
      ...(stream.uis?.length ? { uis: stream.uis } : {}),
    },
    mergedUis ? { uis: mergedUis } : undefined,
  );
  const messageId = stream.messageId as MessageId;
  const blocks = groupMessageParts(`msg:${messageId}`, parts, { messageId, live: true });

  const items: LiveCommittedLayout["items"][number][] = [];
  let tail: LiveTailDescriptor | undefined;
  const sigParts: string[] = [messageId];

  const pendingAttachments: Extract<MessagePart, { kind: "attachment" }>["attachment"][] = [];
  const flushAttachments = (partIndex: number) => {
    if (!pendingAttachments.length) return;
    const batch = pendingAttachments.splice(0, pendingAttachments.length);
    items.push({
      kind: "part",
      part: { partIndex, block: { kind: "part", part: { kind: "attachment", attachment: batch[0]! } }, attachments: batch },
    });
    sigParts.push(`att:${partIndex}:${batch.length}`);
  };

  blocks.forEach((block, blockIndex) => {
    if (block.kind === "part" && block.part.kind === "attachment") {
      pendingAttachments.push(block.part.attachment);
      return;
    }
    flushAttachments(blockIndex);
    const isLastBlock = blockIndex === blocks.length - 1;
    if (block.kind === "part" && block.part.kind === "text") {
      const chunks = splitMarkdownIntoFeedBlocks(block.part.markdown, isLastBlock);
      for (const chunk of chunks) {
        if (chunk.settled) {
          items.push({
            kind: "text_chunk",
            chunk: {
              partIndex: blockIndex,
              chunkIndex: chunk.index,
              kind: chunk.kind,
              markdown: chunk.markdown,
              ...(chunk.continuedFromPrev ? { continuedFromPrev: true } : {}),
              ...(chunk.continuedBelow ? { continuedBelow: true } : {}),
            },
          });
          sigParts.push(
            `t:${blockIndex}:${chunk.index}:${chunk.kind}:${chunk.markdown.length}:${chunk.continuedBelow ? 1 : 0}`,
          );
        } else {
          tail = {
            partIndex: blockIndex,
            chunkIndex: chunk.index,
            blockKind: chunk.kind,
            ...(chunk.continuedFromPrev ? { continuedFromPrev: true } : {}),
          };
          sigParts.push(`live:${blockIndex}:${chunk.index}:${chunk.kind}:${chunk.continuedFromPrev ? 1 : 0}`);
        }
      }
      return;
    }
    items.push({ kind: "part", part: { partIndex: blockIndex, block } });
    if (block.kind === "tools") {
      const toolSig = block.group.calls.map((c) => `${c.id}:${c.status}:${c.finishedAt ?? ""}`).join(",");
      sigParts.push(`tools:${blockIndex}:${toolSig}`);
    } else {
      sigParts.push(`part:${blockIndex}:${block.part.kind}`);
    }
  });
  flushAttachments(blocks.length);

  const activeCommands = runningCommands(stream.tools.map((t) => t.call)).length;
  const hasText = parts.some((p) => p.kind === "text");
  const runningCommandCount = activeCommands > 0 && hasText ? activeCommands : 0;
  if (runningCommandCount > 0) sigParts.push(`cmds:${runningCommandCount}`);

  if (items.length === 0 && !tail) {
    tail = { partIndex: 0, chunkIndex: 0, blockKind: "typing" };
    sigParts.push("typing");
  }

  return {
    messageId,
    items,
    ...(tail ? { tail } : {}),
    runningCommandCount,
    signature: sigParts.join("|"),
  };
}

/** Extracts the live tail markdown for `(partIndex, chunkIndex)` inside `LiveTailRow`. */
export function extractLiveTailChunk(
  stream: LiveStream,
  partIndex: number,
  chunkIndex: number,
  uis?: readonly ChatUi[],
): { kind: MarkdownBlockKind; markdown: string } | null {
  const mergedUis = stream.uis?.length && uis?.length ? [...uis, ...stream.uis] : (stream.uis ?? uis);
  const parts = liveParts(
    {
      text: stream.text,
      tools: stream.tools,
      ...(stream.order?.length ? { order: stream.order } : {}),
      ...(stream.uis?.length ? { uis: stream.uis } : {}),
    },
    mergedUis ? { uis: mergedUis } : undefined,
  );
  const messageId = stream.messageId as MessageId;
  const blocks = groupMessageParts(`msg:${messageId}`, parts, { messageId, live: true });
  const block = blocks[partIndex];
  if (!block || block.kind !== "part" || block.part.kind !== "text") return null;
  const chunks = splitMarkdownIntoFeedBlocks(block.part.markdown, true);
  const found = chunks[chunkIndex];
  if (!found) return null;
  return { kind: found.kind, markdown: found.markdown };
}

/* ------------------------------------------------------------------------ */
/* Canonical stable keys & full transcript row expansion                    */
/* ------------------------------------------------------------------------ */

export const assistantBlockKey = (messageId: string, partIndex: number, chunkIndex: number) =>
  `msg:${messageId}:p${partIndex}:b${chunkIndex}`;

export const assistantPartKey = (messageId: string, partIndex: number, tag: string) =>
  `msg:${messageId}:p${partIndex}:${tag}`;

export const assistantFooterKey = (messageId: string) => `msg:${messageId}:footer`;

/**
 * Expands `timeline()` rows (+ outbox & pending secrets) into bounded `LegendList` rows:
 * - Assistant messages and active live streams expand into per-block rows with stable keys
 *   shared identically between streaming and settled states (`msg:<id>:p<part>:b<chunk>`).
 * - Non-assistant rows (owner messages, standalone tool groups, handoffs, etc.) pass through unchanged.
 */
export function expandTranscriptRows(
  items: readonly TranscriptItem[],
  options: {
    readonly lastAssistantMessageId?: MessageId;
    readonly liveLayout?: LiveCommittedLayout;
    readonly uis?: readonly ChatUi[];
  } = {},
): FeedRow[] {
  const out: FeedRow[] = [];

  for (const item of items) {
    // 1. Settled assistant message -> per-block rows + optional footer row.
    if (item.kind === "message" && item.message.authorType === "agent") {
      const messageId = item.message.id;
      const copyBody = plainText(item.parts) || item.message.content;
      const meta: AssistantMessageMeta = {
        messageId,
        message: item.message,
        ...(item.usage ? { run: item.usage.run, usage: item.usage } : {}),
        copyBody,
        cutShort: item.cutShort,
      };
      const isLastAssistant = options.lastAssistantMessageId === messageId;
      const hasFooter = Boolean(
        item.cutShort || (isLastAssistant && (copyBody || item.usage || item.message.createdAt)),
      );

      const messageRows: FeedRow[] = [];
      const pendingAttachments: Extract<MessagePart, { kind: "attachment" }>["attachment"][] = [];
      const flushAttachments = (partIndex: number) => {
        if (!pendingAttachments.length) return;
        const batch = pendingAttachments.splice(0, pendingAttachments.length);
        messageRows.push({
          kind: "assistant_part",
          key: assistantPartKey(messageId, partIndex, "att"),
          messageId,
          partIndex,
          block: { kind: "part", part: { kind: "attachment", attachment: batch[0]! } },
          attachments: batch,
          sameMessageBelow: true,
          meta,
        });
      };

      item.blocks.forEach((block, blockIndex) => {
        if (block.kind === "part" && block.part.kind === "attachment") {
          pendingAttachments.push(block.part.attachment);
          return;
        }
        flushAttachments(blockIndex);
        if (block.kind === "part" && block.part.kind === "text") {
          const chunks = splitMarkdownIntoFeedBlocks(block.part.markdown, false);
          for (const chunk of chunks) {
            messageRows.push({
              kind: "assistant_block",
              key: assistantBlockKey(messageId, blockIndex, chunk.index),
              messageId,
              partIndex: blockIndex,
              chunkIndex: chunk.index,
              blockKind: chunk.kind,
              markdown: chunk.markdown,
              sameMessageBelow: true,
              ...(chunk.continuedFromPrev ? { continuedFromPrev: true } : {}),
              ...(chunk.continuedBelow ? { continuedBelow: true } : {}),
              meta,
            });
          }
          return;
        }
        const tag = block.kind === "tools" ? "tools" : block.part.kind;
        messageRows.push({
          kind: "assistant_part",
          key: assistantPartKey(messageId, blockIndex, tag),
          messageId,
          partIndex: blockIndex,
          block,
          sameMessageBelow: true,
          meta,
        });
      });
      flushAttachments(item.blocks.length);

      // Set `sameMessageBelow = false` on the final content row when no footer follows.
      if (messageRows.length > 0 && !hasFooter) {
        const last = messageRows[messageRows.length - 1]!;
        if (last.kind === "assistant_block" || last.kind === "assistant_part") {
          messageRows[messageRows.length - 1] = { ...last, sameMessageBelow: false };
        }
      }
      out.push(...messageRows);

      if (hasFooter) {
        out.push({
          kind: "assistant_footer",
          key: assistantFooterKey(messageId),
          messageId,
          isLastAssistant,
          meta,
        });
      }
      continue;
    }

    // 2. Live streaming assistant reply -> committed native blocks + single leaf live_tail row.
    if (item.kind === "live") {
      const messageId = item.stream.messageId;
      const layout = options.liveLayout && options.liveLayout.messageId === messageId
        ? options.liveLayout
        : undefined;
      const meta: AssistantMessageMeta = {
        messageId,
        copyBody: "",
      };

      if (layout) {
        const total = layout.items.length + (layout.tail ? 1 : 0);
        layout.items.forEach((entry, idx) => {
          const sameMessageBelow = idx < total - 1;
          if (entry.kind === "text_chunk") {
            out.push({
              kind: "assistant_block",
              key: assistantBlockKey(messageId, entry.chunk.partIndex, entry.chunk.chunkIndex),
              messageId,
              partIndex: entry.chunk.partIndex,
              chunkIndex: entry.chunk.chunkIndex,
              blockKind: entry.chunk.kind,
              markdown: entry.chunk.markdown,
              sameMessageBelow,
              ...(entry.chunk.continuedFromPrev ? { continuedFromPrev: true } : {}),
              ...(entry.chunk.continuedBelow ? { continuedBelow: true } : {}),
              meta,
            });
          } else {
            const tag = entry.part.attachments
              ? "att"
              : entry.part.block.kind === "tools"
                ? "tools"
                : entry.part.block.part.kind;
            out.push({
              kind: "assistant_part",
              key: assistantPartKey(messageId, entry.part.partIndex, tag),
              messageId,
              partIndex: entry.part.partIndex,
              block: entry.part.block,
              ...(entry.part.attachments ? { attachments: entry.part.attachments } : {}),
              sameMessageBelow,
              meta,
            });
          }
        });
        if (layout.tail) {
          out.push({
            kind: "live_tail",
            key:
              layout.tail.blockKind === "typing"
                ? `msg:${messageId}:typing`
                : assistantBlockKey(messageId, layout.tail.partIndex, layout.tail.chunkIndex),
            threadId: item.stream.threadId,
            messageId,
            partIndex: layout.tail.partIndex,
            chunkIndex: layout.tail.chunkIndex,
            blockKind: layout.tail.blockKind,
            // Match the settled last block's gap (above ActiveRunBar while streaming, above AssistantFooterRow when settled)
            // so the trailing block's height changes by 0 px when the stream ends.
            sameMessageBelow: layout.tail.blockKind !== "typing",
            ...(layout.tail.continuedFromPrev ? { continuedFromPrev: true } : {}),
            uis: options.uis,
            ...(layout.runningCommandCount > 0 ? { runningCommandCount: layout.runningCommandCount } : {}),
          });
        } else if (layout.runningCommandCount > 0) {
          out.push({
            kind: "live_tail",
            key: `msg:${messageId}:cmds`,
            threadId: item.stream.threadId,
            messageId,
            partIndex: -1,
            chunkIndex: -1,
            blockKind: "paragraph",
            sameMessageBelow: false,
            runningCommandCount: layout.runningCommandCount,
          });
        }
      } else {
        out.push({
          kind: "live_tail",
          key: `msg:${messageId}:typing`,
          threadId: item.stream.threadId,
          messageId,
          partIndex: 0,
          chunkIndex: 0,
          blockKind: "typing",
          sameMessageBelow: false,
          uis: options.uis,
        });
      }
      continue;
    }

    // 3. Every other row kind passes through with its original key & messageId (if any).
    const messageId =
      item.kind === "message"
        ? item.message.id
        : item.kind === "unsent"
          ? item.entry.id
          : undefined;
    out.push({ kind: "timeline", key: item.key, ...(messageId ? { messageId } : {}), item });
  }

  return out;
}

/** Matches any expanded row belonging to `messageId` (for jump-to-message, search hits, anchoring). */
export function feedRowMatchesMessageId(row: FeedRow, messageId: string): boolean {
  if (row.messageId === messageId) return true;
  if (row.kind === "timeline") {
    const item = row.item;
    if (item.kind === "tools" && item.group.anchorIds.includes(messageId as MessageId)) return true;
    if (item.kind === "event" && item.messageId === messageId) return true;
  }
  return false;
}
