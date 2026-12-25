import { useEffect, useRef, useSyncExternalStore } from "react";
import { MAX_STORED_DRAFT_LENGTH } from "./drafts";

/** A passage of the chat quoted in an unsent message. */
export interface ComposerQuote {
  id: string;
  text: string;
  /** Who wrote it, as the transcript names them (`You`, `Helm`). */
  author?: string;
  messageId?: string;
  /** Optional user note/annotation attached to this specific quote. */
  comment?: string;
}

export const QUOTE_STORAGE_PREFIX = "helm.quotes.";

const NONE: readonly ComposerQuote[] = [];
/** By draft key, like the unsent text in `lib/drafts`; mirrored (best effort) to this window's `sessionStorage`. */
const quotes = new Map<string, readonly ComposerQuote[]>();
const listeners = new Set<() => void>();
/** Keys of composers without a draft key: they never outlive the component, so they aren't mirrored. */
const LOCAL_PREFIX = "local:";
let restored = false;
let nextId = 0;

function storage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined; // Storage can be disabled outright.
  }
}

function parse(raw: string | null): ComposerQuote[] {
  try {
    const items: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(items)) return [];
    const valid: ComposerQuote[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.text !== "string") continue;
      const quote: ComposerQuote = { id: item.id, text: item.text };
      if (typeof item.author === "string") quote.author = item.author;
      if (typeof item.messageId === "string") quote.messageId = item.messageId;
      if (typeof item.comment === "string" && item.comment.trim()) quote.comment = item.comment.trim();
      valid.push(quote);
    }
    return valid;
  } catch {
    return [];
  }
}

/** Once, on first use: bring back what this window mirrored before a reload. */
function restore() {
  if (restored) return;
  const store = storage();
  if (!store) return;
  restored = true;
  try {
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i);
      if (!name?.startsWith(QUOTE_STORAGE_PREFIX)) continue;
      const key = name.slice(QUOTE_STORAGE_PREFIX.length);
      const items = parse(store.getItem(name));
      if (items.length && !quotes.has(key)) quotes.set(key, items);
    }
  } catch { /* Memory still works. */ }
}

function setItems(key: string, items: readonly ComposerQuote[]) {
  if (items.length) quotes.set(key, items);
  else quotes.delete(key);
  if (!key.startsWith(LOCAL_PREFIX)) {
    try {
      const raw = JSON.stringify(items);
      if (items.length && raw.length <= MAX_STORED_DRAFT_LENGTH) storage()?.setItem(QUOTE_STORAGE_PREFIX + key, raw);
      else storage()?.removeItem(QUOTE_STORAGE_PREFIX + key);
    } catch { /* Quota or disabled storage: the quotes still live in memory. */ }
  }
  for (const listener of [...listeners]) listener();
}

export function getQuoteDrafts(key: string): readonly ComposerQuote[] {
  restore();
  return quotes.get(key) ?? NONE;
}

export function addQuoteDraft(key: string, quote: Omit<ComposerQuote, "id">): void {
  if (!quote.text.trim()) return;
  const trimmedComment = quote.comment?.trim();
  const next: ComposerQuote = {
    id: `quote_${Date.now().toString(36)}_${++nextId}`,
    text: quote.text,
    ...(quote.author !== undefined && { author: quote.author }),
    ...(quote.messageId !== undefined && { messageId: quote.messageId }),
    ...(trimmedComment ? { comment: trimmedComment } : {}),
  };
  // The time keeps ids apart from ones restored after a reload.
  setItems(key, [...getQuoteDrafts(key), next]);
}

export function updateQuoteComment(key: string, id: string, comment: string): void {
  const items = getQuoteDrafts(key);
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return;
  const trimmed = comment.trim();
  const current = items[index]!;
  if ((current.comment ?? "") === trimmed) return;
  const updated: ComposerQuote = {
    id: current.id,
    text: current.text,
    ...(current.author !== undefined && { author: current.author }),
    ...(current.messageId !== undefined && { messageId: current.messageId }),
    ...(trimmed ? { comment: trimmed } : {}),
  };
  const next = [...items];
  next[index] = updated;
  setItems(key, next);
}

export const removeQuoteDraft = (key: string, id: string): void => clearQuoteDrafts(key, [id]);

/** Drop some of a draft's quotes (all without `ids`), e.g. the ones that were just sent. */
export function clearQuoteDrafts(key: string, ids?: readonly string[]): void {
  const items = getQuoteDrafts(key);
  const kept = ids ? items.filter((item) => !ids.includes(item.id)) : NONE;
  if (kept.length !== items.length) setItems(key, kept);
}

/** Hand a draft's quotes over to another key, along with its text (`moveDraft`). */
export function moveQuoteDrafts(from: string, to: string): void {
  const items = getQuoteDrafts(from);
  if (from === to || !items.length) return;
  clearQuoteDrafts(from);
  setItems(to, [...getQuoteDrafts(to), ...items]);
}

export function clearAllQuoteDrafts(): void {
  restore();
  for (const key of [...quotes.keys()]) clearQuoteDrafts(key);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The quotes of the draft under `key`; without one they belong to the calling component and go with it. */
export function useQuoteDrafts(key: string | undefined): { key: string; items: readonly ComposerQuote[] } {
  const own = useRef<string>(undefined);
  own.current ??= `${LOCAL_PREFIX}${++nextId}`;
  const local = own.current;
  const actual = key ?? local;
  const read = () => getQuoteDrafts(actual);
  const items = useSyncExternalStore(subscribe, read, read);
  useEffect(() => () => clearQuoteDrafts(local), [local]);
  return { key: actual, items };
}

/** `text` as a Markdown blockquote: its lines are kept, runs of blank lines collapse to one. */
function blockquote(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[^\S\n]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim()
    .split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
}

function hasBodyCitationRef(body: string, count: number): boolean {
  if (!body || count <= 0) return false;
  for (let i = 1; i <= count; i++) {
    if (new RegExp(`\\[${i}\\](?!\\()`).test(body)) return true;
  }
  return false;
}

/**
 * The message to send: each quote as a blockquote, then what was typed.
 * Plain quotes without comments or `[i]` references emit plain blockquotes (`> q1\n\n> q2\n\nbody`).
 * When any quote has a comment or `body` cites `[1]`, `[2]`, …, each quote stays clearly bound to its note/index.
 */
export function formatQuotesForMessage(items: readonly Pick<ComposerQuote, "text" | "comment">[], body: string): string {
  const valid = items.filter((item) => item.text.trim());
  const trimmedBody = body.trim();
  if (!valid.length) return trimmedBody;

  const hasComment = valid.some((item) => !!item.comment?.trim());
  const hasRef = hasBodyCitationRef(trimmedBody, valid.length);
  if (!hasComment && !hasRef) {
    return [...valid.map((item) => blockquote(item.text)), trimmedBody].filter(Boolean).join("\n\n");
  }

  const numbered = hasRef || valid.length > 1;
  const blocks = valid.map((item, idx) => {
    const quoted = blockquote(item.text);
    const note = item.comment?.replace(/\r\n?/g, "\n").trim();
    const parts: string[] = [];
    if (numbered) parts.push(`[${idx + 1}]`);
    parts.push(quoted);
    if (note) parts.push(`Note: ${note}`);
    return parts.join("\n");
  });
  return [...blocks, trimmedBody].filter(Boolean).join("\n\n");
}
