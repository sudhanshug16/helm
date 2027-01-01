import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Unsent text and form edits that outlive the screen they were typed in on phone:
 * survives closing an app page, switching chats, and reloading the app until sent or saved.
 * Kept in memory and mirrored (best effort) to AsyncStorage (and sessionStorage on web).
 *
 * NEVER put a secret, password or token in here: those inputs keep plain component state.
 */

export const DRAFT_STORAGE_PREFIX = "helm.draft.";
export const MAX_DRAFTS = 200;
export const MAX_STORED_DRAFT_LENGTH = 64 * 1024;

const drafts = new Map<string, string>();
const touchedInSession = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
let webRestored = false;
let asyncHydrateStarted = false;

function webStorage(): Storage | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}

function emit(key: string) {
  for (const listener of [...(listeners.get(key) ?? [])]) listener();
}

function restoreWeb() {
  if (webRestored) return;
  webRestored = true;
  const store = webStorage();
  if (!store) return;
  try {
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i);
      if (!name?.startsWith(DRAFT_STORAGE_PREFIX)) continue;
      const key = name.slice(DRAFT_STORAGE_PREFIX.length);
      const value = store.getItem(name);
      if (value !== null && !drafts.has(key) && !touchedInSession.has(key)) drafts.set(key, value);
    }
  } catch {
    // Memory still works.
  }
}

/** Hydrate persisted drafts from AsyncStorage once (never overwrites anything already typed this session). */
export async function hydrateMobileDrafts(): Promise<void> {
  restoreWeb();
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const draftKeys = allKeys.filter((k) => k.startsWith(DRAFT_STORAGE_PREFIX));
    if (!draftKeys.length) return;
    const pairs = await AsyncStorage.multiGet(draftKeys);
    for (const [fullKey, value] of pairs) {
      if (value === null) continue;
      const key = fullKey.slice(DRAFT_STORAGE_PREFIX.length);
      if (touchedInSession.has(key) || drafts.has(key)) continue;
      drafts.set(key, value);
      emit(key);
    }
  } catch {
    // Memory still works.
  }
}

function ensureHydrated() {
  restoreWeb();
  if (!asyncHydrateStarted) {
    asyncHydrateStarted = true;
    void hydrateMobileDrafts();
  }
}

function mirror(key: string, value: string | undefined) {
  const fullKey = DRAFT_STORAGE_PREFIX + key;
  try {
    if (value === undefined || value.length > MAX_STORED_DRAFT_LENGTH) {
      webStorage()?.removeItem(fullKey);
    } else {
      webStorage()?.setItem(fullKey, value);
    }
  } catch {
    // Best-effort web mirror.
  }
  try {
    if (value === undefined || value.length > MAX_STORED_DRAFT_LENGTH) {
      void AsyncStorage.removeItem(fullKey).catch(() => undefined);
    } else {
      void AsyncStorage.setItem(fullKey, value).catch(() => undefined);
    }
  } catch {
    // Best-effort native mirror.
  }
}

function remove(key: string) {
  touchedInSession.add(key);
  if (!drafts.delete(key)) {
    mirror(key, undefined);
    return;
  }
  mirror(key, undefined);
  emit(key);
}

function store(key: string, value: string) {
  ensureHydrated();
  touchedInSession.add(key);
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
  ensureHydrated();
  return drafts.get(key);
}

export function setDraft(key: string, value: string): void {
  if (value === "") clearDraft(key);
  else store(key, value);
}

export function clearDraft(key: string): void {
  ensureHydrated();
  remove(key);
}

export function clearAllDrafts(): void {
  ensureHydrated();
  for (const key of [...drafts.keys()]) remove(key);
  touchedInSession.clear();
  webRestored = false;
  asyncHydrateStarted = false;
}

const APP_DRAFT_RE = /^app\.(?:form|comment|share)\.([^.]+)/;

/**
 * Clear saved form, comment, and share drafts belonging to company apps (memory, web sessionStorage, and AsyncStorage).
 * Company-installed apps have deterministic `app_h...` ids; pass `companyAppIds` to include others,
 * or `includeAllAppDrafts: true` when disconnecting a pod completely.
 */
export async function clearCompanyAppDrafts(opts: {
  companyAppIds?: Iterable<string>;
  includeAllAppDrafts?: boolean;
} = {}): Promise<void> {
  restoreWeb();
  const extra = new Set(opts.companyAppIds ?? []);
  const shouldClear = (key: string): boolean => {
    const m = APP_DRAFT_RE.exec(key);
    if (!m) return false;
    if (opts.includeAllAppDrafts) return true;
    const appId = m[1]!;
    return appId.startsWith("app_h") || extra.has(appId);
  };
  for (const key of [...drafts.keys()]) {
    if (shouldClear(key)) remove(key);
  }
  const store = webStorage();
  if (store) {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const name = store.key(i);
        if (name?.startsWith(DRAFT_STORAGE_PREFIX) && shouldClear(name.slice(DRAFT_STORAGE_PREFIX.length))) {
          toRemove.push(name);
        }
      }
      for (const name of toRemove) store.removeItem(name);
    } catch {
      // Best-effort
    }
  }
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const doomed = allKeys.filter(
      (k) => k.startsWith(DRAFT_STORAGE_PREFIX) && shouldClear(k.slice(DRAFT_STORAGE_PREFIX.length)),
    );
    if (doomed.length > 0) await AsyncStorage.multiRemove(doomed);
  } catch {
    // Best-effort
  }
}

function subscribe(key: string, listener: () => void) {
  ensureHydrated();
  let set = listeners.get(key);
  if (!set) listeners.set(key, set = new Set());
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size && listeners.get(key) === set) listeners.delete(key);
  };
}

function useStoredDraft(key: string | undefined): string | undefined {
  const listen = useCallback((listener: () => void) => (key === undefined ? () => {} : subscribe(key, listener)), [key]);
  const read = () => (key === undefined ? undefined : getDraft(key));
  return useSyncExternalStore(listen, read, read);
}

export type SetDraft<T> = (next: T | ((prev: T) => T)) => void;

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

export interface FieldDraftEntry {
  value: unknown;
  base: unknown;
}

export type FieldDraftMap = Record<string, FieldDraftEntry>;

export function sameFormValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function formatRemoteFieldValue(value: unknown): string {
  if (value === undefined || value === null || value === "") return "empty";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.length ? value.map(String).join(", ") : "empty";
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.name === "string" && rec.name) return rec.name;
    try {
      const text = JSON.stringify(value);
      return text.length > 100 ? `${text.slice(0, 99)}…` : text;
    } catch {
      return String(value);
    }
  }
  const text = String(value);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

function parseFieldDraftMap(raw: string | undefined): FieldDraftMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: FieldDraftMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v) && "value" in v) {
        const rec = v as { value: unknown; base?: unknown };
        out[k] = { value: rec.value, base: rec.base };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export interface FieldFormDraftResult {
  values: Record<string, unknown>;
  touched: ReadonlySet<string>;
  remoteChanges: Readonly<Record<string, unknown>>;
  setField: (name: string, nextValue: unknown) => void;
  useRemoteValue: (name: string) => void;
  clearForm: () => void;
  clearSubmitted: (submitted: Record<string, unknown>) => void;
}

export function useFieldFormDraft(
  key: string | undefined,
  savedValues: Record<string, unknown>,
  opts: { savedReady?: boolean } = {},
): FieldFormDraftResult {
  const savedReady = opts.savedReady !== false;
  const [localMap, setLocalMap] = useState<FieldDraftMap>({});
  const rawStored = useStoredDraft(key);
  const draftMap = useMemo(
    () => (key === undefined ? localMap : parseFieldDraftMap(rawStored)),
    [key, localMap, rawStored],
  );

  const savedJson = JSON.stringify(savedValues);
  const latestSaved = useRef(savedValues);
  latestSaved.current = savedValues;

  const { values, touched, remoteChanges } = useMemo(() => {
    const merged: Record<string, unknown> = { ...savedValues };
    const dirty = new Set<string>();
    const remote: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(draftMap)) {
      const savedVal = savedValues[name];
      if (savedReady && sameFormValue(savedVal, entry.value)) continue;
      merged[name] = entry.value;
      dirty.add(name);
      if (savedReady && !sameFormValue(savedVal, entry.base)) {
        remote[name] = savedVal;
      }
    }
    return { values: merged, touched: dirty, remoteChanges: remote };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `savedJson` tracks structural changes to `savedValues`
  }, [draftMap, savedJson, savedReady]);

  const commit = useCallback(
    (updater: (prev: FieldDraftMap) => FieldDraftMap) => {
      if (key === undefined) {
        setLocalMap(updater);
        return;
      }
      const prev = parseFieldDraftMap(getDraft(key));
      const next = updater(prev);
      if (Object.keys(next).length === 0) clearDraft(key);
      else store(key, JSON.stringify(next));
    },
    [key],
  );

  const setField = useCallback(
    (name: string, nextValue: unknown) => {
      const currentSaved = latestSaved.current[name];
      commit((prev) => {
        const existing = prev[name];
        const base = existing ? existing.base : currentSaved;
        if (sameFormValue(nextValue, currentSaved)) {
          if (!existing) return prev;
          const copy = { ...prev };
          delete copy[name];
          return copy;
        }
        return { ...prev, [name]: { value: nextValue, base } };
      });
    },
    [commit],
  );

  const useRemoteValue = useCallback(
    (name: string) => {
      commit((prev) => {
        if (!(name in prev)) return prev;
        const copy = { ...prev };
        delete copy[name];
        return copy;
      });
    },
    [commit],
  );

  const clearForm = useCallback(() => {
    if (key === undefined) setLocalMap({});
    else clearDraft(key);
  }, [key]);

  const clearSubmitted = useCallback(
    (submitted: Record<string, unknown>) => {
      commit((prev) => {
        let changed = false;
        const copy: FieldDraftMap = {};
        for (const [name, entry] of Object.entries(prev)) {
          if (name in submitted && sameFormValue(entry.value, submitted[name])) {
            changed = true;
          } else {
            copy[name] = entry;
          }
        }
        return changed ? copy : prev;
      });
    },
    [commit],
  );

  return { values, touched, remoteChanges, setField, useRemoteValue, clearForm, clearSubmitted };
}
