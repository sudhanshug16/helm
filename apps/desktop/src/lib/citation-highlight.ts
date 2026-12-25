/**
 * Exact-substring citation DOM capture, range resolution, comment highlighting, and jump-pulse choreography.
 * Modeled directly on T3 Code's `assistantTextSelection.ts` and `AssistantCitationSource.tsx`.
 */

import {
  createCitationTextSelector,
  findCitationText,
  type CitationTextSelector,
  type MessageCitation,
} from "./composer-quotes";

export type CitationSourceAnchor = {
  source: HTMLElement;
  range: Range;
  viewport: HTMLElement;
  /** Where Cite was clicked, relative to `source`. */
  clickedAt?: { x: number; y: number };
};

export type CapturedTranscriptCitation = {
  source: HTMLElement;
  range: Range;
  selector: CitationTextSelector;
  messageId?: string;
  author?: string;
};

const ROLE_AUTHORS: Record<string, string> = { owner: "You", agent: "Helm", system: "Helm" };

const CONTROL_SELECTOR = "button, input, textarea, select, [role=button], [contenteditable]";
const CHROME_SELECTOR = [
  "[data-citation-exclude]",
  ".code-card-bar",
  "[data-message-actions]",
  "[data-citation-card]",
  "[data-tool-calls-group]",
  "[data-live-tool-feed]",
  "[data-point-context]",
  "[data-view-context]",
  "[data-tab-ref]",
  "[data-composer]",
].join(", ");
const EXCLUDED_SELECTOR = `${CONTROL_SELECTOR}, ${CHROME_SELECTOR}, [hidden], [aria-hidden=true], script, style, template, noscript, svg`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

type TextChunk = { node: Text; start: number; end: number };

/** Extract selectable prose text + exact text-node spans from a message element (skipping chrome/buttons). */
export function readMessageText(root: HTMLElement): { text: string; chunks: TextChunk[] } {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  let length = 0;
  let separator = false;

  const append = (node: Text, text: string) => {
    if (separator && length > 0) {
      parts.push("\n");
      length += 1;
    }
    separator = false;
    chunks.push({ node, start: length, end: length + text.length });
    parts.push(text);
    length += text.length;
  };

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length > 0) append(text, text.data);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) return;
    const block = element.matches(BLOCK_SELECTOR);
    if (block || element.tagName === "BR") separator = true;
    for (const child of element.childNodes) visit(child);
    if (block) separator = true;
  };

  visit(root);
  return { text: parts.join(""), chunks };
}

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return element?.closest(EXCLUDED_SELECTOR) ?? null;
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  return (
    !range.collapsed &&
    root.contains(range.startContainer) &&
    root.contains(range.endContainer) &&
    excludedAncestor(range.startContainer) === null &&
    excludedAncestor(range.endContainer) === null
  );
}

function isUnselectable(text: Text): boolean {
  const element = text.parentElement;
  if (!element) return false;
  if (element.closest(EXCLUDED_SELECTOR)) return true;
  const view = element.ownerDocument?.defaultView;
  try {
    return !!view && view.getComputedStyle(element).userSelect === "none";
  } catch {
    return false;
  }
}

function selectedTextBoundary(range: Range, node: Node, last: boolean): Text | null {
  if (!range.intersectsNode(node)) return null;
  if (node.nodeType === 3) {
    const text = node as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    // Triple-click ranges can spill into unselectable chrome or the start of the next message.
    return start < end && !isUnselectable(text) ? text : null;
  }
  for (
    let child = last ? node.lastChild : node.firstChild;
    child !== null;
    child = last ? child.previousSibling : child.nextSibling
  ) {
    const boundary = selectedTextBoundary(range, child, last);
    if (boundary !== null) return boundary;
  }
  return null;
}

function authorOfArticle(article: HTMLElement): string | undefined {
  return article.dataset.messageAuthor ?? ROLE_AUTHORS[article.dataset.messageRole ?? ""];
}

/**
 * Capture the active text selection inside a transcript `viewport`.
 * Mirrors T3 Code's `captureAssistantTextSelection`: trims spillover from triple-click, skips chrome,
 * and computes exact normalized UTF-16 `start`/`end`/`prefix`/`suffix` for reliable later highlighting.
 * Also supports multi-message selections cleanly (leaving `author` undefined when crossing authors).
 */
export function captureTranscriptCitation(
  viewport: HTMLElement,
  selection: Selection | null,
): CapturedTranscriptCitation | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const rawRange = selection.getRangeAt(0).cloneRange();
  if (!viewport.contains(rawRange.commonAncestorContainer)) return null;
  for (const node of [rawRange.startContainer, rawRange.endContainer]) {
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    if (el?.closest("input, textarea, [contenteditable], [data-composer]")) return null;
  }

  const first = selectedTextBoundary(rawRange, rawRange.commonAncestorContainer, false);
  const last = selectedTextBoundary(rawRange, rawRange.commonAncestorContainer, true);
  if (first === null || last === null) return null;

  const firstSource = first.parentElement?.closest<HTMLElement>("[data-citation-source], article[data-message-role]");
  const lastSource = last.parentElement?.closest<HTMLElement>("[data-citation-source], article[data-message-role]");
  if (!firstSource || !viewport.contains(firstSource)) return null;

  // Trim endpoints to the actual selectable text nodes (fixes triple-click landing at next message offset 0).
  const range = rawRange;
  range.setStart(first, first === range.startContainer ? range.startOffset : 0);
  range.setEnd(last, last === range.endContainer ? range.endOffset : last.length);

  if (lastSource === firstSource) {
    if (!isUsableRange(firstSource, range)) return null;
    const stream = readMessageText(firstSource);
    let rawStart: number | null = null;
    let rawEnd = 0;
    for (const chunk of stream.chunks) {
      if (!range.intersectsNode(chunk.node)) continue;
      const start = range.startContainer === chunk.node ? range.startOffset : 0;
      const end = range.endContainer === chunk.node ? range.endOffset : chunk.end - chunk.start;
      if (start === end) continue;
      rawStart ??= chunk.start + start;
      rawEnd = chunk.start + end;
    }
    if (rawStart === null) return null;
    const selector = createCitationTextSelector(stream.text, rawStart, rawEnd);
    if (!selector) return null;
    const messageId = firstSource.dataset.citationSource || firstSource.id || undefined;
    const author = authorOfArticle(firstSource);
    return { source: firstSource, range, selector, messageId, author };
  }

  // Cross-message selection: allow citing the selected text, attributed only if every crossed message shares an author.
  const text = selection.toString();
  if (!text.trim()) return null;
  const articles = [...viewport.querySelectorAll<HTMLElement>("article[data-message-role]")].filter((article) => {
    if (!range.intersectsNode(article)) return false;
    return selectedTextBoundary(range, article, false) !== null;
  });
  const author = authorOfArticle(firstSource);
  const sharedAuthor = author && articles.length > 0 && articles.every((a) => authorOfArticle(a) === author) ? author : undefined;
  const messageId = firstSource.dataset.citationSource || firstSource.id || undefined;
  return {
    source: firstSource,
    range,
    selector: { text, start: 0, end: text.length, prefix: "", suffix: "" },
    messageId,
    author: sharedAuthor,
  };
}

function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index! +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

/** Resolve a citation back to the exact DOM Range inside `root` (`article[data-citation-source]`). */
export function resolveCitationRange(
  root: HTMLElement,
  selector: Pick<MessageCitation, "text" | "prefix" | "suffix">,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  const stream = readMessageText(root);
  const match = findCitationText(stream.text, selector);
  if (match === null) return null;

  const start = rawTextOffset(stream.text, match.start);
  const end = rawTextOffset(stream.text, match.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  const last = stream.chunks.findLast((chunk) => chunk.start < end);
  if (first === undefined || last === undefined) return null;

  const range = root.ownerDocument.createRange();
  range.setStart(first.node, Math.max(0, start - first.start));
  range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  return isUsableRange(root, range) ? range : null;
}

/** Locate the live DOM source + exact Range for a citation within `scope` (a chat pane or document). */
export function findCitationSourceAnchor(
  scope: ParentNode,
  citation: Pick<MessageCitation, "messageId" | "text" | "prefix" | "suffix">,
): CitationSourceAnchor | null {
  if (!citation.messageId) return null;
  const sources = [...scope.querySelectorAll<HTMLElement>("[data-citation-source], article[data-message-role]")];
  const source = sources.find((el) => el.dataset.citationSource === citation.messageId || el.id === citation.messageId);
  const viewport = source?.closest<HTMLElement>("[data-citation-viewport], [data-thread-transcript]");
  if (!source || !viewport) return null;
  const range = resolveCitationRange(source, citation);
  return range ? { source, range, viewport } : null;
}

/** Where the floating comment editor attaches on a source passage; its in-view check uses the same rect. */
export function resolveCommentAnchorRect({ source, range, clickedAt }: CitationSourceAnchor): {
  left: number; top: number; right: number; bottom: number; width: number; height: number;
} {
  const bounds = source.getBoundingClientRect();
  if (clickedAt) {
    const x = bounds.left + clickedAt.x;
    const y = bounds.top + clickedAt.y;
    return { left: x, top: y, right: x, bottom: y, width: 0, height: 0 };
  }
  const rects = range.getClientRects?.();
  const rect = rects && rects.length > 0 ? rects.item(rects.length - 1)! : range.getBoundingClientRect();
  // Code blocks and tables scroll sideways; clamp horizontal anchor to the message's visible bounds.
  const left = Math.min(Math.max(rect.left, bounds.left), bounds.right);
  const right = Math.max(Math.min(rect.right, bounds.right), left);
  return { left, top: rect.top, right, bottom: rect.top + rect.height, width: right - left, height: rect.height };
}

/* ------------------ CSS Custom Highlight API: Commenting ------------------- */

export const COMMENT_HIGHLIGHT_NAME = "helm-citation-comment";
export const JUMP_HIGHLIGHT_NAME = "helm-citation-jump";
const CITATION_HIGHLIGHT_OPACITY = "--helm-citation-highlight-opacity";

const CITATION_PULSE_DURATION_MS = 650;
const CITATION_HIGHLIGHT_HOLD_MS = 1575;
const CITATION_HIGHLIGHT_FADE_MS = 450;
const CITATION_HIGHLIGHT_TOTAL_MS =
  1.5 * CITATION_PULSE_DURATION_MS + CITATION_HIGHLIGHT_HOLD_MS + CITATION_HIGHLIGHT_FADE_MS;

const FALLBACK_FLASH_CLASSES = ["jump-highlight", "ring-2", "ring-info/50", "bg-info-soft"] as const;
const FALLBACK_FLASH_MS = 1600;

type HighlightRegistryLike = {
  get: (name: string) => HighlightLike | undefined;
  set: (name: string, value: HighlightLike) => void;
  delete: (name: string) => boolean;
};
type HighlightLike = {
  add: (range: AbstractRange) => void;
  delete: (range: AbstractRange) => boolean;
  readonly size: number;
};

function getHighlightSupport(view: Window | null) {
  if (!view) return null;
  const css = (view as unknown as { CSS?: { highlights?: HighlightRegistryLike } }).CSS;
  const HighlightCtor = (view as unknown as { Highlight?: new (...ranges: AbstractRange[]) => HighlightLike }).Highlight;
  if (!css?.highlights || !HighlightCtor) return null;
  return { registry: css.highlights, HighlightCtor };
}

/**
 * Keeps the cited text range highlighted via `::highlight(helm-citation-comment)` while the
 * floating comment editor is open, and repairs or notifies if the DOM changes or disconnects.
 */
export function observeCitationCommentHighlight({
  anchor,
  citation,
  onUnavailable,
}: {
  anchor: CitationSourceAnchor;
  citation: Pick<MessageCitation, "text" | "prefix" | "suffix">;
  onUnavailable: () => void;
}): () => void {
  const { source, range, viewport } = anchor;
  const view = source.ownerDocument.defaultView;
  const support = getHighlightSupport(view);
  let highlight: HighlightLike | null = null;
  let stopped = false;

  const MutationObserverCtor =
    view?.MutationObserver ?? (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);
  let observer: MutationObserver | null = null;

  const dispose = () => {
    if (stopped) return;
    stopped = true;
    observer?.disconnect();
    if (!highlight || !support) return;
    highlight.delete(range);
    if (highlight.size === 0 && support.registry.get(COMMENT_HIGHLIGHT_NAME) === highlight) {
      support.registry.delete(COMMENT_HIGHLIGHT_NAME);
    }
  };

  const unavailable = () => {
    if (stopped) return;
    dispose();
    onUnavailable();
  };

  const validate = (sourceChanged: boolean): boolean => {
    if (!source.isConnected || !viewport.contains(source)) {
      unavailable();
      return false;
    }
    if (
      sourceChanged ||
      range.collapsed ||
      !source.contains(range.startContainer) ||
      !source.contains(range.endContainer)
    ) {
      const repaired = resolveCitationRange(source, citation);
      if (!repaired) {
        unavailable();
        return false;
      }
      range.setStart(repaired.startContainer, repaired.startOffset);
      range.setEnd(repaired.endContainer, repaired.endOffset);
    }
    return true;
  };

  if (MutationObserverCtor) {
    observer = new MutationObserverCtor((records) => {
      if (stopped) return;
      const sourceChanged = records.some((record) => source.contains(record.target));
      validate(sourceChanged);
    });
  }

  if (!validate(false)) return dispose;
  if (support) {
    const existing = support.registry.get(COMMENT_HIGHLIGHT_NAME);
    highlight = existing ?? new support.HighlightCtor();
    highlight.add(range);
    if (!existing) support.registry.set(COMMENT_HIGHLIGHT_NAME, highlight);
  }
  observer?.observe(viewport, { childList: true, subtree: true, characterData: true });
  return dispose;
}

/**
 * Smoothly jump to a cited message and pulse-highlight the exact quoted substring via
 * `::highlight(helm-citation-jump)` (exact T3 Code double-pulse → hold → fade choreography).
 * Falls back cleanly to a message-level `jump-highlight` flash if `CSS.highlights` isn't available
 * or the quoted substring can't be resolved. Returns a disposer to cancel early.
 */
export function pulseCitationHighlight({
  source,
  citation,
}: {
  source: HTMLElement;
  citation?: Pick<MessageCitation, "text" | "prefix" | "suffix">;
}): () => void {
  const doc = source.ownerDocument;
  const view = doc.defaultView ?? window;
  const reducedMotion = typeof view.matchMedia === "function"
    && view.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const range = citation ? resolveCitationRange(source, citation) : null;

  // Scroll the exact range into view when inside a tall message, otherwise scroll the message itself.
  const scrollTarget = source.closest<HTMLElement>("[data-citation-viewport], [data-thread-transcript]");
  if (range && scrollTarget && scrollTarget.clientHeight > 0) {
    const rangeRect = range.getBoundingClientRect();
    const scrollRect = scrollTarget.getBoundingClientRect();
    if (rangeRect.height > 0 && scrollRect.height > 0) {
      const targetTop = Math.max(
        0,
        Math.min(
          scrollTarget.scrollHeight - scrollTarget.clientHeight,
          scrollTarget.scrollTop + rangeRect.top - scrollRect.top - Math.min(120, scrollTarget.clientHeight / 3),
        ),
      );
      if (typeof scrollTarget.scrollTo === "function") {
        scrollTarget.scrollTo({ top: targetTop, behavior: reducedMotion ? "auto" : "smooth" });
      } else {
        scrollTarget.scrollTop = targetTop;
      }
    } else {
      source.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
    }
  } else {
    source.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
  }

  const support = getHighlightSupport(view);
  let stopped = false;
  let highlighted: HighlightLike | null = null;
  let pulseAnimation: Animation | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const dispose = () => {
    if (stopped) return;
    stopped = true;
    doc.removeEventListener("keydown", onKeyDown);
    if (pulseAnimation) {
      pulseAnimation.cancel();
      pulseAnimation = null;
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (highlighted && support?.registry.get(JUMP_HIGHLIGHT_NAME) === highlighted) {
      support.registry.delete(JUMP_HIGHLIGHT_NAME);
    }
    highlighted = null;
    source.classList.remove(...FALLBACK_FLASH_CLASSES);
    delete source.dataset.citationHighlighted;
    source.style.removeProperty(CITATION_HIGHLIGHT_OPACITY);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
      dispose();
    }
  };
  doc.addEventListener("keydown", onKeyDown);

  if (range && support) {
    highlighted = new support.HighlightCtor(range);
    support.registry.set(JUMP_HIGHLIGHT_NAME, highlighted);
    source.dataset.citationHighlighted = "true";

    const at = (ms: number) => ms / CITATION_HIGHLIGHT_TOTAL_MS;
    const holdEnd = at(CITATION_HIGHLIGHT_TOTAL_MS - CITATION_HIGHLIGHT_FADE_MS);

    if (typeof source.animate === "function") {
      try {
        pulseAnimation = source.animate(
          reducedMotion
            ? [
                { offset: 0, [CITATION_HIGHLIGHT_OPACITY]: 1 },
                { offset: holdEnd, [CITATION_HIGHLIGHT_OPACITY]: 1 },
                { offset: 1, [CITATION_HIGHLIGHT_OPACITY]: 0 },
              ]
            : [
                { offset: 0, [CITATION_HIGHLIGHT_OPACITY]: 0 },
                { offset: at(CITATION_PULSE_DURATION_MS * 0.5), [CITATION_HIGHLIGHT_OPACITY]: 1 },
                { offset: at(CITATION_PULSE_DURATION_MS), [CITATION_HIGHLIGHT_OPACITY]: 0 },
                { offset: at(CITATION_PULSE_DURATION_MS * 1.5), [CITATION_HIGHLIGHT_OPACITY]: 1 },
                { offset: holdEnd, [CITATION_HIGHLIGHT_OPACITY]: 1 },
                { offset: 1, [CITATION_HIGHLIGHT_OPACITY]: 0 },
              ],
          { duration: CITATION_HIGHLIGHT_TOTAL_MS, easing: "ease-in-out" },
        );
        pulseAnimation.id = "helm-citation-pulse";
        void pulseAnimation.finished.then(() => dispose(), () => {});
        return dispose;
      } catch {
        // Fall through to timer-based cleanup if WAAPI rejects custom property keyframes.
      }
    }
    fallbackTimer = setTimeout(dispose, CITATION_HIGHLIGHT_TOTAL_MS);
    return dispose;
  }

  // Fallback when CSS.highlights is unavailable (e.g. Happy-DOM) or exact range wasn't matched.
  source.classList.add(...FALLBACK_FLASH_CLASSES);
  source.dataset.citationHighlighted = "true";
  fallbackTimer = setTimeout(dispose, FALLBACK_FLASH_MS);
  return dispose;
}
