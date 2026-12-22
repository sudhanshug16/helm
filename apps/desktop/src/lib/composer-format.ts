/**
 * Markdown editing for the chat composer, as pure functions over the field's text and selection: toggling
 * formats, turning a pasted URL into a link, continuing lists and quotes, and indenting.
 */

export interface ComposerTextState { value: string; start: number; end: number }

export type FormatAction = "bold" | "italic" | "strike" | "code" | "codeblock" | "bullet" | "ordered" | "quote" | "link";

/* --------------------------------- shared --------------------------------- */

/** Replace `[from, to)` with `text` and select `[start, end]` of the result. */
const splice = (value: string, from: number, to: number, text: string, start: number, end = start): ComposerTextState =>
  ({ value: value.slice(0, from) + text + value.slice(to), start, end });

/** The selection without the whitespace at its edges (`** bold **` is not bold); all-whitespace selections stay as they are. */
function trimSelection({ value, start, end }: ComposerTextState): [number, number] {
  const text = value.slice(start, end);
  if (!text.trim()) return [start, end];
  return [start + (text.length - text.trimStart().length), end - (text.length - text.trimEnd().length)];
}

const lineStart = (value: string, at: number) => value.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (value: string, at: number) => {
  const next = value.indexOf("\n", at);
  return next < 0 ? value.length : next;
};

/** The whole lines a selection touches. Ending right after a line break doesn't count as touching the next line. */
function selectedLines({ value, start, end }: ComposerTextState): { from: number; to: number; lines: string[] } {
  const last = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const from = lineStart(value, start);
  const to = lineEnd(value, last);
  return { from, to, lines: value.slice(from, to).split("\n") };
}

/** Rewrite the start of each line (`lead` characters become `text`), keeping the selection on the same text. */
function editLines(state: ComposerTextState, edit: (line: string, index: number) => { lead: number; text: string }): ComposerTextState {
  const { from, to, lines } = selectedLines(state);
  let offset = from;
  let shift = 0;
  let { start, end } = state;
  const next = lines.map((line, index) => {
    const { lead, text } = edit(line, index);
    const map = (at: number) => shift + (at - offset <= lead ? offset + text.length : at + text.length - lead);
    if (state.start >= offset && state.start <= offset + line.length) start = map(state.start);
    if (state.end >= offset && state.end <= offset + line.length) end = map(state.end);
    offset += line.length + 1;
    shift += text.length - lead;
    return text + line.slice(lead);
  }).join("\n");
  if (state.end > to) end = state.end + shift;
  return splice(state.value, from, to, next, start, end);
}

/* ------------------------------ fenced blocks ------------------------------ */

interface Fence {
  /** Of the opening fence line. */
  start: number;
  /** Of the text between the fences; `contentEnd` is before its last line break. */
  contentStart: number; contentEnd: number;
  /** After the closing fence line, or the end of the text while it is still open. */
  end: number;
}

function findFences(value: string): Fence[] {
  const fences: Fence[] = [];
  let open: { start: number; contentStart: number; marker: string } | undefined;
  let offset = 0;
  for (const line of value.split("\n")) {
    const next = offset + line.length + 1;
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (match && !open && !(match[1]![0] === "`" && match[2]!.includes("`"))) {
      open = { start: offset, contentStart: Math.min(next, value.length), marker: match[1]! };
    } else if (match && open && match[1]![0] === open.marker[0] && match[1]!.length >= open.marker.length && !match[2]!.trim()) {
      fences.push({ start: open.start, contentStart: open.contentStart, contentEnd: Math.max(open.contentStart, offset - 1), end: offset + line.length });
      open = undefined;
    }
    offset = next;
  }
  if (open) fences.push({ start: open.start, contentStart: open.contentStart, contentEnd: value.length, end: value.length });
  return fences;
}

/** Whether the selection is on the lines between two fences (or below one that isn't closed yet). */
const inCode = ({ value, start, end }: ComposerTextState) =>
  findFences(value).some((fence) => start >= fence.contentStart && end <= fence.contentEnd && fence.contentStart > fence.start && value[fence.contentStart - 1] === "\n");

function toggleCodeBlock(state: ComposerTextState): ComposerTextState {
  const { value, start, end } = state;
  const fence = findFences(value).find((item) => start >= item.start && end <= item.end);
  if (fence) {
    const content = value.slice(fence.contentStart, fence.contentEnd);
    const clamp = (at: number) => fence.start + Math.min(Math.max(at - fence.contentStart, 0), content.length);
    // With the fences selected too, the whole content stays selected.
    return start < fence.contentStart && end > fence.contentEnd
      ? splice(value, fence.start, fence.end, content, fence.start, fence.start + content.length)
      : splice(value, fence.start, fence.end, content, clamp(start), clamp(end));
  }
  const content = value.slice(start, end).replace(/^\n+|\n+$/g, "");
  // Code that itself contains fences needs a longer one around it.
  const ticks = "`".repeat(Math.max(3, ...[...content.matchAll(/`{3,}/g)].map((match) => match[0].length + 1)));
  const lead = `${start > 0 && value[start - 1] !== "\n" ? "\n" : ""}${ticks}\n`;
  const trail = `\n${ticks}${end < value.length && value[end] !== "\n" ? "\n" : ""}`;
  return splice(value, start, end, lead + content + trail, start + lead.length, start + lead.length + content.length);
}

/* ------------------------------ inline markers ------------------------------ */

interface InlineMark {
  char: string; size: number;
  /** Whether a run of `count` markers on both sides includes this format: `***` is bold and italic, `**` only bold. */
  on: (count: number) => boolean;
}

const INLINE: Record<"bold" | "italic" | "strike" | "code", InlineMark> = {
  bold: { char: "*", size: 2, on: (count) => count === 2 || count === 3 },
  italic: { char: "*", size: 1, on: (count) => count === 1 || count === 3 },
  strike: { char: "~", size: 2, on: (count) => count === 2 },
  code: { char: "`", size: 1, on: (count) => count === 1 },
};

function runBefore(value: string, at: number, char: string) {
  let count = 0;
  while (value[at - count - 1] === char) count++;
  return count;
}
function runAfter(value: string, at: number, char: string) {
  let count = 0;
  while (value[at + count] === char) count++;
  return count;
}

/** Runs of `mark` in `text` that can open or close it (ones with spaces around, like `2 * 3`, can't). */
function markRuns(text: string, mark: InlineMark): { at: number; count: number }[] {
  const runs: { at: number; count: number }[] = [];
  for (let at = 0; at < text.length; at++) {
    const count = runAfter(text, at, mark.char);
    if (!count) continue;
    if (mark.on(count) && (/\S/.test(text[at - 1] ?? " ") || /\S/.test(text[at + count] ?? " "))) runs.push({ at, count });
    at += count;
  }
  return runs;
}

function toggleInline(state: ComposerTextState, mark: InlineMark): ComposerTextState {
  const { value } = state;
  const marker = mark.char.repeat(mark.size);
  let [start, end] = trimSelection(state);

  if (start === end) {
    const before = runBefore(value, start, mark.char);
    const after = runAfter(value, start, mark.char);
    if (mark.on(Math.min(before, after))) return splice(value, start - mark.size, start + mark.size, "", start - mark.size);
    // At the end of formatted text: step out of it, so ⌘B text ⌘B types bold text and goes on after it.
    if (!before && mark.on(after) && markRuns(value.slice(lineStart(value, start), start), mark).length % 2 === 1) {
      return { value, start: start + mark.size, end: start + mark.size };
    }
    return splice(value, start, start, marker + marker, start + mark.size);
  }

  // Markers at the selection's edges count like the ones right outside it.
  const text = value.slice(start, end);
  const edge = Math.min(runAfter(text, 0, mark.char), runBefore(text, text.length, mark.char));
  if (edge * 2 < text.length) { start += edge; end -= edge; }

  let core = value.slice(start, end);
  const wrapped = mark.on(Math.min(runBefore(value, start, mark.char), runAfter(value, end, mark.char)));
  // Already partly formatted (`**a** and **b**`): the pairs inside give way to one around everything.
  const inner = markRuns(core, mark);
  const partial = inner.length > 0 && inner.length % 2 === 0;
  // In `**a** and **b**` the outer markers belong to the inner ones, unlike in `*a **b** c*`.
  const firstCloses = partial && wrapped && /\S/.test(core[inner[0]!.at - 1] ?? " ");
  if (wrapped && !(partial && firstCloses)) return splice(value, start - mark.size, end + mark.size, core, start - mark.size, end - mark.size);
  if (partial) for (const { at } of [...inner].reverse()) core = core.slice(0, at) + core.slice(at + mark.size);
  const around = wrapped ? "" : marker;
  return splice(value, start, end, around + core + around, start + around.length, start + around.length + core.length);
}

/* ------------------------------ line prefixes ------------------------------ */

/** Quote markers and indentation before a list marker. */
const LEAD = String.raw`(?:[ \t]*>)*[ \t]*`;
const BULLET = new RegExp(`^(${LEAD})[-*+][ \\t]+`);
const ORDERED = new RegExp(`^(${LEAD})\\d+[.)][ \\t]+`);
const QUOTE = /^([ \t]*)>[ \t]?/;

function toggleList(state: ComposerTextState, kind: "bullet" | "ordered"): ComposerTextState {
  const { lines } = selectedLines(state);
  const own = kind === "bullet" ? BULLET : ORDERED;
  // Blank lines between items stay blank; a single blank line starts a list.
  const applies = (line: string) => lines.length === 1 || !!line.trim();
  const remove = lines.filter(applies).every((line) => own.test(line));
  const counters: { indent: number; count: number }[] = [];
  return editLines(state, (line) => {
    if (!applies(line)) return { lead: 0, text: "" };
    const match = BULLET.exec(line) ?? ORDERED.exec(line);
    const lead = match?.[1] ?? new RegExp(`^${LEAD}`).exec(line)![0];
    if (remove) return { lead: match![0].length, text: lead };
    let marker = "- ";
    if (kind === "ordered") {
      // Nested items are numbered on their own.
      while (counters.length && counters.at(-1)!.indent > lead.length) counters.pop();
      if (counters.at(-1)?.indent !== lead.length) counters.push({ indent: lead.length, count: 0 });
      marker = `${++counters.at(-1)!.count}. `;
    }
    return { lead: match?.[0].length ?? lead.length, text: lead + marker };
  });
}

function toggleQuote(state: ComposerTextState): ComposerTextState {
  const { lines } = selectedLines(state);
  const remove = lines.every((line) => QUOTE.test(line));
  return editLines(state, (line) => {
    if (!remove) return { lead: 0, text: "> " };
    const match = QUOTE.exec(line)!;
    return { lead: match[0].length, text: match[1]! };
  });
}

/* ---------------------------------- links ---------------------------------- */

/** A Markdown link, not an image; URLs may contain balanced parentheses. */
const LINK = /(?<!!)\[([^[\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g;
/** Also matches the bare `https://` a new link starts out with. */
const URL_LIKE = /^https?:\/\/\S*$/i;

function toggleLink(state: ComposerTextState): ComposerTextState {
  const { value } = state;
  const [start, end] = trimSelection(state);
  const text = value.slice(start, end);
  for (const match of value.matchAll(LINK)) {
    const from = match.index;
    const to = from + match[0].length;
    if (start === end ? start > from && end < to : start >= from && end <= to) return splice(value, from, to, match[1]!, from, from + match[1]!.length);
  }
  if (!text) return splice(value, start, end, "[text](https://)", start + 1, start + 5);
  if (URL_LIKE.test(text)) return splice(value, start, end, `[](${text})`, start + 1);
  const url = start + text.length + 3;
  return splice(value, start, end, `[${text}](https://)`, url, url + "https://".length);
}

/** Pasting a URL over selected text links that text; `undefined` for any other paste. */
export function pasteUrlAsLink(state: ComposerTextState, pastedText: string): ComposerTextState | undefined {
  const { value } = state;
  const [start, end] = trimSelection(state);
  const text = value.slice(start, end);
  const url = pastedText.trim();
  if (!text.trim() || !/^https?:\/\/\S+$/i.test(url) || URL_LIKE.test(text) || /\n\s*\n/.test(text) || inCode(state)) return undefined;
  try { new URL(url); } catch { return undefined; }
  // An unbalanced `)` would end the link early.
  const target = new RegExp(`^${String.raw`(?:[^()]|\([^()]*\))*`}$`).test(url) ? url : url.replace(/\(/g, "%28").replace(/\)/g, "%29");
  const link = `[${text}](${target})`;
  return splice(value, start, end, link, start + link.length);
}

/* ------------------------------- entry points ------------------------------- */

/** Toggle `action` on the selection (or at the caret). */
export function applyComposerFormat(state: ComposerTextState, action: FormatAction): ComposerTextState {
  switch (action) {
    case "codeblock": return toggleCodeBlock(state);
    case "bullet": case "ordered": return toggleList(state, action);
    case "quote": return toggleQuote(state);
    case "link": return toggleLink(state);
    default: return toggleInline(state, INLINE[action]);
  }
}

/**
 * A new line inside a list or quote continues it (numbers count up); on an item that is still empty it ends the
 * list instead. `undefined` anywhere else: insert a normal line break.
 */
export function continueMarkdownOnNewline(state: ComposerTextState): ComposerTextState | undefined {
  if (inCode(state)) return undefined;
  const { value, start, end } = state;
  const from = lineStart(value, start);
  const before = value.slice(from, start);
  const list = /^([ \t]*[-*+][ \t]+)(.*)$/.exec(before);
  const ordered = /^([ \t]*)(\d+)(\.[ \t]+)(.*)$/.exec(before);
  const quote = /^((?:[ \t]*>)+[ \t]?)(.*)$/.exec(before);
  const [prefix, content] = list ? [list[1]!, list[2]!]
    : ordered ? [`${ordered[1]}${Number(ordered[2]) + 1}${ordered[3]}`, ordered[4]!]
    : quote ? [quote[1]!.trimEnd() + " ", quote[2]!] : [];
  if (prefix === undefined || content === undefined) return undefined;
  const to = lineEnd(value, end);
  if (!content.trim() && !value.slice(end, to).trim()) return splice(value, from, to, "", from);
  return splice(value, start, end, `\n${prefix}`, start + 1 + prefix.length);
}

/**
 * Tab / Shift+Tab: indent or outdent list items and code by two spaces. `undefined` for other text, where Tab
 * keeps moving the focus.
 */
export function indentComposerLines(state: ComposerTextState, outdent: boolean): ComposerTextState | undefined {
  const { lines } = selectedLines(state);
  const filled = lines.filter((line) => line.trim());
  const list = filled.length > 0 && filled.every((line) => /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/.test(line));
  if (!list && !inCode(state)) return undefined;
  return editLines(state, (line) => {
    if (outdent) return { lead: /^(?:\t| {0,2})/.exec(line)![0].length, text: "" };
    return { lead: 0, text: line.trim() || lines.length === 1 ? "  " : "" };
  });
}
