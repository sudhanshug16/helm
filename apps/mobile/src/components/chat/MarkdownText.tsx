import { Fragment, memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert, Dimensions, Image, Linking, Modal, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { router, type Href } from "expo-router";
import { File, Paths } from "expo-file-system";
import {
  analyzeNativeMarkdown,
  classifyMarkdownImage,
  detectSpoofedLink,
  fetchSafeExternalImageBytes,
  isFenceClose,
  matchFenceOpen,
  MAX_EXTERNAL_IMAGE_BYTES,
  parseChatDebugUri,
  parseHubJoinLink,
  resolveSpoofedLinkForTap,
  safeLinkUrl,
  stripBidiControls,
  stripFenceIndent,
  type ExternalMarkdownImage,
  type FenceOpen,
  type MarkdownImageDecision,
  type PreparedNativeMarkdown,
  type SpoofedLinkInfo,
  type SupportedImageFormat,
  type TooLargeMarkdownImage,
} from "@helm/protocol";
import { copyText } from "../../lib/clipboard";
import { fetchWithoutRedirects } from "../../lib/fetch-without-redirects";
import { pod } from "../../lib/helm";
import { fontWeight, monoFont, radius, typeScale, useThemeColors, type ThemeColors } from "../../lib/theme";

export {
  classifyMarkdownImage,
  detectSpoofedLink,
  fetchSafeExternalImageBytes,
  resolveSpoofedLinkForTap,
  safeLinkUrl,
  stripBidiControls,
  type ExternalMarkdownImage,
  type MarkdownImageDecision,
  type PreparedNativeMarkdown,
  type SpoofedLinkInfo,
  type TooLargeMarkdownImage,
};

/* ------------------------------------------------------------------------ */
/* Pure GFM parser (tables, task lists, strikethrough, images, helm://)     */
/* ------------------------------------------------------------------------ */

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "strike"; children: InlineNode[] }
  | { type: "code"; text: string }
  /** `url` is `null` when the target uses a disallowed scheme (rendered as plain text). */
  | { type: "link"; url: string | null; children: InlineNode[] }
  /** `src` is `null` when the target uses a disallowed scheme (rendered as alt text). */
  | { type: "image"; src: string | null; alt: string };

export interface MarkdownListItem {
  text: string;
  /** Set for GFM task list items (`- [x]`, `- [ ]`). */
  checked?: boolean;
}

export type TableAlign = "left" | "center" | "right";

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "code"; lang?: string; code: string; /** Fence not closed yet (streaming). */ open?: boolean }
  | { type: "quote"; text: string }
  | { type: "list"; ordered: boolean; start: number; items: MarkdownListItem[] }
  | { type: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { type: "image"; src: string | null; alt: string }
  | { type: "rule" };

/** Lightweight parse counter used by tests/benchmarks to prove zero re-parsing of history during streaming. */
export const markdownParseStats = {
  blocks: 0,
  inline: 0,
  reset() {
    this.blocks = 0;
    this.inline = 0;
  },
};

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const TASK_PREFIX = /^\[([ xX])\]\s+(.*)$/;
const CONTINUATION = /^\s{2,}\S/;
const STANDALONE_IMAGE = /^\s*!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\s*$/;

const TABLE_SEP_CELL = /^:?-+:?$/;

/** Split a GFM table row into trimmed cells, respecting `\|` escapes and inline `` `code` `` spans. */
function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|" && !inCode) {
      current += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  if (!line.includes("|") && !line.includes("-")) return null;
  const cells = splitTableCells(line);
  if (!cells.length) return null;
  const aligns: TableAlign[] = [];
  for (const raw of cells) {
    const cell = raw.replace(/\s+/g, "");
    if (!cell || !TABLE_SEP_CELL.test(cell) || !cell.includes("-")) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

function startsTable(lines: readonly string[], index: number): TableAlign[] | null {
  if (index + 1 >= lines.length) return null;
  const header = lines[index]!;
  const sep = lines[index + 1]!;
  if (!header.includes("|") || !sep.includes("-")) return null;
  const aligns = parseTableSeparator(sep);
  if (!aligns) return null;
  const headers = splitTableCells(header);
  if (headers.length === 0 || (headers.length === 1 && !header.trim().includes("|"))) return null;
  return aligns;
}

const startsBlock = (lines: readonly string[], index: number) => {
  const line = lines[index]!;
  return (
    matchFenceOpen(line) !== null ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    BULLET.test(line) ||
    ORDERED.test(line) ||
    STANDALONE_IMAGE.test(line) ||
    startsTable(lines, index) !== null
  );
};

function parseListItem(raw: string, ordered: boolean): MarkdownListItem {
  if (!ordered) {
    const task = TASK_PREFIX.exec(raw);
    if (task) return { text: task[2]!, checked: task[1]!.toLowerCase() === "x" };
  }
  return { text: raw };
}

/** Splits GitHub-flavored Markdown into blocks: headings, tables, fenced code, quotes, lists/tasks, images, rules, and paragraphs. */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  markdownParseStats.blocks += 1;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) { index++; continue; }

    const fence = matchFenceOpen(line);
    if (fence) {
      const body: string[] = [];
      index++;
      let closed = false;
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (isFenceClose(candidate, fence)) {
          closed = true;
          index++;
          break;
        }
        body.push(stripFenceIndent(candidate, fence.indent));
        index++;
      }
      blocks.push({ type: "code", ...(fence.lang && { lang: fence.lang }), code: body.join("\n"), ...(!closed && { open: true }) });
      continue;
    }

    const tableAligns = startsTable(lines, index);
    if (tableAligns) {
      const headers = splitTableCells(lines[index]!);
      const colCount = Math.max(headers.length, tableAligns.length);
      const normHeaders = Array.from({ length: colCount }, (_, i) => headers[i] ?? "");
      const alignments: TableAlign[] = Array.from({ length: colCount }, (_, i) => tableAligns[i] ?? "left");
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (!candidate.trim() || !candidate.includes("|") || matchFenceOpen(candidate) !== null || HEADING.test(candidate) || QUOTE.test(candidate)) break;
        const cells = splitTableCells(candidate);
        rows.push(Array.from({ length: colCount }, (_, i) => cells[i] ?? ""));
        index++;
      }
      blocks.push({ type: "table", headers: normHeaders, alignments, rows });
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      index++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, text: heading[2]! });
      index++;
      continue;
    }

    const img = STANDALONE_IMAGE.exec(line);
    if (img) {
      blocks.push({ type: "image", alt: stripBidiControls(img[1]!).trim(), src: img[2]!.trim() });
      index++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!)) {
        body.push(QUOTE.exec(lines[index]!)![1]!);
        index++;
      }
      blocks.push({ type: "quote", text: body.join("\n") });
      continue;
    }

    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (bullet || ordered) {
      const isOrdered = !bullet;
      const pattern = isOrdered ? ORDERED : BULLET;
      const items: MarkdownListItem[] = [];
      const start = isOrdered ? Number(ordered![1]) : 1;
      while (index < lines.length) {
        const current = lines[index]!;
        const match = pattern.exec(current);
        if (match) {
          items.push(parseListItem(isOrdered ? match[2]! : match[1]!, isOrdered));
        } else if (items.length && CONTINUATION.test(current) && matchFenceOpen(current) === null) {
          items[items.length - 1]!.text += ` ${current.trim()}`;
        } else {
          break;
        }
        index++;
      }
      blocks.push({ type: "list", ordered: isOrdered, start, items });
      continue;
    }

    const body: string[] = [];
    while (index < lines.length && lines[index]!.trim() && (body.length === 0 || !startsBlock(lines, index))) {
      body.push(lines[index]!);
      index++;
    }
    blocks.push({ type: "paragraph", text: body.join("\n") });
  }
  return blocks;
}

/** Returns all configured pod / Hub base URLs owned by the user (for trusted attachment/file image auto-loading). */
export function getTrustedPodUrls(): string[] {
  const urls: string[] = [];
  const active = pod.getSnapshot().url;
  if (active) urls.push(active);
  for (const saved of pod.getPods()) {
    if (saved.url && !urls.includes(saved.url)) urls.push(saved.url);
  }
  return urls;
}

/**
 * Returns an auto-loadable image source ONLY when trusted:
 * - `data:image/*` within 2 MB and 4,096 px
 * - own pod/Hub attachments or files (`/api/attachments/*`, `/api/files/*`, or matching paired pod/Hub origin)
 * Arbitrary remote `http(s)://` and LAN/phone addresses return `null` so they never auto-load.
 */
export function safeImageUrl(url: string, trustedPodUrls?: readonly string[]): string | null {
  const decision = classifyMarkdownImage(url, trustedPodUrls ?? getTrustedPodUrls());
  return decision.kind === "inline" ? decision.src : null;
}

const ESCAPABLE = /[\\`*_~[\]()#>!+.-]/;
const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);
const isWord = (char: string | undefined) => char !== undefined && /[A-Za-z0-9]/.test(char);

function findItalicEnd(text: string, from: number, marker: string): number {
  for (let index = from; index < text.length; index++) {
    const char = text[index];
    if (char === "`") {
      const close = text.indexOf("`", index + 1);
      if (close !== -1) { index = close; continue; }
    }
    if (char !== marker) continue;
    if (text[index + 1] === marker) { index++; continue; }
    if (isSpace(text[index - 1])) continue;
    if (marker === "_" && isWord(text[index + 1])) continue;
    return index;
  }
  return -1;
}

/** Parses inline `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, `![alt](src)`, `[text](url)`, and bare links (`https://`, `helm://`, `slack://`). */
export function parseInline(text: string): InlineNode[] {
  markdownParseStats.inline += 1;
  return parseInlineInner(stripBidiControls(text));
}

function parseInlineInner(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) nodes.push({ type: "text", text: buffer });
    buffer = "";
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (char === "\\" && next !== undefined && ESCAPABLE.test(next)) {
      buffer += next;
      index += 2;
      continue;
    }
    if (char === "`") {
      const close = text.indexOf("`", index + 1);
      if (close > index + 1) {
        flush();
        nodes.push({ type: "code", text: text.slice(index + 1, close) });
        index = close + 1;
        continue;
      }
    }
    if (char === "~" && next === "~") {
      const close = text.indexOf("~~", index + 2);
      if (close > index + 2 && !isSpace(text[index + 2]) && !isSpace(text[close - 1])) {
        flush();
        nodes.push({ type: "strike", children: parseInlineInner(text.slice(index + 2, close)) });
        index = close + 2;
        continue;
      }
    }
    if ((char === "*" || char === "_") && next === char) {
      const marker = char + char;
      const close = text.indexOf(marker, index + 2);
      if (close > index + 2 && !isSpace(text[index + 2]) && (char === "*" || !isWord(text[index - 1]))) {
        flush();
        nodes.push({ type: "bold", children: parseInlineInner(text.slice(index + 2, close)) });
        index = close + 2;
        continue;
      }
    }
    if ((char === "*" || char === "_") && next !== char && !isSpace(next) && (char === "*" || !isWord(text[index - 1]))) {
      const close = findItalicEnd(text, index + 1, char);
      if (close > index + 1) {
        flush();
        nodes.push({ type: "italic", children: parseInlineInner(text.slice(index + 1, close)) });
        index = close + 1;
        continue;
      }
    }
    if (char === "!" && next === "[") {
      const match = /^!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(text.slice(index));
      if (match) {
        flush();
        nodes.push({ type: "image", alt: match[1]!.trim(), src: safeImageUrl(match[2]!) });
        index += match[0].length;
        continue;
      }
    }
    if (char === "[") {
      const match = /^\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(text.slice(index));
      if (match) {
        flush();
        nodes.push({ type: "link", url: safeLinkUrl(match[2]!), children: parseInlineInner(match[1]!) });
        index += match[0].length;
        continue;
      }
    }
    if ((char === "h" || char === "H" || char === "s" || char === "S") && !isWord(text[index - 1])) {
      const match = /^(?:https?|helm|slack):\/\/[^\s<>()[\]]+/i.exec(text.slice(index));
      if (match) {
        const url = match[0].replace(/[.,;:!?'"]+$/, "");
        const safe = safeLinkUrl(url);
        if (safe) {
          flush();
          nodes.push({ type: "link", url: safe, children: [{ type: "text", text: url }] });
          index += url.length;
          continue;
        }
      }
    }
    buffer += char;
    index++;
  }
  flush();
  return nodes;
}

/* ------------------------------------------------------------------------ */
/* Bounded LRU parse cache (settled messages never re-parse on scroll/word) */
/* ------------------------------------------------------------------------ */

interface ParsedMarkdownDoc {
  blocks: MarkdownBlock[];
  inlines: Map<string, InlineNode[]>;
}

const MAX_CACHE_ENTRIES = 300;
const MAX_CACHE_TEXT_CHARS = 24_000;
const docCache = new Map<string, ParsedMarkdownDoc>();

function buildDoc(text: string): ParsedMarkdownDoc {
  const blocks = parseMarkdownBlocks(text);
  const inlines = new Map<string, InlineNode[]>();
  const cacheInline = (s: string) => {
    if (!inlines.has(s)) inlines.set(s, parseInline(s));
  };
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
      case "paragraph":
      case "quote":
        cacheInline(block.text);
        break;
      case "list":
        for (const item of block.items) cacheInline(item.text);
        break;
      case "table":
        for (const h of block.headers) cacheInline(h);
        for (const r of block.rows) for (const cell of r) cacheInline(cell);
        break;
    }
  }
  return { blocks, inlines };
}

function getParsedDoc(text: string, cached: boolean): ParsedMarkdownDoc {
  if (!cached || text.length > MAX_CACHE_TEXT_CHARS) return buildDoc(text);
  const hit = docCache.get(text);
  if (hit) {
    docCache.delete(text);
    docCache.set(text, hit);
    return hit;
  }
  const built = buildDoc(text);
  if (docCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = docCache.keys().next().value;
    if (oldest !== undefined) docCache.delete(oldest);
  }
  docCache.set(text, built);
  return built;
}

const MAX_REVEALED_MESSAGES = 120;
const revealedMessageImages = new Map<string, Set<string>>();

export function isExternalImageRevealed(messageId: string | undefined, url: string): boolean {
  if (!messageId) return false;
  return revealedMessageImages.get(messageId)?.has(url) ?? false;
}

export function revealExternalImageForMessage(messageId: string, url: string): void {
  let set = revealedMessageImages.get(messageId);
  if (!set) {
    if (revealedMessageImages.size >= MAX_REVEALED_MESSAGES) {
      const oldest = revealedMessageImages.keys().next().value;
      if (oldest !== undefined) revealedMessageImages.delete(oldest);
    }
    set = new Set();
    revealedMessageImages.set(messageId, set);
  }
  set.add(url);
}

export function clearMarkdownCache(): void {
  docCache.clear();
  revealedMessageImages.clear();
}

export function markdownCacheSize(): number {
  return docCache.size;
}

/* ------------------------------------------------------------------------ */
/* Incremental streaming splitter & incomplete-GFM stabilizer               */
/* ------------------------------------------------------------------------ */

const TABLE_INCOMPLETE_SEP = /^\s*\|?[\s:|-]+\s*$/;
const DANGLING_FENCE_PREFIX = /^\s{0,3}(?:`{1,2}|~{1,2})\s*$/;
const DANGLING_LIST_MARKER = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s*$/;

/**
 * Splits a streaming Markdown document into finished top-level blocks (`committed`)
 * and the single unfinished trailing block (`tail`).
 * Committed blocks cannot change as more characters arrive, so each is parsed once
 * and memoized forever during the stream.
 */
export function splitStreamingMarkdown(text: string): { committed: string[]; tail: string } {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n\n")) {
    return { committed: [], tail: normalized };
  }
  const lines = normalized.split("\n");
  const committed: string[] = [];
  let blockStart = 0;
  let openFence: FenceOpen | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (openFence !== null) {
      if (isFenceClose(line, openFence)) {
        openFence = null;
      }
      i++;
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      openFence = fence;
      i++;
      continue;
    }

    // Blank line outside a fence: check if there is already non-empty content after it.
    if (!line.trim()) {
      let nextNonEmpty = i + 1;
      while (nextNonEmpty < lines.length && !lines[nextNonEmpty]!.trim()) nextNonEmpty++;
      if (nextNonEmpty < lines.length) {
        const chunk = lines.slice(blockStart, i).join("\n").trim();
        if (chunk) {
          // Don't split a loose list mid-list if the next line continues the same list type.
          const firstChunkLine = lines[blockStart] ?? "";
          const nextLine = lines[nextNonEmpty]!;
          const chunkIsList = BULLET.test(firstChunkLine) || ORDERED.test(firstChunkLine);
          const nextContinuesList =
            chunkIsList &&
            (BULLET.test(nextLine) || ORDERED.test(nextLine) || CONTINUATION.test(nextLine));
          if (!nextContinuesList) {
            committed.push(chunk);
            blockStart = nextNonEmpty;
          }
        } else {
          blockStart = nextNonEmpty;
        }
        i = nextNonEmpty;
        continue;
      }
    }
    i++;
  }

  const tail = lines.slice(blockStart).join("\n");
  return { committed, tail };
}

function stabilizeInlineTail(line: string): string {
  // Never alter lines that are purely blank or whitespace.
  if (!line.trim()) return line;

  // Hide unfinished image syntax `![alt](partial...` or `![alt` at end of line.
  let out = line
    .replace(/!\[[^\]\n]*\]\([^)\n]*$/, "")
    .replace(/!\[[^\]\n]*$/, "");

  // Hide unfinished URL portion of `[label](partial-url` so links don't flash raw brackets+URL.
  out = out.replace(/\[([^\]\n]+)\]\([^)\n]*$/, "$1");

  // Strip a trailing dangling `[` with no label yet.
  out = out.replace(/\[\s*$/, "");

  // Check backtick parity (ignore escaped backticks).
  let backticks = 0;
  for (let idx = 0; idx < out.length; idx++) {
    if (out[idx] === "\\" && idx + 1 < out.length) {
      idx++;
      continue;
    }
    if (out[idx] === "`") backticks++;
  }
  if (backticks % 2 === 1) {
    if (out.endsWith("`")) {
      out = out.slice(0, -1);
    } else {
      out += "`";
    }
    return out;
  }

  // Strip dangling trailing formatting markers with no content after them (`**`, `*`, `~~`, `_`).
  out = out.replace(/(?:\*\*|~~|\*|_)\s*$/, (match) => (match.endsWith(" ") ? " " : ""));

  // Auto-close an unclosed `**bold` or `~~strike` span outside inline code so text doesn't jump when closing arrives.
  const withoutCode = out.replace(/`[^`]*`/g, "");
  const boldCount = (withoutCode.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    const lastBold = out.lastIndexOf("**");
    if (lastBold >= 0 && lastBold + 2 < out.length && !/\s/.test(out[lastBold + 2]!)) {
      out = out.trimEnd() + "**";
    }
  }
  const strikeCount = (withoutCode.match(/~~/g) ?? []).length;
  if (strikeCount % 2 === 1) {
    const lastStrike = out.lastIndexOf("~~");
    if (lastStrike >= 0 && lastStrike + 2 < out.length && !/\s/.test(out[lastStrike + 2]!)) {
      out = out.trimEnd() + "~~";
    }
  }

  return out;
}

/**
 * Normalizes an incomplete trailing Markdown block during streaming so partial tables,
 * code fences, list markers, links, and bold/code spans never flicker between raw text and formatted UI.
 */
export function stabilizeStreamingTail(tail: string): string {
  if (!tail.trim()) return "";
  const lines = tail.replace(/\r\n?/g, "\n").split("\n");

  // If the tail opens a fenced code block, leave the code verbatim (parser handles `open: true`).
  let openFence: FenceOpen | null = null;
  for (const line of lines) {
    if (!openFence) {
      const m = matchFenceOpen(line);
      if (m) openFence = m;
    } else if (isFenceClose(line, openFence)) {
      openFence = null;
    }
  }
  if (openFence !== null) return tail;

  // Drop a trailing incomplete fence opener (e.g. `` `` `` before the 3rd backtick arrives).
  while (lines.length > 0 && DANGLING_FENCE_PREFIX.test(lines[lines.length - 1]!)) {
    lines.pop();
  }
  if (lines.length === 0) return "";

  // Drop a trailing bare list marker (`-`, `*`, `1.`) before the item text starts.
  if (DANGLING_LIST_MARKER.test(lines[lines.length - 1]!)) {
    lines.pop();
    if (lines.length === 0) return "";
  }

  // Stabilize an incomplete GFM table header / separator before the separator row finishes streaming.
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx >= 0) {
    const firstLine = lines[firstNonEmptyIdx]!;
    const pipeCount = (firstLine.match(/\|/g) ?? []).length;
    if (firstLine.trim().startsWith("|") && pipeCount >= 2) {
      const colCount = Math.max(1, splitTableCells(firstLine).length);
      const syntheticSep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
      const secondLine = lines[firstNonEmptyIdx + 1];
      if (secondLine === undefined) {
        // Header line is still streaming — render immediately as a table header.
        lines.push(syntheticSep);
        return lines.join("\n");
      }
      if (!parseTableSeparator(secondLine) && TABLE_INCOMPLETE_SEP.test(secondLine)) {
        // Separator line is half-streamed (`|---|--`) — complete it so the table doesn't flicker.
        lines[firstNonEmptyIdx + 1] = syntheticSep;
        return lines.join("\n");
      }
    }
  }

  // Stabilize incomplete links / emphasis on the final active line.
  lines[lines.length - 1] = stabilizeInlineTail(lines[lines.length - 1]!);
  return lines.join("\n");
}

/* ------------------------------------------------------------------------ */
/* Link & image helpers                                                     */
/* ------------------------------------------------------------------------ */

export function resolveImageUri(src: string | null): string | null {
  if (!src) return null;
  if (src.startsWith("/api/attachments/") || src.startsWith("/api/files/")) {
    const base = pod.getSnapshot().url;
    return base ? `${base}${src}` : null;
  }
  return src;
}

function openLinkDefault(url: string) {
  const debug = parseChatDebugUri(url);
  if (debug) {
    if (debug.kind === "thread") router.push(`/thread/${debug.threadId}` as Href);
    else router.push(`/app/${debug.appId}` as Href);
    return;
  }
  if (/^helm:\/\/join\b/i.test(url) && parseHubJoinLink(url)) {
    router.push({ pathname: "/join", params: { link: url } } as Href);
    return;
  }
  void Linking.openURL(url).catch(() => undefined);
}

export function openSafeLinkDirect(url: string, onOpenLink?: (url: string) => void) {
  const safe = safeLinkUrl(url);
  if (!safe) return;
  if (onOpenLink) {
    onOpenLink(safe);
    return;
  }
  openLinkDefault(safe);
}

/**
 * Opens `url` directly for normal links, or shows where it actually leads before opening
 * when its visible text looks like a different address (`F3`).
 */
export function openSafeLinkWithCheck(
  url: string,
  spoofed: SpoofedLinkInfo | null | undefined,
  onOpenLink?: (url: string) => void,
) {
  const safe = safeLinkUrl(url);
  if (!safe) return;
  if (!spoofed) {
    openSafeLinkDirect(safe, onOpenLink);
    return;
  }
  const body = `This link says "${spoofed.label}", but it leads to ${spoofed.targetHost}.\n\n${safe}`;
  if (Platform.OS === "web" && typeof globalThis.confirm === "function") {
    if (globalThis.confirm(`Open ${spoofed.targetHost}?\n\n${body}`)) {
      openSafeLinkDirect(safe, onOpenLink);
    }
    return;
  }
  Alert.alert(
    `Open ${spoofed.targetHost}?`,
    body,
    [
      { text: "Cancel", style: "cancel" },
      { text: `Open ${spoofed.targetHost}`, onPress: () => openSafeLinkDirect(safe, onOpenLink) },
    ],
  );
}

function inlinePlainText(nodes: readonly InlineNode[]): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
      case "code":
        out += node.text;
        break;
      case "bold":
      case "italic":
      case "strike":
      case "link":
        out += inlinePlainText(node.children);
        break;
      case "image":
        out += node.alt;
        break;
    }
  }
  return out;
}

/** Fast check for single plain paragraphs with no Markdown or auto-link syntax (zero parser allocation). */
const HAS_MARKDOWN_OR_LINK = /[\n\r`*_~[\]\\<>]|^\s{0,3}(?:#|[-*+]|\d+[.)])|\b(?:https?|helm|slack):\/\//i;
const TEXT_SELECTABLE = Platform.OS !== "android";

/* ------------------------------------------------------------------------ */
/* Renderer                                                                 */
/* ------------------------------------------------------------------------ */

function Inline({
  nodes, c, onLink,
}: {
  nodes: InlineNode[];
  c: ThemeColors;
  onLink: (url: string) => void;
}) {
  return (
    <>
      {nodes.map((node, position) => {
        switch (node.type) {
          case "text":
            return <Fragment key={position}>{node.text}</Fragment>;
          case "bold":
            return <Text key={position} style={{ fontWeight: fontWeight.semibold }}><Inline nodes={node.children} c={c} onLink={onLink} /></Text>;
          case "italic":
            return <Text key={position} style={{ fontStyle: "italic" }}><Inline nodes={node.children} c={c} onLink={onLink} /></Text>;
          case "strike":
            return (
              <Text key={position} style={{ textDecorationLine: "line-through", color: c.muted }}>
                <Inline nodes={node.children} c={c} onLink={onLink} />
              </Text>
            );
          case "code":
            return (
              <Text key={position} style={{ fontFamily: monoFont, backgroundColor: c.code, color: c.text, fontSize: 13.5 }}>
                {` ${node.text} `}
              </Text>
            );
          case "image": {
            const label = node.alt || "Image";
            const resolved = resolveImageUri(node.src);
            return resolved ? (
              <Text
                key={position}
                accessibilityRole="link"
                accessibilityLabel={`Image: ${label}`}
                style={{ color: c.accent, textDecorationLine: "underline" }}
                onPress={() => onLink(resolved)}
              >
                {`[${label}]`}
              </Text>
            ) : (
              <Text key={position} style={{ color: c.muted }}>{`[${label}]`}</Text>
            );
          }
          case "link": {
            const children = <Inline nodes={node.children} c={c} onLink={onLink} />;
            const url = node.url;
            const labelText = inlinePlainText(node.children);
            return url ? (
              <Text
                key={position}
                accessibilityRole="link"
                style={{ color: c.accent, textDecorationLine: "underline" }}
                onPress={() => openSafeLinkWithCheck(url, detectSpoofedLink(labelText, url), onLink)}
              >
                {children}
              </Text>
            ) : (
              <Text key={position}>{children}</Text>
            );
          }
        }
      })}
    </>
  );
}

const CodeBlock = memo(function CodeBlock({ code, lang, open }: { code: string; lang?: string; open?: boolean }) {
  const c = useThemeColors();
  const [copied, setCopied] = useState(false);
  return (
    <View style={{ backgroundColor: c.code, borderRadius: radius.sm, overflow: "hidden" }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingVertical: 6,
          backgroundColor: c.surface,
        }}
      >
        <Text style={{ color: c.muted, fontSize: 12, fontWeight: fontWeight.medium }}>{lang || "code"}{open ? " …" : ""}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copied ? "Copied code" : "Copy code"}
          onPress={() => void copyText(code).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })}
          style={{ minWidth: 44, minHeight: 44, marginVertical: -12, marginRight: -10, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ color: copied ? c.ok : c.muted, fontSize: 12, fontWeight: fontWeight.medium }}>{copied ? "Copied" : "Copy"}</Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 12 }}>
        <Text selectable style={{ fontFamily: monoFont, fontSize: 13, lineHeight: 19, color: c.text }}>{code}</Text>
      </ScrollView>
    </View>
  );
});

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBytesBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < len ? bytes[i + 1]! : 0;
    const b2 = i + 2 < len ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      B64_ALPHABET[(triple >> 18) & 0x3f]! +
      B64_ALPHABET[(triple >> 12) & 0x3f]! +
      (i + 1 < len ? B64_ALPHABET[(triple >> 6) & 0x3f]! : "=") +
      (i + 2 < len ? B64_ALPHABET[triple & 0x3f]! : "="),
    );
  }
  return parts.join("");
}

function materializeLocalImageCopy(
  bytes: Uint8Array,
  format: SupportedImageFormat,
): { uri: string; cleanup?: () => void } {
  const mime = `image/${format}`;
  if (Platform.OS === "web" && typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blobUrl = URL.createObjectURL(new Blob([copy], { type: mime }));
    return { uri: blobUrl, cleanup: () => URL.revokeObjectURL(blobUrl) };
  }
  if (Platform.OS !== "web" && bytes.byteLength > 2 * 1024 * 1024) {
    try {
      const ext = format === "jpeg" ? "jpg" : format;
      const cacheFile = new File(Paths.cache, `helm-ext-img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
      cacheFile.write(bytes);
      return {
        uri: cacheFile.uri,
        cleanup: () => {
          try { cacheFile.delete(); } catch { /* ignore */ }
        },
      };
    } catch {
      // Fall back to in-memory data URI when cache file writing is unavailable.
    }
  }
  return { uri: `data:${mime};base64,${encodeBytesBase64(bytes)}` };
}

type RevealedExternalState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly localUri: string }
  | { readonly status: "too_large" }
  | { readonly status: "blocked"; readonly why: string }
  | { readonly status: "cannot_verify"; readonly finalUrl: string; readonly host: string }
  | { readonly status: "error"; readonly message: string };

function RevealedImageCard({
  uri,
  alt,
  host,
  external = false,
  onOpenLink,
}: {
  uri: string;
  alt: string;
  host?: string;
  external?: boolean;
  onOpenLink?: (url: string) => void;
}) {
  const c = useThemeColors();
  const width = Dimensions.get("window").width;
  const [failed, setFailed] = useState(false);
  const [lightbox, setLightbox] = useState(false);
  const [extState, setExtState] = useState<RevealedExternalState>(() =>
    external ? { status: "loading" } : { status: "ready", localUri: uri },
  );
  const label = alt || "Image";
  const maxImgWidth = Math.max(180, Math.min(460, width - 48));

  // R15-F1c: External images are fetched with `redirect: "manual"`, checking every hop against
  // local/LAN addresses and capping at 10 MB, then rendered strictly from the verified local copy.
  useEffect(() => {
    if (!external) {
      setExtState({ status: "ready", localUri: uri });
      return;
    }
    let cancelled = false;
    let cleanupLocal: (() => void) | undefined;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
    setExtState({ status: "loading" });

    void fetchSafeExternalImageBytes(uri, {
      fetchImpl: fetchWithoutRedirects,
      signal: controller?.signal,
      maxBytes: MAX_EXTERNAL_IMAGE_BYTES,
    }).then((result) => {
      if (cancelled) return;
      if (result.kind === "ok") {
        const local = materializeLocalImageCopy(result.bytes, result.format);
        cleanupLocal = local.cleanup;
        setExtState({ status: "ready", localUri: local.uri });
      } else if (result.kind === "too_large") {
        setExtState({ status: "too_large" });
      } else if (result.kind === "blocked") {
        setExtState({ status: "blocked", why: result.reason === "redirect_limit" ? "it was moved too many times" : "it leads to a local address" });
      } else if (result.kind === "cannot_verify") {
        setExtState({ status: "cannot_verify", finalUrl: result.finalUrl, host: result.host || host || "external host" });
      } else {
        setExtState({ status: "error", message: `Couldn't load image from ${result.host || host || "external host"}` });
      }
    });

    return () => {
      cancelled = true;
      controller?.abort();
      cleanupLocal?.();
    };
  }, [external, host, uri]);

  if (extState.status === "loading") {
    return (
      <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18, paddingVertical: 4 }}>
        {`Loading image${host ? ` from ${host}` : ""}…`}
      </Text>
    );
  }

  if (extState.status === "too_large") {
    return (
      <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18, paddingVertical: 4 }}>
        Image is too large to show here
      </Text>
    );
  }

  if (extState.status === "blocked") {
    return (
      <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18, paddingVertical: 4 }}>
        {`Image not shown: ${extState.why}`}
      </Text>
    );
  }

  if (extState.status === "cannot_verify") {
    return (
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={`Open image at ${extState.host}`}
        hitSlop={8}
        onPress={() => openSafeLinkDirect(extState.finalUrl, onOpenLink)}
        style={({ pressed }) => ({ alignSelf: "flex-start", paddingVertical: 4, opacity: pressed ? 0.65 : 1 })}
      >
        <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>
          {`Can't check redirects here · Leads to ${extState.finalUrl}`}
        </Text>
      </Pressable>
    );
  }

  if (extState.status === "error" || failed) {
    return (
      <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18, paddingVertical: 4 }}>
        {extState.status === "error" ? extState.message : `Couldn't load image${alt ? ` (${alt})` : ""}`}
      </Text>
    );
  }

  const displayUri = extState.localUri;

  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={`View image: ${label}`}
        onPress={() => setLightbox(true)}
        style={{
          alignSelf: "flex-start",
          borderRadius: 12,
          borderWidth: 1,
          borderColor: c.line,
          backgroundColor: c.panel,
          overflow: "hidden",
          maxWidth: maxImgWidth,
        }}
      >
        <Image
          source={{ uri: displayUri }}
          accessibilityLabel={label}
          resizeMode="cover"
          onError={() => setFailed(true)}
          style={{ width: Math.min(maxImgWidth, 320), height: 180, backgroundColor: c.panelAlt }}
        />
        {alt ? (
          <Text numberOfLines={2} style={{ color: c.muted, fontSize: 12, paddingHorizontal: 10, paddingVertical: 6 }}>
            {alt}
          </Text>
        ) : null}
      </Pressable>
      <Modal visible={lightbox} transparent animationType="fade" onRequestClose={() => setLightbox(false)}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close image preview"
          onPress={() => setLightbox(false)}
          style={{ flex: 1, backgroundColor: "#000000dd", alignItems: "center", justifyContent: "center", padding: 16, gap: 12 }}
        >
          <Image
            source={{ uri: displayUri }}
            accessibilityLabel={label}
            resizeMode="contain"
            style={{ width: "100%", height: "75%" }}
          />
          {alt ? <Text style={{ color: "#ffffff", fontSize: 13, textAlign: "center" }}>{alt}</Text> : null}
        </Pressable>
      </Modal>
    </>
  );
}

/**
 * Renders calm grey lines for deferred external images (`"Image from example.com · Show"`)
 * that load only after a tap (scoped to `messageId`), and `"Image is too large to show here"`
 * for oversized `data:image/*` payloads (F1a / F1b).
 */
export const DeferredMarkdownImages = memo(function DeferredMarkdownImages({
  messageId,
  externalImages,
  tooLargeImages,
  onOpenLink,
}: {
  messageId?: string;
  externalImages: readonly ExternalMarkdownImage[];
  tooLargeImages: readonly TooLargeMarkdownImage[];
  onOpenLink?: (url: string) => void;
}) {
  const c = useThemeColors();
  const [localRevealed, setLocalRevealed] = useState<ReadonlySet<string>>(() => new Set());

  if (externalImages.length === 0 && tooLargeImages.length === 0) return null;

  const isRevealed = (url: string) =>
    localRevealed.has(url) || isExternalImageRevealed(messageId, url);

  const handleReveal = (url: string) => {
    if (messageId) revealExternalImageForMessage(messageId, url);
    setLocalRevealed((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  };

  return (
    <View style={{ gap: 6, marginTop: 4 }}>
      {externalImages.map((img, idx) =>
        isRevealed(img.url) ? (
          <RevealedImageCard
            key={`${img.url}:${idx}`}
            uri={img.url}
            alt={img.alt}
            host={img.host}
            external
            onOpenLink={onOpenLink}
          />
        ) : (
          <Pressable
            key={`${img.url}:${idx}`}
            accessibilityRole="button"
            accessibilityLabel={`Show image from ${img.host}`}
            hitSlop={10}
            onPress={() => handleReveal(img.url)}
            style={({ pressed }) => ({
              alignSelf: "flex-start",
              paddingVertical: 4,
              opacity: pressed ? 0.65 : 1,
            })}
          >
            <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>
              {`Image from ${img.host} · `}
              <Text style={{ color: c.muted, fontWeight: fontWeight.medium, textDecorationLine: "underline" }}>
                Show
              </Text>
            </Text>
          </Pressable>
        ),
      )}
      {tooLargeImages.map((img, idx) => (
        <Text
          key={`too-large:${idx}:${img.reason}`}
          style={{ color: c.muted, fontSize: 13, lineHeight: 18, paddingVertical: 4 }}
        >
          Image is too large to show here
        </Text>
      ))}
    </View>
  );
});

function MarkdownImageBlock({
  src,
  alt,
  messageId,
}: {
  src: string | null;
  alt: string;
  messageId?: string;
}) {
  const c = useThemeColors();
  const label = alt || "Image";
  if (!src) {
    return <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>{`[${label}]`}</Text>;
  }
  const decision = classifyMarkdownImage(src, getTrustedPodUrls());
  if (decision.kind === "external") {
    return (
      <DeferredMarkdownImages
        messageId={messageId}
        externalImages={[{ url: decision.url, host: decision.host, alt }]}
        tooLargeImages={[]}
      />
    );
  }
  if (decision.kind === "too_large") {
    return (
      <DeferredMarkdownImages
        messageId={messageId}
        externalImages={[]}
        tooLargeImages={[{ alt, reason: decision.reason }]}
      />
    );
  }
  if (decision.kind !== "inline") {
    return <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>{`[${label}]`}</Text>;
  }
  const resolved = resolveImageUri(decision.src);
  if (!resolved) {
    return <Text style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>{`[${label}]`}</Text>;
  }
  return <RevealedImageCard uri={resolved} alt={alt} />;
}

const MarkdownTable = memo(function MarkdownTable({
  headers,
  alignments,
  rows,
  renderInline,
}: {
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
  renderInline: (value: string) => ReactNode;
}) {
  const c = useThemeColors();
  const width = Dimensions.get("window").width;
  const colWidths = useMemo(() => {
    return headers.map((header, colIdx) => {
      let longest = header.length;
      for (const row of rows) {
        const len = (row[colIdx] ?? "").replace(/[`*_~[\]()]/g, "").length;
        if (len > longest) longest = len;
      }
      return Math.max(58, Math.min(168, longest * 7.6 + 18));
    });
  }, [headers, rows]);

  const minTableWidth = Math.max(0, Math.min(width - 36, 680));

  return (
    <View style={{ borderRadius: radius.sm, overflow: "hidden", backgroundColor: c.surface }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={{ minWidth: minTableWidth }}>
          {/* Header row */}
          <View style={{ flexDirection: "row", borderBottomWidth: 1, borderBottomColor: c.line }}>
            {headers.map((cell, colIdx) => (
              <View key={colIdx} style={{ width: colWidths[colIdx], flexGrow: 1, paddingHorizontal: 10, paddingVertical: 8 }}>
                <Text
                  selectable={TEXT_SELECTABLE}
                  style={{
                    color: c.muted,
                    fontSize: 12,
                    fontWeight: fontWeight.semibold,
                    textAlign: alignments[colIdx] ?? "left",
                  }}
                >
                  {renderInline(cell)}
                </Text>
              </View>
            ))}
          </View>
          {/* Body rows */}
          {rows.map((row, rowIdx) => (
            <View
              key={rowIdx}
              style={{
                flexDirection: "row",
                borderTopWidth: rowIdx === 0 ? 0 : 1,
                borderTopColor: c.line,
              }}
            >
              {row.map((cell, colIdx) => (
                <View key={colIdx} style={{ width: colWidths[colIdx], flexGrow: 1, paddingHorizontal: 10, paddingVertical: 8 }}>
                  <Text
                    selectable={TEXT_SELECTABLE}
                    style={{
                      color: c.text,
                      fontSize: 13,
                      lineHeight: 18,
                      textAlign: alignments[colIdx] ?? "left",
                    }}
                  >
                    {renderInline(cell)}
                  </Text>
                </View>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
});

const MarkdownDocView = memo(function MarkdownDocView({
  text,
  cached,
  messageId,
  onLink,
}: {
  text: string;
  cached: boolean;
  messageId?: string;
  onLink: (url: string) => void;
}) {
  const c = useThemeColors();
  const base = { color: c.text, fontSize: typeScale.row.fontSize, lineHeight: typeScale.row.lineHeight };
  const prepared = useMemo(() => analyzeNativeMarkdownForPod(text), [text]);
  const cleanText = prepared.markdown;
  // Fast path: plain single-paragraph text with no Markdown or URLs skips block/inline parsing entirely.
  const isPlain = !HAS_MARKDOWN_OR_LINK.test(cleanText);
  const doc = useMemo(() => (isPlain ? null : getParsedDoc(cleanText, cached)), [isPlain, cleanText, cached]);
  const deferred =
    prepared.externalImages.length > 0 || prepared.tooLargeImages.length > 0 ? (
      <DeferredMarkdownImages
        messageId={messageId}
        externalImages={prepared.externalImages}
        tooLargeImages={prepared.tooLargeImages}
        onOpenLink={onLink}
      />
    ) : null;
  if (isPlain || !doc) {
    const trimmed = cleanText.trim();
    if (!trimmed && !deferred) return null;
    return (
      <View>
        {trimmed ? <Text selectable={TEXT_SELECTABLE} style={base}>{trimmed}</Text> : null}
        {deferred}
      </View>
    );
  }
  const renderInline = (value: string): ReactNode => (
    <Inline nodes={doc.inlines.get(value) ?? parseInline(value)} c={c} onLink={onLink} />
  );

  return (
    <View style={{ gap: 10 }}>
      {doc.blocks.map((block, position) => {
        switch (block.type) {
          case "heading":
            return (
              <Text
                key={position}
                accessibilityRole="header"
                selectable={TEXT_SELECTABLE}
                style={[
                  base,
                  {
                    fontWeight: fontWeight.semibold,
                    fontSize: block.level === 1 ? 18 : block.level === 2 ? 17 : 16,
                    lineHeight: block.level === 1 ? 24 : 23,
                    marginTop: position > 0 ? 4 : 0,
                  },
                ]}
              >
                {renderInline(block.text)}
              </Text>
            );
          case "code":
            return <CodeBlock key={position} code={block.code} lang={block.lang} open={block.open} />;
          case "table":
            return (
              <MarkdownTable
                key={position}
                headers={block.headers}
                alignments={block.alignments}
                rows={block.rows}
                renderInline={renderInline}
              />
            );
          case "image":
            return <MarkdownImageBlock key={position} src={block.src} alt={block.alt} messageId={messageId} />;
          case "quote":
            return (
              <View key={position} style={{ borderLeftWidth: 2, borderLeftColor: c.lineStrong, paddingLeft: 12 }}>
                <Text selectable={TEXT_SELECTABLE} style={[base, { color: c.muted }]}>{renderInline(block.text)}</Text>
              </View>
            );
          case "list":
            return (
              <View key={position} style={{ gap: 6 }}>
                {block.items.map((item, itemIndex) => (
                  <View key={itemIndex} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingLeft: 2 }}>
                    {item.checked !== undefined ? (
                      <View
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: item.checked }}
                        accessibilityLabel={item.checked ? "Done" : "Not done"}
                        style={{
                          width: 17,
                          height: 17,
                          marginTop: 3,
                          borderRadius: 4,
                          borderWidth: 1.5,
                          borderColor: item.checked ? c.accent : c.lineStrong,
                          backgroundColor: item.checked ? c.accent : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {item.checked ? (
                          <Text style={{ color: c.accentInk, fontSize: 11, fontWeight: fontWeight.semibold, lineHeight: 13 }}>✓</Text>
                        ) : null}
                      </View>
                    ) : (
                      <Text style={[base, { color: c.muted, minWidth: block.ordered ? 20 : 10 }]}>
                        {block.ordered ? `${block.start + itemIndex}.` : "•"}
                      </Text>
                    )}
                    <Text
                      selectable={TEXT_SELECTABLE}
                      style={[
                        base,
                        { flex: 1 },
                        item.checked ? { color: c.muted } : null,
                      ]}
                    >
                      {renderInline(item.text)}
                    </Text>
                  </View>
                ))}
              </View>
            );
          case "rule":
            return <View key={position} style={{ height: 1, backgroundColor: c.line, marginVertical: 4 }} />;
          case "paragraph":
            return <Text key={position} selectable={TEXT_SELECTABLE} style={base}>{renderInline(block.text)}</Text>;
        }
      })}
      {deferred}
    </View>
  );
});

/**
 * Analyzes and sanitizes Markdown for both native (`EnrichedMarkdownText`) and JS renderers:
 * - Resolves/neutralizes reference-style & multi-line links and images (F2b).
 * - Blocks arbitrary remote & LAN/phone images from auto-loading (F1a) and caps `data:image/*` at 2 MB / 4,096 px (F1b).
 * - Strips Unicode BiDi direction tricks from prose & links and records spoofed link hosts (F3).
 * - Escapes raw HTML outside CommonMark container-aware fenced code blocks (F2a).
 */
export function analyzeNativeMarkdownForPod(
  source: string,
  trustedPodUrls?: readonly string[],
): PreparedNativeMarkdown {
  return analyzeNativeMarkdown(source, trustedPodUrls ?? getTrustedPodUrls());
}

/** Returns the sanitized Markdown string ready for native `md4c` (`EnrichedMarkdownText`). */
export function prepareNativeMarkdown(source: string, trustedPodUrls?: readonly string[]): string {
  return analyzeNativeMarkdownForPod(source, trustedPodUrls).markdown;
}

export interface MarkdownTextProps {
  text: string;
  /** Optional message id used to scope tapped external image reveals to one message. */
  messageId?: string;
  /** Set true for settled messages so scrolling/streaming never re-parses history. */
  cached?: boolean;
  /** Set true while actively streaming so finished blocks parse once and incomplete tails never flicker. */
  streaming?: boolean;
  onOpenLink?: (url: string) => void;
  /** Optional callback exposed in the native text-selection context menu ("Message details"). */
  onOpenMenu?: () => void;
}

export const MarkdownText = memo(function MarkdownText({
  text,
  messageId,
  cached = false,
  streaming = false,
  onOpenLink,
}: MarkdownTextProps) {
  const handleLink = useCallback(
    (url: string) => {
      if (onOpenLink) onOpenLink(url);
      else openLinkDefault(url);
    },
    [onOpenLink],
  );

  if (!streaming) {
    return <MarkdownDocView text={text} cached={cached} messageId={messageId} onLink={handleLink} />;
  }

  const { committed, tail } = splitStreamingMarkdown(text);
  const stableTail = stabilizeStreamingTail(tail);

  return (
    <View style={{ gap: 10 }}>
      {committed.map((blockText, idx) => (
        <MarkdownDocView key={idx} text={blockText} cached messageId={messageId} onLink={handleLink} />
      ))}
      {stableTail ? (
        <MarkdownDocView text={stableTail} cached={false} messageId={messageId} onLink={handleLink} />
      ) : null}
    </View>
  );
});
