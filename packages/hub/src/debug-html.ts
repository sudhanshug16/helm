import {
  ChatDebugSnapshotSchema,
  debugLiveRunToPartsInput,
  debugMessageToPartsInput,
  debugSnapshotUis,
  formatDiagEntry,
  formatToolCall,
  groupMessageParts,
  messageParts,
  nonZeroExit,
  type ChatDebugSnapshot,
  type ChatDebugToolCall,
  type MessageBlock,
  type ToolGroupData,
} from "@helm/protocol";
import { escapeHtml } from "./routes/clips";

/** Allow only safe http(s)/mailto links in rendered Markdown and context chips. */
function safeHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
  } catch {
    // Reject relative/malformed/javascript:/data: URLs
  }
  return undefined;
}

function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  if (m < 60) return `${m}m ${rest}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function fmtBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function asText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function clip(text: string, max = 4_000): string {
  return text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more chars]` : text;
}

function isWordCharCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

/** Find closing `)` for a Markdown link URL, allowing one level of balanced parens and no whitespace. */
function findLinkUrlEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (isSpaceCode(text.charCodeAt(i))) return -1;
    if (ch === "(") {
      if (depth > 0) return -1;
      depth++;
    } else if (ch === ")") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Strictly O(L) inline Markdown-to-HTML renderer (code spans, links, images, bold, strike, italic).
 * Every raw text segment is HTML-escaped and ONLY safe `http:`/`https:`/`mailto:` URLs become `<a>` tags.
 */
function renderInlineMarkdown(text: string, depth = 0): string {
  const n = text.length;
  let out = "";
  let i = 0;
  let noBacktick = false;
  let nextCloseBracket = -1; // -1 unknown, n none
  let lastUrlStart = -1;
  let lastUrlEnd = -1;
  let noCloseParen = false;
  let noDStar = false;
  let noDUnder = false;
  let noDTilde = false;
  let nextEmStar = -1; // -1 unknown, n none

  const findEmStarClose = (from: number): number => {
    for (let k = from; k < n; k++) {
      if (text[k] !== "*") continue;
      if (k > 0 && (isSpaceCode(text.charCodeAt(k - 1)) || text[k - 1] === "*")) continue;
      if (k + 1 < n && isWordCharCode(text.charCodeAt(k + 1))) continue;
      return k;
    }
    return n;
  };

  while (i < n) {
    const ch = text[i]!;

    // Inline code span `` `code` ``
    if (ch === "`" && !noBacktick) {
      const close = text.indexOf("`", i + 1);
      if (close === -1) {
        noBacktick = true;
      } else if (close > i + 1) {
        out += `<code>${escapeHtml(text.slice(i + 1, close))}</code>`;
        i = close + 1;
        continue;
      }
    }

    // Images `![alt](url)` and links `[label](url)`
    if ((ch === "[" || (ch === "!" && text[i + 1] === "[")) && nextCloseBracket !== n && !noCloseParen) {
      const isImg = ch === "!";
      const labelStart = isImg ? i + 2 : i + 1;
      if (nextCloseBracket < labelStart) {
        const found = text.indexOf("]", labelStart);
        nextCloseBracket = found === -1 ? n : found;
      }
      const closeBracket = nextCloseBracket;
      if (closeBracket < n && text[closeBracket + 1] === "(" && (isImg || closeBracket > labelStart)) {
        const urlStart = closeBracket + 2;
        if (urlStart !== lastUrlStart) {
          lastUrlStart = urlStart;
          lastUrlEnd = findLinkUrlEnd(text, urlStart);
          if (lastUrlEnd === -1 && text.indexOf(")", urlStart) === -1) noCloseParen = true;
        }
        if (lastUrlEnd > urlStart) {
          const label = text.slice(labelStart, closeBracket);
          const rawUrl = text.slice(urlStart, lastUrlEnd);
          const url = safeHref(rawUrl);
          if (isImg) {
            out += `<span class="img-alt">[image: ${escapeHtml(label)}]</span>`;
          } else if (url) {
            const inner = depth < 3 ? renderInlineMarkdown(label, depth + 1) : escapeHtml(label);
            out += `<a href="${escapeHtml(url)}" rel="noopener noreferrer">${inner}</a>`;
          } else {
            out += depth < 3 ? renderInlineMarkdown(label, depth + 1) : escapeHtml(label);
          }
          i = lastUrlEnd + 1;
          continue;
        }
      }
    }

    // Double-char marks: `**`, `__`, `~~`
    if ((ch === "*" || ch === "_" || ch === "~") && text[i + 1] === ch) {
      const dead = ch === "*" ? noDStar : ch === "_" ? noDUnder : noDTilde;
      if (!dead) {
        const mark = ch + ch;
        const close = text.indexOf(mark, i + 2);
        if (close === -1) {
          if (ch === "*") noDStar = true;
          else if (ch === "_") noDUnder = true;
          else noDTilde = true;
        } else if (close > i + 2) {
          const inner = text.slice(i + 2, close);
          const rendered = depth < 3 ? renderInlineMarkdown(inner, depth + 1) : escapeHtml(inner);
          const tag = ch === "~" ? "del" : "strong";
          out += `<${tag}>${rendered}</${tag}>`;
          i = close + 2;
          continue;
        }
      }
    }

    // Single-star emphasis `*em*`
    if (ch === "*" && (i === 0 || !isWordCharCode(text.charCodeAt(i - 1)))) {
      const nextCh = text[i + 1];
      if (nextCh !== undefined && !isSpaceCode(text.charCodeAt(i + 1)) && nextCh !== "*") {
        let close = nextEmStar;
        if (close !== n && close <= i) {
          close = findEmStarClose(i + 2);
          nextEmStar = close;
        }
        if (close < n) {
          const inner = text.slice(i + 1, close);
          const rendered = depth < 3 ? renderInlineMarkdown(inner, depth + 1) : escapeHtml(inner);
          out += `<em>${rendered}</em>`;
          i = close + 1;
          continue;
        }
      }
    }

    out += escapeHtml(ch);
    i++;
  }
  return out;
}

function isTableSep(line: string): boolean {
  const s = line.trim();
  if (!s.includes("|")) return false;
  const start = s.startsWith("|") ? 1 : 0;
  const end = s.endsWith("|") ? s.length - 1 : s.length;
  if (end <= start) return false;
  let cells = 0;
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
    if (r - l < 2) return false;
    for (let k = l; k < r; k++) if (s[k] !== "-") return false;
    cells++;
    i = pipe + 1;
  }
  return cells > 0;
}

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

function isFenceCloser(line: string, ch: string, len: number): boolean {
  let l = 0;
  let r = line.length;
  while (l < r && (line[l] === " " || line[l] === "\t" || line[l] === "\r")) l++;
  while (r > l && (line[r - 1] === " " || line[r - 1] === "\t" || line[r - 1] === "\r")) r--;
  if (r - l < len) return false;
  for (let k = l; k < r; k++) if (line[k] !== ch) return false;
  return true;
}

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
  return start < end ? { level, text: line.slice(start, end) } : undefined;
}

const splitTableRow = (line: string): string[] =>
  line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

/**
 * Pure, script-free server-side Markdown-to-HTML renderer for debug conversations and UI fallbacks.
 * Escapes all raw HTML; supports headings, paragraphs, fenced code, lists, task lists, blockquotes,
 * GFM tables, horizontal rules, and safe links. Strictly O(N) with bounded blockquote nesting.
 */
export function renderSafeMarkdown(markdown: string, depth = 0): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0]!;
      const len = marker.length;
      const lang = fenceMatch[2]!.trim().replace(/[^a-zA-Z0-9_+-]/g, "");
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        if (isFenceCloser(lines[i]!, ch, len)) {
          i++;
          break;
        }
        codeLines.push(lines[i]!);
        i++;
      }
      const cls = lang ? ` class="lang-${escapeHtml(lang)}"` : "";
      out.push(`<pre class="code"><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // Heading (# .. ######)
    const heading = parseHeadingLine(line);
    if (heading) {
      const level = Math.min(6, Math.max(3, heading.level + 2));
      out.push(`<h${level}>${renderInlineMarkdown(heading.text)}</h${level}>`);
      i++;
      continue;
    }

    // GFM table (header line + separator line)
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInlineMarkdown(r[idx] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote (depth-capped to prevent stack overflow on `>>>...`)
    if (/^[ ]{0,3}>[ ]?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^[ ]{0,3}>[ ]?/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^[ ]{0,3}>[ ]?/, ""));
        i++;
      }
      const inner = depth < 12
        ? renderSafeMarkdown(qLines.join("\n"), depth + 1)
        : `<p>${qLines.map((l) => renderInlineMarkdown(l)).join("<br />")}</p>`;
      out.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // Unordered list / task list
    if (/^[ \t]*[-*+][ \t]+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[ \t]*[-*+][ \t]+/.test(lines[i]!)) {
        const body = lines[i]!.replace(/^[ \t]*[-*+][ \t]+/, "");
        const task = /^\[([ xX])\][ \t]+(.*)$/.exec(body);
        if (task) {
          const checked = task[1]!.toLowerCase() === "x";
          items.push(`<li class="task">${checked ? "☑" : "☐"} ${renderInlineMarkdown(task[2]!)}</li>`);
        } else {
          items.push(`<li>${renderInlineMarkdown(body)}</li>`);
        }
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^[ \t]*\d+\.[ \t]+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[ \t]*\d+\.[ \t]+/.test(lines[i]!)) {
        const body = lines[i]!.replace(/^[ \t]*\d+\.[ \t]+/, "");
        items.push(`<li>${renderInlineMarkdown(body)}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^[ \t]*(`{3,}|~{3,})/.test(lines[i]!) &&
      !parseHeadingLine(lines[i]!) &&
      !/^[ ]{0,3}>[ ]?/.test(lines[i]!) &&
      !/^[ \t]*[-*+][ \t]+/.test(lines[i]!) &&
      !/^[ \t]*\d+\.[ \t]+/.test(lines[i]!) &&
      !isHorizontalRule(lines[i]!) &&
      !(lines[i]!.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]!))
    ) {
      para.push(lines[i]!);
      i++;
    }
    out.push(`<p>${para.map((l) => renderInlineMarkdown(l)).join("<br />")}</p>`);
  }

  return out.join("\n");
}

function renderToolGroup(group: ToolGroupData, debugById: ReadonlyMap<string, ChatDebugToolCall>): string {
  const tone = group.routine ? "ok" : "warn";
  const verbHint = group.verbSummary ? ` <span class="step-verbs">· ${escapeHtml(group.verbSummary)}</span>` : "";
  const items = group.steps
    .map((step) => {
      const f = formatToolCall(step.call);
      const label = f.label ?? (f.detail ? `${f.verb} ${f.detail}` : f.verb);
      const countBadge = step.count > 1 ? ` <span class="pill">×${step.count}</span>` : "";
      const raw = debugById.get(step.call.id);
      const exit = nonZeroExit(step.call);
      const statusText = step.call.status === "succeeded" && exit && !exit.harmless
        ? `exit ${exit.code}`
        : step.call.status;
      const duration = raw?.durationMs !== undefined ? ` · ${fmtDuration(raw.durationMs)}` : "";
      const input = raw?.input !== undefined ? asText(raw.input) : "";
      const output = raw?.output !== undefined ? asText(raw.output) : "";
      const err = raw?.error ?? step.call.error ?? "";
      const hasBody = (input && input !== "{}") || !!output || !!err;
      const detailParts: string[] = [];
      if (input && input !== "{}") {
        detailParts.push(`<div class="io-label">Input</div><pre class="io">${escapeHtml(clip(input))}</pre>`);
      }
      if (output) {
        detailParts.push(`<div class="io-label">Output</div><pre class="io">${escapeHtml(clip(output))}</pre>`);
      }
      if (err) {
        detailParts.push(`<div class="io-label err">Error</div><pre class="io err">${escapeHtml(clip(err))}</pre>`);
      }
      const head = `<span class="step-label">${escapeHtml(label)}</span>${countBadge} <span class="step-meta">${escapeHtml(statusText)}${escapeHtml(duration)}</span>`;
      if (!hasBody) return `<li class="step-item">${head}</li>`;
      return `<li class="step-item"><details class="step-detail"><summary>${head}</summary><div class="step-io">${detailParts.join("")}</div></details></li>`;
    })
    .join("");

  return `<details class="steps tone-${tone}"><summary><span class="steps-summary">${escapeHtml(group.summary)}</span>${verbHint}</summary><ul class="steps-list">${items}</ul></details>`;
}

function renderMessageBlocks(
  blocks: readonly MessageBlock[],
  debugById: ReadonlyMap<string, ChatDebugToolCall>,
): string {
  const out: string[] = [];
  for (const block of blocks) {
    if (block.kind === "tools") {
      out.push(renderToolGroup(block.group, debugById));
      continue;
    }
    const part = block.part;
    if (part.kind === "text") {
      out.push(`<div class="md">${renderSafeMarkdown(part.markdown)}</div>`);
    } else if (part.kind === "ui") {
      out.push(
        `<section class="ui-card">` +
          `<div class="ui-head"><span class="ui-title">${escapeHtml(part.ui.title)}</span><span class="pill">${escapeHtml(part.ui.kind)}</span></div>` +
          `<div class="ui-body md">${renderSafeMarkdown(part.ui.fallback)}</div>` +
        `</section>`,
      );
    } else if (part.kind === "attachment") {
      const meta = [part.attachment.mimeType, fmtBytes(part.attachment.sizeBytes)].filter(Boolean).join(" · ");
      out.push(
        `<div class="att-chip">` +
          `<span class="att-name">${escapeHtml(part.attachment.name)}</span>` +
          (meta ? ` <span class="att-meta">${escapeHtml(meta)}</span>` : "") +
        `</div>`,
      );
    } else if (part.kind === "context") {
      const url = safeHref(part.url);
      const link = url ? ` · <a href="${escapeHtml(url)}" rel="noopener noreferrer">${escapeHtml(url)}</a>` : "";
      out.push(
        `<details class="ctx-card">` +
          `<summary>Context (${escapeHtml(part.source)}): ${escapeHtml(part.label)}</summary>` +
          `<div class="ctx-body">${link ? `<div class="ctx-url">${link.slice(3)}</div>` : ""}<pre class="io">${escapeHtml(clip(part.detail, 2_000))}</pre></div>` +
        `</details>`,
      );
    } else if (part.kind === "citation") {
      const by = part.author ? `<div class="cite-author">${escapeHtml(part.author)}</div>` : "";
      const comment = part.comment ? `<div class="cite-comment md">${renderSafeMarkdown(part.comment)}</div>` : "";
      out.push(`<div class="cite-card"><blockquote>${escapeHtml(part.quote)}</blockquote>${by}${comment}</div>`);
    } else if (part.kind === "event") {
      const url = safeHref(part.url);
      const link = url ? ` · <a href="${escapeHtml(url)}" rel="noopener noreferrer">Open link</a>` : "";
      const head = `<span class="ev-summary">${escapeHtml(part.summary)}</span>${link}`;
      if (part.detail && part.detail.trim() !== part.summary.trim()) {
        out.push(`<details class="ev-card tone-${escapeHtml(part.tone)}"><summary>${head}</summary><pre class="io">${escapeHtml(clip(part.detail, 3_000))}</pre></details>`);
      } else {
        out.push(`<div class="ev-card tone-${escapeHtml(part.tone)}">${head}</div>`);
      }
    }
  }
  return out.join("\n");
}

function renderStatus(s: ChatDebugSnapshot): string {
  if (s.activeRun) {
    const a = s.activeRun;
    const pod = a.run.podName || a.run.podId;
    const bits = [
      `Active: ${a.run.status} for ${fmtDuration(a.elapsedMs)}`,
      pod ? `on ${pod}` : "",
      a.harness ? `via ${a.harness}` : "",
    ].filter(Boolean);
    const summary = a.summary ? `<div class="status-sub">${escapeHtml(a.summary)}</div>` : "";
    return `<div class="status-banner tone-warn"><strong>${escapeHtml(bits.join(" · "))}</strong>${summary}</div>`;
  }
  if (s.studio?.live) {
    const l = s.studio.live;
    const label = l.outcome === "running"
      ? `Studio request in phase ${l.phase}`
      : `Last Studio request ${l.outcome} in phase ${l.phase}`;
    const err = l.rawError ? `<pre class="io err">${escapeHtml(clip(l.rawError, 2_000))}</pre>` : "";
    return `<div class="status-banner tone-${l.outcome === "failed" ? "bad" : "quiet"}"><strong>${escapeHtml(label)}</strong>${err}</div>`;
  }
  const last = s.runs.at(-1);
  if (!last) return "";
  const pod = last.podName || last.podId;
  const line = `Last status: ${last.status}${pod ? ` on ${pod}` : ""}${last.durationMs !== undefined ? ` (${fmtDuration(last.durationMs)})` : ""}`;
  const err = last.error ? `<pre class="io err">${escapeHtml(clip(last.error, 2_000))}</pre>` : "";
  return `<div class="status-banner tone-${last.status === "failed" ? "bad" : "quiet"}">${escapeHtml(line)}${err}</div>`;
}

export interface DebugPageLinks {
  url: string;
  mdUrl: string;
  jsonUrl: string;
}

export interface DebugPageRecord {
  title: string;
  kind: string;
  uri: string;
  createdAt: string;
  expiresAt: string;
  snapshotJson: string;
  markdown: string;
}

/**
 * Render a Hub `/d/<token>` debug snapshot as a readable, server-rendered HTML conversation
 * with zero `<script>` tags, strict escaping on every field, ordered parts, folded steps,
 * named attachments, and inline UI fallbacks.
 */
export function renderDebugConversationHtml(record: DebugPageRecord, links: DebugPageLinks): string {
  let snapshot: ChatDebugSnapshot | undefined;
  try {
    const parsed = ChatDebugSnapshotSchema.safeParse(JSON.parse(record.snapshotJson));
    if (parsed.success) snapshot = parsed.data;
  } catch {
    snapshot = undefined;
  }

  const title = escapeHtml((snapshot?.title || record.title || "Helm chat").trim());
  const kind = record.kind === "studio" ? "Studio App Editor chat" : "Chat snapshot";

  let bodyHtml: string;
  if (!snapshot) {
    bodyHtml = `<pre class="raw-fallback">${escapeHtml(record.markdown)}</pre>`;
  } else {
    const uis = debugSnapshotUis(snapshot);
    const metaParts: string[] = [];
    const pod = snapshot.helm.podName || snapshot.helm.podId;
    metaParts.push(`helmd ${snapshot.helm.version}`);
    if (pod) metaParts.push(`pod ${pod}`);
    if (snapshot.model) {
      const m = [snapshot.model.provider, snapshot.model.model, snapshot.model.harness].filter(Boolean).join(" · ");
      if (m) metaParts.push(m);
    }
    if (snapshot.thread?.taskKey) metaParts.push(`task ${snapshot.thread.taskKey}`);

    const secretSection = snapshot.secretRequests.length
      ? `<section class="aux"><h2>Waiting requests</h2><ul class="plain-list">${snapshot.secretRequests
          .map((r) => `<li><span class="pill">${escapeHtml(r.status)}</span> ${escapeHtml(r.title)}</li>`)
          .join("")}</ul></section>`
      : "";

    const msgCards = snapshot.messages.map((m) => {
      const parts = messageParts(debugMessageToPartsInput(m), { uis });
      const blocks = groupMessageParts(m.id, parts, { messageId: m.id as never, live: false });
      const debugById = new Map(m.toolCalls.map((c) => [c.id, c]));
      const roleClass = m.authorType === "owner" ? "msg-owner" : m.authorType === "system" ? "msg-system" : "msg-agent";
      const author = m.authorName || (m.authorType === "owner" ? "Owner" : m.authorType === "agent" ? "Helm" : m.authorType);
      const podTag = m.podName || m.podId ? `<span class="msg-pod">${escapeHtml(m.podName || m.podId || "")}</span>` : "";
      const statusTag = m.status ? `<span class="pill">${escapeHtml(m.status)}</span>` : "";
      const renderedBlocks = renderMessageBlocks(blocks, debugById);
      const errHtml = m.error ? `<div class="msg-err">${escapeHtml(m.error)}</div>` : "";
      return (
        `<article class="msg ${roleClass}">` +
          `<div class="msg-head">` +
            `<span class="msg-author">${escapeHtml(author)}</span>` +
            `<span class="msg-time">${escapeHtml(m.at)}</span>` +
            podTag +
            statusTag +
          `</div>` +
          `<div class="msg-body">${renderedBlocks || '<p class="empty">(empty message)</p>'}${errHtml}</div>` +
        `</article>`
      );
    });

    if (snapshot.activeRun) {
      const liveInput = debugLiveRunToPartsInput(snapshot.activeRun);
      const livePartsList = messageParts(liveInput, { uis });
      const liveBlocks = groupMessageParts(liveInput.id, livePartsList, { live: true });
      const debugById = new Map(snapshot.activeRun.toolCalls.map((c) => [c.id, c]));
      const rendered = renderMessageBlocks(liveBlocks, debugById);
      msgCards.push(
        `<article class="msg msg-agent msg-live">` +
          `<div class="msg-head"><span class="msg-author">Helm</span><span class="pill tone-warn">In progress</span></div>` +
          `<div class="msg-body">${rendered || '<p class="empty">Working…</p>'}</div>` +
        `</article>`,
      );
    }

    const transcriptHtml = msgCards.length
      ? `<section class="transcript">${msgCards.join("\n")}</section>`
      : `<section class="transcript"><p class="empty">No messages in this snapshot.</p></section>`;

    const runsSection = snapshot.runs.length
      ? `<details class="aux-fold"><summary>Activity details (${snapshot.runs.length})</summary><div class="table-wrap"><table>` +
        `<thead><tr><th>Pod</th><th>Status</th><th>Started</th><th>Duration</th><th>Tokens</th><th>Cost</th><th>Note</th></tr></thead><tbody>` +
        snapshot.runs
          .map((r) => {
            const note = r.error ? `⚠ ${r.error}` : r.summary ?? "";
            const tokens = `${r.inputTokens ?? 0}/${r.outputTokens ?? 0}${r.cachedTokens ? ` (${r.cachedTokens} cached)` : ""}`;
            const cost = r.costUsd !== undefined ? `$${r.costUsd.toFixed(4)}` : "";
            return `<tr><td>${escapeHtml(r.podName || r.podId || "")}</td><td>${escapeHtml(r.status)}</td><td>${escapeHtml(r.startedAt ?? "")}</td><td>${escapeHtml(fmtDuration(r.durationMs))}</td><td>${escapeHtml(tokens)}</td><td>${escapeHtml(cost)}</td><td>${escapeHtml(note)}</td></tr>`;
          })
          .join("") +
        `</tbody></table></div></details>`
      : "";

    const logsSection = snapshot.logs.length
      ? `<details class="aux-fold"><summary>Diagnostic log (${snapshot.logs.length} line${snapshot.logs.length === 1 ? "" : "s"}, redacted)</summary><pre class="io">${escapeHtml(snapshot.logs.map(formatDiagEntry).join("\n"))}</pre></details>`
      : "";

    const notesSection = snapshot.notes.length
      ? `<details class="aux-fold"><summary>Notes (${snapshot.notes.length})</summary><ul class="plain-list">${snapshot.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul></details>`
      : "";

    bodyHtml = [
      metaParts.length ? `<div class="submeta">${escapeHtml(metaParts.join(" · "))}</div>` : "",
      renderStatus(snapshot),
      secretSection,
      transcriptHtml,
      runsSection,
      logsSection,
      notesSection,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${title} · Helm</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #fafafa; --panel: #ffffff; --panel2: #f4f4f5; --owner: #eef4ff;
    --fg: #18181b; --fg2: #52525b; --line: rgba(24,24,27,0.12);
    --accent: #2563eb; --ok: #15803d; --warn: #b45309; --bad: #b91c1c;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d0f14; --panel: #151821; --panel2: #1b1f2b; --owner: #1b2538;
      --fg: #f3f4f6; --fg2: #9ca3af; --line: rgba(255,255,255,0.12);
      --accent: #93c5fd; --ok: #4ade80; --warn: #fbbf24; --bad: #f87171;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; }
  main { max-width: 820px; margin: 0 auto; padding: 28px 18px 64px; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; justify-content: space-between; padding-bottom: 16px; border-bottom: 1px solid var(--line); margin-bottom: 18px; }
  h1 { font-size: 20px; line-height: 1.3; margin: 0 0 6px; overflow-wrap: anywhere; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--fg2); margin: 0 0 8px; }
  .meta, .submeta { color: var(--fg2); font-size: 12.5px; line-height: 1.5; overflow-wrap: anywhere; }
  .submeta { margin: -8px 0 16px; }
  .meta code { color: var(--fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  a { color: var(--accent); }
  a.btn { font-size: 13px; color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; text-decoration: none; }
  a.btn:hover { border-color: var(--accent); }
  .status-banner { padding: 10px 14px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel); margin-bottom: 18px; font-size: 13.5px; }
  .status-banner.tone-bad { border-color: var(--bad); }
  .status-banner.tone-warn { border-color: var(--warn); }
  .status-sub { color: var(--fg2); font-size: 12.5px; margin-top: 4px; }
  .transcript { display: flex; flex-direction: column; gap: 18px; margin-bottom: 24px; }
  .msg { padding: 14px 16px; border-radius: 12px; border: 1px solid var(--line); background: var(--panel); }
  .msg-owner { background: var(--owner); margin-left: 24px; }
  .msg-agent { background: transparent; border-color: transparent; padding-left: 2px; padding-right: 2px; }
  .msg-system { background: var(--panel2); font-size: 13.5px; }
  .msg-live { border: 1px dashed var(--warn); padding: 14px 16px; }
  .msg-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; margin-bottom: 8px; font-size: 12.5px; color: var(--fg2); }
  .msg-author { font-weight: 600; color: var(--fg); font-size: 13.5px; }
  .msg-body { display: flex; flex-direction: column; gap: 10px; }
  .msg-err { color: var(--bad); font-size: 13px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--bad); }
  .md p { margin: 0 0 10px; overflow-wrap: anywhere; }
  .md p:last-child { margin-bottom: 0; }
  .md h3, .md h4, .md h5, .md h6 { margin: 12px 0 6px; line-height: 1.3; }
  .md ul, .md ol { margin: 0 0 10px; padding-left: 22px; }
  .md li.task { list-style: none; margin-left: -18px; }
  .md blockquote { margin: 0 0 10px; padding: 4px 12px; border-left: 3px solid var(--line); color: var(--fg2); }
  .md code { font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--panel2); padding: 1px 5px; border-radius: 4px; }
  .md pre.code { margin: 0 0 10px; padding: 12px 14px; background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; overflow-x: auto; }
  .md pre.code code { background: none; padding: 0; font-size: 12.5px; }
  .md hr { border: 0; border-top: 1px solid var(--line); margin: 12px 0; }
  .table-wrap { overflow-x: auto; margin: 4px 0 10px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
  th { background: var(--panel2); font-weight: 600; }
  .pill { display: inline-block; font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--line); background: var(--panel2); color: var(--fg2); }
  details.steps, details.ctx-card, details.ev-card, details.aux-fold { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 8px 12px; }
  details.aux-fold { margin-bottom: 12px; }
  details > summary { cursor: pointer; font-size: 13px; color: var(--fg2); list-style-position: inside; }
  details.steps.tone-warn > summary { color: var(--warn); }
  .steps-summary { font-weight: 500; color: var(--fg); }
  .steps-list { list-style: none; padding: 8px 0 0; margin: 0; display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
  .step-item { padding: 4px 0; border-top: 1px solid var(--line); }
  .step-label { color: var(--fg); font-weight: 500; }
  .step-meta { color: var(--fg2); font-size: 12px; margin-left: 6px; }
  .step-io { margin-top: 6px; }
  .io-label { font-size: 11.5px; color: var(--fg2); margin: 6px 0 2px; font-weight: 600; }
  .io-label.err { color: var(--bad); }
  pre.io, pre.raw-fallback { margin: 0; padding: 10px 12px; background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; overflow-x: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  pre.io.err { border-color: var(--bad); }
  .ui-card { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); overflow: hidden; }
  .ui-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; background: var(--panel2); border-bottom: 1px solid var(--line); font-size: 13px; }
  .ui-title { font-weight: 600; }
  .ui-body { padding: 12px; }
  .att-chip { display: inline-flex; gap: 6px; align-items: baseline; padding: 5px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel2); font-size: 13px; width: fit-content; }
  .att-name { font-weight: 500; }
  .att-meta { color: var(--fg2); font-size: 12px; }
  .cite-card { border-left: 3px solid var(--accent); padding: 4px 12px; background: var(--panel2); border-radius: 0 8px 8px 0; }
  .cite-card blockquote { margin: 0; padding: 0; border: 0; color: var(--fg); font-size: 13.5px; white-space: pre-wrap; }
  .cite-author { color: var(--fg2); font-size: 12px; margin-top: 4px; }
  .cite-comment { margin-top: 6px; }
  .ev-card { padding: 8px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel2); font-size: 13px; }
  .ev-card.tone-bad { border-color: var(--bad); }
  .ev-card.tone-warn { border-color: var(--warn); }
  .aux { margin-bottom: 18px; }
  .plain-list { margin: 6px 0 0; padding-left: 20px; font-size: 13px; }
  .empty { color: var(--fg2); font-style: italic; margin: 0; }
  .hint { color: var(--fg2); font-size: 12px; margin: 20px 0 0; }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>${title}</h1>
      <div class="meta">${escapeHtml(kind)} · <code>${escapeHtml(record.uri)}</code><br />Captured ${escapeHtml(record.createdAt)} · expires ${escapeHtml(record.expiresAt)} · redacted</div>
    </div>
    <div class="actions">
      <a class="btn" href="${escapeHtml(links.mdUrl)}">Raw Markdown</a>
      <a class="btn" href="${escapeHtml(links.jsonUrl)}">Raw JSON</a>
    </div>
  </header>
  ${bodyHtml}
  <p class="hint">Agents: fetch <code>${escapeHtml(links.mdUrl)}</code> (or send <code>Accept: text/markdown</code>) for the plain report.</p>
</main>
</body>
</html>`;
}
