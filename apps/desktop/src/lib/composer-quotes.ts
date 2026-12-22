import { useEffect, useRef, useSyncExternalStore } from "react";
import { MAX_STORED_DRAFT_LENGTH } from "./drafts";

/** A passage of the chat quoted in an unsent message. */
export interface ComposerQuote {
  id: string;
  text: string;
  /** Who wrote it, as the transcript names them (`You`, `Helm`). */
  author?: string;
  messageId?: string;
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
    return Array.isArray(items) ? items.filter((item) => typeof item?.id === "string" && typeof item.text === "string") : [];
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
  // The time keeps ids apart from ones restored after a reload.
  setItems(key, [...getQuoteDrafts(key), { ...quote, id: `quote_${Date.now().toString(36)}_${++nextId}` }]);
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

/** The message to send: each quote as a blockquote, then what was typed. */
export function formatQuotesForMessage(items: readonly Pick<ComposerQuote, "text">[], body: string): string {
  return [...items.filter((item) => item.text.trim()).map((item) => blockquote(item.text)), body.trim()].filter(Boolean).join("\n\n");
}
