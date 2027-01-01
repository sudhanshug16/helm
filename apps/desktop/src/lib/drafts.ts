import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { newId, type MessageId, type TaskId } from "@helm/protocol";

/**
 * Unsent text that outlives the component it was typed in: half-written messages, quick-add tasks, filters
 * and form edits survive section changes, chat switches and a window reload, until they are sent, saved or
 * cancelled. Kept in memory and mirrored (best effort) to this window's `sessionStorage`.
 *
 * NEVER put a secret, password or token in here: those inputs keep plain component state.
 */

export const DRAFT_STORAGE_PREFIX = "helm.draft.";
/** Least recently edited drafts beyond this are dropped (never one that is on screen). */
export const MAX_DRAFTS = 200;
/** Longer drafts stay in memory only, so a huge paste can't exhaust the storage quota. */
export const MAX_STORED_DRAFT_LENGTH = 64 * 1024;

/** The Chats rail's search box; the store clears it when something asks for the full list. */
export const CHAT_SEARCH_DRAFT = "chats.search";

/** In least- to most-recently edited order. */
const drafts = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();
let restored = false;

function storage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined; // Storage can be disabled outright.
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
      if (!name?.startsWith(DRAFT_STORAGE_PREFIX)) continue;
      const key = name.slice(DRAFT_STORAGE_PREFIX.length);
      const value = store.getItem(name);
      if (value !== null && !drafts.has(key)) drafts.set(key, value);
    }
  } catch { /* Memory still works. */ }
}

function mirror(key: string, value: string | undefined) {
  try {
    if (value === undefined || value.length > MAX_STORED_DRAFT_LENGTH) storage()?.removeItem(DRAFT_STORAGE_PREFIX + key);
    else storage()?.setItem(DRAFT_STORAGE_PREFIX + key, value);
  } catch { /* Quota or disabled storage: the draft still lives in memory. */ }
}

function emit(key: string) {
  for (const listener of [...(listeners.get(key) ?? [])]) listener();
}

/** Next to a draft: the id of its last send, until that is known to have worked. */
const SEND_ID = "#send-id";

function remove(key: string) {
  if (!key.endsWith(SEND_ID)) remove(key + SEND_ID);
  if (!drafts.delete(key)) return;
  mirror(key, undefined);
  emit(key);
}

/** Keep `value` as the draft, `""` included: over a non-empty saved value, an emptied field is an edit too. */
function store(key: string, value: string) {
  restore();
  const changed = drafts.get(key) !== value;
  drafts.delete(key);
  drafts.set(key, value);
  if (!changed) return;
  mirror(key, value);
  for (const old of drafts.keys()) {
    if (drafts.size <= MAX_DRAFTS) break;
    if (old !== key && !listeners.has(old)) remove(old);
  }
  emit(key);
}

export function getDraft(key: string): string | undefined {
  restore();
  return drafts.get(key);
}

/** Save a draft; an empty one is removed. */
export function setDraft(key: string, value: string): void {
  if (value === "") clearDraft(key);
  else store(key, value);
}

/** Append text suggested by an inline view below what the person already typed, never replacing it. */
export function appendDraftFromView(existing: string, incoming: string): string {
  const clean = incoming.trim();
  if (!clean) return existing;
  if (!existing.trim()) return clean;
  return `${existing.replace(/\s+$/, "")}\n${clean}`;
}

export function clearDraft(key: string): void {
  restore();
  remove(key);
}

/**
 * Clear a draft once it was sent / saved, unless it was edited since: the view may have been left and
 * reopened (and typed in) while the request was still running.
 */
export function clearSentDraft(key: string, sent: string): void {
  if (getDraft(key) === sent) clearDraft(key);
}

/** Hand a draft over to another key, e.g. a task's chat that just got its thread. Never overwrites one there. */
export function moveDraft(from: string, to: string): void {
  const value = getDraft(from);
  if (from === to || getDraft(to) !== undefined) return;
  // Also without text: a message can be just files or quotes.
  const sendId = getDraft(from + SEND_ID);
  if (sendId !== undefined) store(to + SEND_ID, sendId);
  if (value !== undefined) store(to, value);
  clearDraft(from);
}

/**
 * The id to send the draft under `key` with. Sending the same `content` (text, files, options) again after a failure
 * reuses it, also after leaving the chat or reloading, so the pod can tell it is the same message. Any other content,
 * a success ({@link clearSendId}) or emptying the draft starts a new one.
 */
export function sendIdFor(key: string | undefined, kind: "message", content: readonly unknown[]): MessageId;
export function sendIdFor(key: string | undefined, kind: "task", content: readonly unknown[]): TaskId;
export function sendIdFor(key: string | undefined, kind: "message" | "task", content: readonly unknown[]): string {
  if (key === undefined) return newId(kind);
  const same = JSON.stringify(content);
  const last = getDraft(key + SEND_ID);
  if (last?.slice(last.indexOf(" ") + 1) === same) return last.slice(0, last.indexOf(" "));
  const id = newId(kind);
  store(key + SEND_ID, `${id} ${same}`);
  return id;
}

/** `id` was sent. The draft may have been sent again with other content since: that id stays. */
export function clearSendId(key: string | undefined, id: string): void {
  if (key !== undefined && getDraft(key + SEND_ID)?.startsWith(`${id} `)) clearDraft(key + SEND_ID);
}

/** The draft under `key` was sent and hasn't been answered, or the sending failed. */
export const isSending = (key: string): boolean => getDraft(key + SEND_ID) !== undefined;

export function clearAllDrafts(): void {
  restore();
  for (const key of [...drafts.keys()]) remove(key);
}

function subscribe(key: string, listener: () => void) {
  let set = listeners.get(key);
  if (!set) listeners.set(key, set = new Set());
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size && listeners.get(key) === set) listeners.delete(key);
  };
}

function useStoredDraft(key: string | undefined): string | undefined {
  const listen = useCallback((listener: () => void) => key === undefined ? () => {} : subscribe(key, listener), [key]);
  const read = () => key === undefined ? undefined : getDraft(key);
  return useSyncExternalStore(listen, read, read);
}

export type SetDraft<T> = (next: T | ((prev: T) => T)) => void;

/**
 * `useState` for text that must not get lost: the draft under `key`, else `initial` (e.g. the saved value
 * being edited, live). Typing back to `initial` drops the draft. The setter stays bound to its key, so a late
 * update (dictation, a finished send) reaches the draft it belongs to. Without a `key` it is plain local state.
 */
export function useDraft(key: string | undefined, initial = ""): [string, SetDraft<string>, () => void] {
  const [local, setLocal] = useState(initial);
  const stored = useStoredDraft(key);
  const set = useCallback<SetDraft<string>>((next) => {
    if (key === undefined) { setLocal(next); return; }
    const value = typeof next === "function" ? next(getDraft(key) ?? initial) : next;
    if (value === initial) clearDraft(key);
    else store(key, value);
  }, [key, initial]);
  const clear = useCallback(() => {
    if (key === undefined) setLocal(initial);
    else clearDraft(key);
  }, [key, initial]);
  return [key === undefined ? local : stored ?? initial, set, clear];
}

/** Short fingerprint of the saved value a form draft was started from. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

function parseFormDraft<T>(raw: string | undefined, base: string): T | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as { base?: string; value?: T };
    return parsed.base === base ? parsed.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * {@link useDraft} for a whole form (a JSON value). The draft belongs to the saved value it was started from:
 * once `initial` changes underneath (saved here, or by an agent), it no longer applies and `initial` shows.
 */
export function useFormDraft<T>(key: string, initial: T): [T, SetDraft<T>, () => void] {
  const saved = JSON.stringify(initial);
  const base = useMemo(() => fingerprint(saved), [saved]);
  const raw = useStoredDraft(key);
  // `saved` stands in for `initial`, which callers may rebuild on every render.
  const value = useMemo(() => parseFormDraft<T>(raw, base) ?? initial, [raw, base, saved]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = useCallback<SetDraft<T>>((next) => {
    const previous = parseFormDraft<T>(getDraft(key), base) ?? JSON.parse(saved) as T;
    const value = typeof next === "function" ? (next as (prev: T) => T)(previous) : next;
    if (JSON.stringify(value) === saved) clearDraft(key);
    else store(key, JSON.stringify({ base, value }));
  }, [key, base, saved]);
  const clear = useCallback(() => clearDraft(key), [key]);
  return [value, set, clear];
}
