import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Unsent text and form edits that outlive the screen they were typed in on phone:
 * survives closing an app page, switching chats, and reloading the app until sent or saved.
 * Kept in memory and mirrored (best effort) to AsyncStorage (and sessionStorage on web).
 *
 * NEVER put a secret, password or token in here: those inputs keep plain component state.
 */

export const DRAFT_STORAGE_PREFIX = "helm.draft.";
export const DRAFT_OWNER_STORAGE_PREFIX = "helm.draft.owner.";
export const MAX_DRAFTS = 200;
export const MAX_STORED_DRAFT_LENGTH = 64 * 1024;

export interface DraftOwner {
  /** App id this draft belongs to, when typed inside an app or its share sheet. */
  appId?: string;
  /**
   * Company identifier (normalized Hub URL, hub id, or `"company"` when the app comes from
   * a company or uses company tools). Leaving that company clears all drafts tagged with it.
   */
  company?: string;
}

/** Normalize a company/Hub identifier for consistent matching across drafts and leave events. */
export function normalizeCompanyId(company: string | null | undefined): string | undefined {
  if (typeof company !== "string") return undefined;
  const trimmed = company.trim().replace(/\/+$/, "").toLowerCase();
  return trimmed || undefined;
}

/**
 * Determine which company (if any) an app's drafts belong to:
 * - Installed or shared company apps (`origin.hubUrl` / `origin.hubAppId` / `isCompanyApp` / `app_h*`), AND
 * - The person's own apps made from or using company tools (any connection candidate with `fromCompany: true`).
 */
export function resolveAppDraftCompany(opts: {
  appId?: string;
  origin?: { hubUrl?: string; hubAppId?: string } | null;
  isCompanyApp?: boolean;
  connections?: readonly {
    state?: string;
    boundConnectionId?: string;
    candidates?: readonly { id?: string; fromCompany?: boolean }[];
  }[];
  company?: string | null;
}): string | undefined {
  const fromOrigin = normalizeCompanyId(opts.origin?.hubUrl);
  if (fromOrigin) return fromOrigin;
  const usesCompanyTool = (opts.connections ?? []).some((conn) => {
    if (!conn.candidates?.length) return false;
    if (conn.boundConnectionId) {
      const bound = conn.candidates.find((cand) => cand.id === conn.boundConnectionId);
      if (bound?.fromCompany) return true;
    }
    return conn.candidates.some((cand) => cand.fromCompany);
  });
  if (opts.origin?.hubAppId || opts.isCompanyApp || usesCompanyTool || opts.appId?.startsWith("app_h")) {
    return normalizeCompanyId(opts.company) ?? "company";
  }
  return undefined;
}

function cleanOwner(owner: DraftOwner | undefined): DraftOwner | undefined {
  if (!owner) return undefined;
  const appId = owner.appId?.trim() || undefined;
  const company = normalizeCompanyId(owner.company);
  if (!appId && !company) return undefined;
  return { ...(appId ? { appId } : {}), ...(company ? { company } : {}) };
}

function parseOwnerJson(raw: string | null | undefined): DraftOwner | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    return cleanOwner({
      ...(typeof rec.appId === "string" ? { appId: rec.appId } : {}),
      ...(typeof rec.company === "string" ? { company: rec.company } : {}),
    });
  } catch {
    return undefined;
  }
}

function mergeOwner(existing: DraftOwner | undefined, incoming: DraftOwner | undefined): DraftOwner | undefined {
  const next = cleanOwner(incoming);
  if (!next) return existing;
  if (!existing) return next;
  return cleanOwner({
    appId: next.appId ?? existing.appId,
    company: next.company ?? existing.company,
  });
}

const drafts = new Map<string, string>();
const draftOwners = new Map<string, DraftOwner>();
const touchedInSession = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
const scopeRedirects = new Map<string, string>();
let activeDraftScope = "";
let webRestored = false;
let hydratePromise: Promise<void> | undefined;

const SCOPE_SEP = "\u0000";

function scopedKey(key: string, scope = activeDraftScope): string {
  return scope ? `${scope}${SCOPE_SEP}${key}` : key;
}

function splitScopedKey(stored: string): { scope: string; key: string } {
  const idx = stored.indexOf(SCOPE_SEP);
  return idx === -1 ? { scope: "", key: stored } : { scope: stored.slice(0, idx), key: stored.slice(idx + 1) };
}

function resolveScope(scope: string): string {
  let cur = scope;
  for (let i = 0; i < 8; i++) {
    const next = scopeRedirects.get(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}

/** Switches the active account/mesh draft namespace so drafts from another mesh are kept apart and never shown here. */
export function setActiveDraftScope(scope: string): void {
  const next = scope.trim();
  if (next === activeDraftScope) return;
  activeDraftScope = next;
  // What was written before any computer was connected belongs to the first one.
  if (next && !scopeRedirects.has("")) {
    scopeRedirects.set("", next);
    moveInMemoryDraftScope("", next);
  }
  for (const key of [...listeners.keys()]) emit(key);
}

/** Returns the active draft namespace (`""` when unscoped). */
export function getActiveDraftScope(): string {
  return activeDraftScope;
}

function moveInMemoryDraftScope(fromScope: string, toScope: string): void {
  const movedKeys = new Set<string>();
  for (const [stored, value] of [...drafts.entries()]) {
    const { scope, key: rawKey } = splitScopedKey(stored);
    if (scope !== fromScope) continue;
    const nextStored = scopedKey(rawKey, toScope);
    const owner = draftOwners.get(stored);
    drafts.delete(stored);
    mirror(stored, undefined);
    draftOwners.delete(stored);
    mirrorOwner(stored, undefined);
    if (!drafts.has(nextStored)) {
      drafts.set(nextStored, value);
      mirror(nextStored, value);
      if (owner) {
        draftOwners.set(nextStored, owner);
        mirrorOwner(nextStored, owner);
      }
    }
    movedKeys.add(rawKey);
  }
  for (const rawKey of movedKeys) emit(rawKey);
}

/**
 * Migrates drafts stored under `fromScope` into `toScope` (e.g. when a pod discovers its shared mesh id).
 * Records the redirect immediately so any later hydration reads follow into `toScope`, and awaits hydration
 * so cold-start drafts on disk are moved instead of orphaned.
 */
export async function migrateDraftScope(fromScope: string, toScope: string): Promise<void> {
  if (!fromScope || !toScope || fromScope === toScope) return;
  scopeRedirects.set(fromScope, toScope);
  moveInMemoryDraftScope(fromScope, toScope);
  await (hydratePromise ?? (hydratePromise = hydrateMobileDrafts()));
  moveInMemoryDraftScope(fromScope, toScope);
}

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
      if (name.startsWith(DRAFT_OWNER_STORAGE_PREFIX)) {
        const storedKey = name.slice(DRAFT_OWNER_STORAGE_PREFIX.length);
        const { scope, key: rawKey } = splitScopedKey(storedKey);
        const mappedScope = resolveScope(scope);
        const key = mappedScope === scope ? storedKey : scopedKey(rawKey, mappedScope);
        const owner = parseOwnerJson(store.getItem(name));
        if (owner && !draftOwners.has(key) && !touchedInSession.has(key)) draftOwners.set(key, owner);
        continue;
      }
      const storedKey = name.slice(DRAFT_STORAGE_PREFIX.length);
      const { scope, key: rawKey } = splitScopedKey(storedKey);
      const mappedScope = resolveScope(scope);
      const key = mappedScope === scope ? storedKey : scopedKey(rawKey, mappedScope);
      const value = store.getItem(name);
      if (value !== null && !drafts.has(key) && !touchedInSession.has(key)) drafts.set(key, value);
    }
  } catch {
    // Memory still works.
  }
}

async function readStoragePairs(keys: readonly string[]): Promise<readonly [string, string | null][]> {
  if (typeof AsyncStorage.multiGet === "function") return AsyncStorage.multiGet(keys);
  return Promise.all(keys.map(async (k): Promise<[string, string | null]> => [k, await AsyncStorage.getItem(k)]));
}

/** Hydrate persisted drafts from AsyncStorage once (never overwrites anything already typed this session). */
export async function hydrateMobileDrafts(): Promise<void> {
  restoreWeb();
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const draftKeys = allKeys.filter((k) => k.startsWith(DRAFT_STORAGE_PREFIX));
    if (!draftKeys.length) return;
    const pairs = await readStoragePairs(draftKeys);
    for (const [fullKey, value] of pairs) {
      if (value === null) continue;
      if (fullKey.startsWith(DRAFT_OWNER_STORAGE_PREFIX)) {
        const storedKey = fullKey.slice(DRAFT_OWNER_STORAGE_PREFIX.length);
        const { scope, key: rawKey } = splitScopedKey(storedKey);
        const mappedScope = resolveScope(scope);
        const key = mappedScope === scope ? storedKey : scopedKey(rawKey, mappedScope);
        const owner = parseOwnerJson(value);
        if (mappedScope !== scope) {
          mirrorOwner(storedKey, undefined);
          if (owner && !touchedInSession.has(key) && !draftOwners.has(key)) {
            draftOwners.set(key, owner);
            mirrorOwner(key, owner);
          }
        } else if (owner && !touchedInSession.has(key) && !draftOwners.has(key)) {
          draftOwners.set(key, owner);
        }
        continue;
      }
      const storedKey = fullKey.slice(DRAFT_STORAGE_PREFIX.length);
      const { scope, key: rawKey } = splitScopedKey(storedKey);
      const mappedScope = resolveScope(scope);
      const key = mappedScope === scope ? storedKey : scopedKey(rawKey, mappedScope);
      if (mappedScope !== scope) mirror(storedKey, undefined);
      if (touchedInSession.has(key) || drafts.has(key)) continue;
      drafts.set(key, value);
      if (mappedScope !== scope) mirror(key, value);
      if (mappedScope === activeDraftScope) emit(rawKey);
    }
  } catch {
    // Memory still works.
  }
}

function ensureHydrated() {
  restoreWeb();
  if (!hydratePromise) {
    hydratePromise = hydrateMobileDrafts();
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

function mirrorOwner(key: string, owner: DraftOwner | undefined) {
  const fullKey = DRAFT_OWNER_STORAGE_PREFIX + key;
  try {
    if (!owner) webStorage()?.removeItem(fullKey);
    else webStorage()?.setItem(fullKey, JSON.stringify(owner));
  } catch {
    // Best-effort web mirror.
  }
  try {
    if (!owner) void AsyncStorage.removeItem(fullKey).catch(() => undefined);
    else void AsyncStorage.setItem(fullKey, JSON.stringify(owner)).catch(() => undefined);
  } catch {
    // Best-effort native mirror.
  }
}

function remove(stored: string) {
  touchedInSession.add(stored);
  if (draftOwners.delete(stored)) mirrorOwner(stored, undefined);
  else mirrorOwner(stored, undefined);
  const { scope, key: rawKey } = splitScopedKey(stored);
  if (!drafts.delete(stored)) {
    mirror(stored, undefined);
    return;
  }
  mirror(stored, undefined);
  if (scope === activeDraftScope) emit(rawKey);
}

function store(key: string, value: string, owner?: DraftOwner) {
  ensureHydrated();
  const stored = scopedKey(key);
  touchedInSession.add(stored);
  const merged = mergeOwner(draftOwners.get(stored), owner);
  if (merged) {
    draftOwners.set(stored, merged);
    mirrorOwner(stored, merged);
  }
  const changed = drafts.get(stored) !== value;
  drafts.delete(stored);
  drafts.set(stored, value);
  if (!changed) return;
  mirror(stored, value);
  for (const old of drafts.keys()) {
    if (drafts.size <= MAX_DRAFTS) break;
    const oldRaw = splitScopedKey(old).key;
    if (old !== stored && !listeners.has(oldRaw)) remove(old);
  }
  emit(key);
}

export function getDraft(key: string): string | undefined {
  ensureHydrated();
  return drafts.get(scopedKey(key));
}

/** Read the recorded app/company owner of a draft, if any. */
export function getDraftOwner(key: string): DraftOwner | undefined {
  ensureHydrated();
  return draftOwners.get(scopedKey(key));
}

/** Attach or update app/company ownership on an existing draft. */
export function setDraftOwner(key: string, owner: DraftOwner | undefined): void {
  ensureHydrated();
  const stored = scopedKey(key);
  if (!drafts.has(stored)) return;
  const merged = mergeOwner(draftOwners.get(stored), owner);
  if (!merged) return;
  draftOwners.set(stored, merged);
  mirrorOwner(stored, merged);
}

/**
 * Mark all existing drafts for `appId` as belonging to `company` (e.g. after sharing an app
 * or once its connections reveal a company tool).
 */
export function tagAppDraftsCompany(appId: string, company?: string): void {
  ensureHydrated();
  const norm = normalizeCompanyId(company) ?? "company";
  for (const stored of drafts.keys()) {
    const existing = draftOwners.get(stored);
    const keyAppId = APP_DRAFT_RE.exec(splitScopedKey(stored).key)?.[1];
    if (existing?.appId === appId || keyAppId === appId) {
      const merged = mergeOwner(existing, { appId, company: norm });
      if (merged) {
        draftOwners.set(stored, merged);
        mirrorOwner(stored, merged);
      }
    }
  }
}

export function setDraft(key: string, value: string, owner?: DraftOwner): void {
  if (value === "") clearDraft(key);
  else store(key, value, owner);
}

export function clearDraft(key: string): void {
  ensureHydrated();
  remove(scopedKey(key));
}

export function clearAllDrafts(): void {
  ensureHydrated();
  for (const key of [...drafts.keys()]) remove(key);
  for (const key of [...draftOwners.keys()]) {
    draftOwners.delete(key);
    mirrorOwner(key, undefined);
  }
  touchedInSession.clear();
  scopeRedirects.clear();
  activeDraftScope = "";
  webRestored = false;
  hydratePromise = undefined;
}

const APP_DRAFT_RE = /^app\.(?:form|comment|share)\.([^.]+)/;

/**
 * Clear saved drafts belonging to a company (memory, web sessionStorage, and AsyncStorage):
 * - Any draft tagged with that `company` (including user-created apps shared with the company
 *   and personal apps made from or using company tools),
 * - Any draft matching `companyAppIds` or installed company app prefix `app_h*`,
 * - Any share-to-company draft (`app.share.*`),
 * - Or every app/chat-view/issue draft when `includeAllAppDrafts: true` (pod disconnect).
 */
export async function clearCompanyAppDrafts(opts: {
  company?: string;
  companyAppIds?: Iterable<string>;
  includeAllAppDrafts?: boolean;
  includeAllDrafts?: boolean;
  /** Restrict deletion to one account/mesh scope (omit to clear across every scope). */
  scope?: string;
} = {}): Promise<void> {
  restoreWeb();
  const targetCompany = normalizeCompanyId(opts.company);
  const extra = new Set(opts.companyAppIds ?? []);
  const targetScope = opts.scope;
  const shouldClear = (storedKey: string, ownerOverride?: DraftOwner): boolean => {
    const { scope, key } = splitScopedKey(storedKey);
    const effectiveScope = resolveScope(scope);
    if (targetScope !== undefined && effectiveScope !== targetScope) return false;
    if (opts.includeAllDrafts) return true;
    const owner = ownerOverride ?? draftOwners.get(storedKey);
    const m = APP_DRAFT_RE.exec(key);
    const appId = owner?.appId ?? m?.[1];
    const ownerCompany = normalizeCompanyId(owner?.company);
    if (opts.includeAllAppDrafts) {
      return Boolean(appId || ownerCompany || m || key.startsWith("chat.ui.") || key.startsWith("issue."));
    }
    if (ownerCompany !== undefined) {
      if (targetCompany) return ownerCompany === targetCompany || ownerCompany === "company";
      return true;
    }
    if (key.startsWith("app.share.")) return true;
    if (appId && (appId.startsWith("app_h") || extra.has(appId))) return true;
    return false;
  };
  if (opts.includeAllDrafts && targetScope === undefined) {
    for (const key of [...drafts.keys()]) remove(key);
    for (const key of [...draftOwners.keys()]) {
      draftOwners.delete(key);
      mirrorOwner(key, undefined);
    }
    touchedInSession.clear();
  } else {
    for (const key of [...drafts.keys()]) {
      if (shouldClear(key)) remove(key);
    }
    for (const key of [...draftOwners.keys()]) {
      if (shouldClear(key)) {
        draftOwners.delete(key);
        mirrorOwner(key, undefined);
      }
    }
  }
  const store = webStorage();
  if (store) {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const name = store.key(i);
        if (!name?.startsWith(DRAFT_STORAGE_PREFIX)) continue;
        if (name.startsWith(DRAFT_OWNER_STORAGE_PREFIX)) {
          const key = name.slice(DRAFT_OWNER_STORAGE_PREFIX.length);
          const storedOwner = parseOwnerJson(store.getItem(name));
          if (shouldClear(key, storedOwner)) toRemove.push(name);
          continue;
        }
        const key = name.slice(DRAFT_STORAGE_PREFIX.length);
        const storedOwner = parseOwnerJson(store.getItem(DRAFT_OWNER_STORAGE_PREFIX + key));
        if (shouldClear(key, storedOwner)) {
          toRemove.push(name);
          toRemove.push(DRAFT_OWNER_STORAGE_PREFIX + key);
        }
      }
      for (const name of new Set(toRemove)) store.removeItem(name);
    } catch {
      // Best-effort
    }
  }
  try {
    const allKeys = await AsyncStorage.getAllKeys();
    const draftKeys = allKeys.filter((k) => k.startsWith(DRAFT_STORAGE_PREFIX));
    if (draftKeys.length > 0) {
      const ownerKeys = draftKeys.filter((k) => k.startsWith(DRAFT_OWNER_STORAGE_PREFIX));
      const storedOwners = new Map<string, DraftOwner>();
      if (ownerKeys.length > 0) {
        const ownerPairs = await readStoragePairs(ownerKeys);
        for (const [fullKey, raw] of ownerPairs) {
          const parsed = parseOwnerJson(raw);
          if (parsed) storedOwners.set(fullKey.slice(DRAFT_OWNER_STORAGE_PREFIX.length), parsed);
        }
      }
      const doomed = new Set<string>();
      for (const fullKey of draftKeys) {
        if (fullKey.startsWith(DRAFT_OWNER_STORAGE_PREFIX)) {
          const key = fullKey.slice(DRAFT_OWNER_STORAGE_PREFIX.length);
          if (shouldClear(key, storedOwners.get(key))) doomed.add(fullKey);
        } else {
          const key = fullKey.slice(DRAFT_STORAGE_PREFIX.length);
          if (shouldClear(key, storedOwners.get(key))) {
            doomed.add(fullKey);
            doomed.add(DRAFT_OWNER_STORAGE_PREFIX + key);
          }
        }
      }
      if (doomed.size > 0) await AsyncStorage.multiRemove([...doomed]);
    }
  } catch {
    // Best-effort
  }
  if (opts.includeAllDrafts) {
    if (targetScope === undefined) {
      scopeRedirects.clear();
    } else {
      for (const [from, to] of [...scopeRedirects.entries()]) {
        if (from === targetScope || to === targetScope) scopeRedirects.delete(from);
      }
    }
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

export function useDraft(key: string | undefined, initial = "", owner?: DraftOwner): [string, SetDraft<string>, () => void] {
  const [local, setLocal] = useState(initial);
  const stored = useStoredDraft(key);
  const ownerAppId = owner?.appId;
  const ownerCompany = owner?.company;
  const ownerRef = useRef<DraftOwner | undefined>(owner);
  ownerRef.current = owner;
  useEffect(() => {
    if (key !== undefined && (ownerAppId || ownerCompany)) {
      setDraftOwner(key, { ...(ownerAppId ? { appId: ownerAppId } : {}), ...(ownerCompany ? { company: ownerCompany } : {}) });
    }
  }, [key, ownerAppId, ownerCompany]);
  const set = useCallback<SetDraft<string>>((next) => {
    if (key === undefined) { setLocal(next); return; }
    const value = typeof next === "function" ? next(getDraft(key) ?? initial) : next;
    if (value === initial) clearDraft(key);
    else store(key, value, ownerRef.current);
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
  opts: { savedReady?: boolean; owner?: DraftOwner } = {},
): FieldFormDraftResult {
  const savedReady = opts.savedReady !== false;
  const ownerAppId = opts.owner?.appId;
  const ownerCompany = opts.owner?.company;
  const ownerRef = useRef<DraftOwner | undefined>(opts.owner);
  ownerRef.current = opts.owner;
  useEffect(() => {
    if (key !== undefined && (ownerAppId || ownerCompany)) {
      setDraftOwner(key, { ...(ownerAppId ? { appId: ownerAppId } : {}), ...(ownerCompany ? { company: ownerCompany } : {}) });
    }
  }, [key, ownerAppId, ownerCompany]);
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
      else store(key, JSON.stringify(next), ownerRef.current);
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
