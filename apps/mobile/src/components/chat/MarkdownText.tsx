import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { Dimensions, Image, Linking, Modal, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { router, type Href } from "expo-router";
import { parseChatDebugUri, parseHubJoinLink } from "@helm/protocol";
import { copyText } from "../../lib/clipboard";
import { pod } from "../../lib/helm";
import { fontWeight, monoFont, radius, typeScale, useThemeColors, type ThemeColors } from "../../lib/theme";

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

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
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
    FENCE.test(line) ||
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

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      index++;
      let closed = false;
      while (index < lines.length) {
        const candidate = lines[index]!;
        if (candidate.trim().startsWith(marker[0]!.repeat(marker.length)) && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(candidate)) {
          closed = true;
          index++;
          break;
        }
        body.push(candidate);
        index++;
      }
      blocks.push({ type: "code", ...(fence[2] && { lang: fence[2] }), code: body.join("\n"), ...(!closed && { open: true }) });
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
        if (!candidate.trim() || !candidate.includes("|") || FENCE.test(candidate) || HEADING.test(candidate) || QUOTE.test(candidate)) break;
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
      blocks.push({ type: "image", alt: img[1]!.trim(), src: safeImageUrl(img[2]!) });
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
        } else if (items.length && CONTINUATION.test(current) && !FENCE.test(current)) {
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

const SAFE_WEB_LINK = /^(https?:\/\/[^\s]+|mailto:[^\s]+|tel:[+\d][\d\s().-]*)$/i;
const SAFE_SLACK_LINK = /^slack:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/i;
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_POD_ATTACHMENT = /^\/api\/attachments\/[A-Za-z0-9._~/%-]+$/;

/**
 * Returns the URL when it uses an allowed scheme (`https:`, `http:`, `mailto:`, `tel:`, `slack://`,
 * or validated `helm://` chat/join links), else `null`.
 */
export function safeLinkUrl(url: string): string | null {
  const trimmed = url.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (SAFE_WEB_LINK.test(trimmed)) return trimmed;
  if (SAFE_SLACK_LINK.test(trimmed)) return trimmed;
  if (/^helm:\/\//i.test(trimmed)) {
    if (parseChatDebugUri(trimmed) || parseHubJoinLink(trimmed)) return trimmed;
    return null;
  }
  return null;
}

/** Returns an allowed image source (`data:image/*`, pod `/api/attachments/*`, or `http(s)://`), else `null`. */
export function safeImageUrl(url: string): string | null {
  const trimmed = url.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (SAFE_DATA_IMAGE.test(trimmed)) return trimmed;
  if (SAFE_POD_ATTACHMENT.test(trimmed) && !trimmed.includes("..")) return trimmed;
  if (/^https?:\/\/[^\s]+$/i.test(trimmed)) return trimmed;
  return null;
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
  return parseInlineInner(text);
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

export function clearMarkdownCache(): void {
  docCache.clear();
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
  let fenceMarker: string | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (fenceMarker !== null) {
      if (
        line.trim().startsWith(fenceMarker[0]!.repeat(fenceMarker.length)) &&
        /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)
      ) {
        fenceMarker = null;
      }
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      fenceMarker = fence[1]!;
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
  let inFence = false;
  let fenceMarker = "";
  for (const line of lines) {
    if (!inFence) {
      const m = FENCE.exec(line);
      if (m) {
        inFence = true;
        fenceMarker = m[1]!;
      }
    } else if (
      line.trim().startsWith(fenceMarker[0]!.repeat(fenceMarker.length)) &&
      /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)
    ) {
      inFence = false;
    }
  }
  if (inFence) return tail;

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
  if (src.startsWith("/api/attachments/")) {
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
            return url ? (
              <Text
                key={position}
                accessibilityRole="link"
                style={{ color: c.accent, textDecorationLine: "underline" }}
                onPress={() => onLink(url)}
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

function MarkdownImageBlock({ src, alt, onLink }: { src: string | null; alt: string; onLink: (url: string) => void }) {
  const c = useThemeColors();
  const width = Dimensions.get("window").width;
  const [failed, setFailed] = useState(false);
  const [lightbox, setLightbox] = useState(false);
  const resolved = resolveImageUri(src);
  const label = alt || "Image";
  const maxImgWidth = Math.max(180, Math.min(460, width - 48));

  if (!resolved || failed) {
    return (
      <Pressable
        disabled={!resolved}
        accessibilityRole={resolved ? "link" : undefined}
        accessibilityLabel={`Image: ${label}`}
        onPress={() => { if (resolved) onLink(resolved); }}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          alignSelf: "flex-start",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: c.line,
          backgroundColor: c.panelAlt,
        }}
      >
        <Text style={{ color: c.muted, fontSize: 12 }}>▣</Text>
        <Text numberOfLines={1} style={{ color: resolved ? c.accent : c.muted, fontSize: 13 }}>{label}</Text>
      </Pressable>
    );
  }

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
          source={{ uri: resolved }}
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
            source={{ uri: resolved }}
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
  onLink,
}: {
  text: string;
  cached: boolean;
  onLink: (url: string) => void;
}) {
  const c = useThemeColors();
  const base = { color: c.text, fontSize: typeScale.row.fontSize, lineHeight: typeScale.row.lineHeight };
  // Fast path: plain single-paragraph text with no Markdown or URLs skips block/inline parsing entirely.
  const isPlain = !HAS_MARKDOWN_OR_LINK.test(text);
  const doc = useMemo(() => (isPlain ? null : getParsedDoc(text, cached)), [isPlain, text, cached]);
  if (isPlain || !doc) {
    const trimmed = text.trim();
    return trimmed ? <Text selectable={TEXT_SELECTABLE} style={base}>{trimmed}</Text> : null;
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
            return <MarkdownImageBlock key={position} src={block.src} alt={block.alt} onLink={onLink} />;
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
    </View>
  );
});

/**
 * Sanitizes Markdown for the native C++ `md4c` renderer (`react-native-enriched-markdown`):
 * - Preserves fenced code blocks and inline code spans verbatim.
 * - Escapes raw HTML tags outside code (`<tag>` → `&lt;tag>`) so HTML/video/img tags never render.
 * - Rewrites any Markdown image whose URL fails `safeImageUrl()` to plain `[alt]` text so the
 *   native layer never attempts to request a disallowed URL.
 */
export function prepareNativeMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fenceMarker: string | null = null;

  const sanitizeProseSegment = (seg: string): string => {
    // 1. Rewrite Markdown images with disallowed URLs to plain `[alt]` text.
    const safeImgs = seg.replace(
      /!\[([^\]\n]*)\]\(\s*<?((?:[^()\s>]|\([^()\s>]*\))+)>?((?:\s+"[^"]*")?)\s*\)/g,
      (match, alt: string, url: string) => {
        if (safeImageUrl(url) !== null) return match;
        const label = alt.trim() || "Image";
        return `[${label}]`;
      },
    );
    // 2. Escape raw HTML tags/comments (`<tag`, `</tag`, `<!--`, `<!`) outside code.
    return safeImgs.replace(/<(?=[A-Za-z/!?])/g, "&lt;");
  };

  const sanitizeLineOutsideCode = (line: string): string => {
    if (!line.includes("<") && !line.includes("![")) return line;
    let result = "";
    let i = 0;
    let segStart = 0;
    while (i < line.length) {
      if (line[i] === "`") {
        let ticks = 1;
        while (line[i + ticks] === "`") ticks++;
        const close = line.indexOf("`".repeat(ticks), i + ticks);
        if (close !== -1) {
          result += sanitizeProseSegment(line.slice(segStart, i));
          result += line.slice(i, close + ticks);
          i = close + ticks;
          segStart = i;
          continue;
        }
      }
      i++;
    }
    result += sanitizeProseSegment(line.slice(segStart));
    return result;
  };

  for (const line of lines) {
    if (fenceMarker !== null) {
      out.push(line);
      if (
        line.trim().startsWith(fenceMarker[0]!.repeat(fenceMarker.length)) &&
        /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)
      ) {
        fenceMarker = null;
      }
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      fenceMarker = fence[1]!;
      out.push(line);
      continue;
    }
    out.push(sanitizeLineOutsideCode(line));
  }
  return out.join("\n");
}

export interface MarkdownTextProps {
  text: string;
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
    return <MarkdownDocView text={text} cached={cached} onLink={handleLink} />;
  }

  const { committed, tail } = splitStreamingMarkdown(text);
  const stableTail = stabilizeStreamingTail(tail);

  return (
    <View style={{ gap: 10 }}>
      {committed.map((blockText, idx) => (
        <MarkdownDocView key={idx} text={blockText} cached onLink={handleLink} />
      ))}
      {stableTail ? (
        <MarkdownDocView text={stableTail} cached={false} onLink={handleLink} />
      ) : null}
    </View>
  );
});
