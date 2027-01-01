import AsyncStorage from "@react-native-async-storage/async-storage";
import type {
  AppDoc, AppId, AppSummary, AppsPageResult, CompanySetupStatus, HubCatalogueApp, PageId, ThreadId,
} from "@helm/protocol";

export const APPS_CACHE_PREFIX = "helm.apps.cache.v1.";
export const CHANGE_THREAD_PREFIX = "helm.apps.changeThread.v1.";

const SCOPES_INDEX_KEY = `${APPS_CACHE_PREFIX}scopes`;
const CHANGE_THREAD_INDEX_KEY = `${CHANGE_THREAD_PREFIX}index`;
const MAX_CACHED_PAGES = 24;

export interface CachedEntry<T> {
  savedAt: string;
  data: T;
}

export interface CachedAppsList {
  items: AppSummary[];
  catalogue: HubCatalogueApp[];
}

export interface CachedAppDoc {
  summary: AppSummary;
  doc: AppDoc;
}

function podScope(podUrl: string): string {
  const clean = podUrl.replace(/^https?:\/\//i, "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48);
  return clean || "local";
}

async function trackIndexKey(indexKey: string, key: string, max?: number): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(indexKey);
    const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    const next = [key, ...list.filter((k) => k !== key)];
    const kept = max !== undefined ? next.slice(0, max) : next;
    const evicted = max !== undefined ? next.slice(max) : [];
    await AsyncStorage.setItem(indexKey, JSON.stringify(kept));
    if (evicted.length) {
      await Promise.all(evicted.map((oldKey) => AsyncStorage.removeItem(oldKey).catch(() => undefined)));
    }
  } catch {
    // Best-effort index tracking.
  }
}

async function writeCache<T>(podUrl: string, key: string, data: T): Promise<CachedEntry<T>> {
  const entry: CachedEntry<T> = { savedAt: new Date().toISOString(), data };
  const scope = podScope(podUrl);
  try {
    await AsyncStorage.setItem(key, JSON.stringify(entry));
    await trackIndexKey(SCOPES_INDEX_KEY, scope);
  } catch {
    // Cache writes are best-effort; never block the UI.
  }
  return entry;
}

async function readCache<T>(key: string): Promise<CachedEntry<T> | undefined> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<CachedEntry<T>>;
    if (typeof parsed.savedAt !== "string" || parsed.data === undefined) return undefined;
    return parsed as CachedEntry<T>;
  } catch {
    return undefined;
  }
}

async function removeByPrefix(prefix: string): Promise<void> {
  try {
    if (typeof AsyncStorage.getAllKeys !== "function") return;
    const keys = await AsyncStorage.getAllKeys();
    const matching = keys.filter((key) => key.startsWith(prefix));
    if (matching.length === 0) return;
    if (typeof AsyncStorage.multiRemove === "function") {
      await AsyncStorage.multiRemove(matching);
    } else {
      await Promise.all(matching.map((key) => AsyncStorage.removeItem(key).catch(() => undefined)));
    }
  } catch {
    // Best-effort prefix scan cleanup.
  }
}

export function saveAppsListCache(podUrl: string, data: CachedAppsList) {
  return writeCache(podUrl, `${APPS_CACHE_PREFIX}${podScope(podUrl)}.list`, data);
}

export function loadAppsListCache(podUrl: string) {
  return readCache<CachedAppsList>(`${APPS_CACHE_PREFIX}${podScope(podUrl)}.list`);
}

export async function saveAppDocCache(podUrl: string, appId: AppId, data: CachedAppDoc): Promise<CachedEntry<CachedAppDoc>> {
  const scope = podScope(podUrl);
  const key = `${APPS_CACHE_PREFIX}${scope}.app.${appId}`;
  const entry = await writeCache(podUrl, key, data);
  await trackIndexKey(`${APPS_CACHE_PREFIX}${scope}.appIndex`, key);
  return entry;
}

export function loadAppDocCache(podUrl: string, appId: AppId) {
  return readCache<CachedAppDoc>(`${APPS_CACHE_PREFIX}${podScope(podUrl)}.app.${appId}`);
}

/**
 * Keep the last good page data per `(podUrl, appId, pageId, paramsKey)` so offline mode
 * always shows what was there last with its exact time.
 */
export async function saveAppPageCache(
  podUrl: string,
  appId: AppId,
  pageId: PageId,
  paramsKey: string,
  data: AppsPageResult,
): Promise<CachedEntry<AppsPageResult>> {
  const scope = podScope(podUrl);
  const indexKey = `${APPS_CACHE_PREFIX}${scope}.pageIndex`;
  const key = `${APPS_CACHE_PREFIX}${scope}.page.${appId}.${pageId}.${paramsKey.slice(0, 64)}`;
  const entry = await writeCache(podUrl, key, data);
  await trackIndexKey(indexKey, key, MAX_CACHED_PAGES);
  return entry;
}

export function loadAppPageCache(
  podUrl: string,
  appId: AppId,
  pageId: PageId,
  paramsKey: string,
) {
  const scope = podScope(podUrl);
  const key = `${APPS_CACHE_PREFIX}${scope}.page.${appId}.${pageId}.${paramsKey.slice(0, 64)}`;
  return readCache<AppsPageResult>(key);
}

export function saveCompanyStatusCache(podUrl: string, data: CompanySetupStatus) {
  return writeCache(podUrl, `${APPS_CACHE_PREFIX}${podScope(podUrl)}.company`, data);
}

export function loadCompanyStatusCache(podUrl: string) {
  return readCache<CompanySetupStatus>(`${APPS_CACHE_PREFIX}${podScope(podUrl)}.company`);
}

async function clearAppsCacheScope(scope: string): Promise<void> {
  const pageIndexKey = `${APPS_CACHE_PREFIX}${scope}.pageIndex`;
  const appIndexKey = `${APPS_CACHE_PREFIX}${scope}.appIndex`;
  try {
    const [rawPages, rawApps] = await Promise.all([
      AsyncStorage.getItem(pageIndexKey),
      AsyncStorage.getItem(appIndexKey),
    ]);
    const pages: string[] = rawPages ? (JSON.parse(rawPages) as string[]) : [];
    const apps: string[] = rawApps ? (JSON.parse(rawApps) as string[]) : [];
    await Promise.all([
      AsyncStorage.removeItem(`${APPS_CACHE_PREFIX}${scope}.list`),
      AsyncStorage.removeItem(`${APPS_CACHE_PREFIX}${scope}.company`),
      AsyncStorage.removeItem(pageIndexKey),
      AsyncStorage.removeItem(appIndexKey),
      ...pages.map((k) => AsyncStorage.removeItem(k)),
      ...apps.map((k) => AsyncStorage.removeItem(k)),
    ]);
  } catch {
    // Best-effort cleanup.
  }
  await removeByPrefix(`${APPS_CACHE_PREFIX}${scope}.`);
}

/** Clear all cached company/app answers for a pod, or all pods when `podUrl` is omitted. */
export async function clearAppsCacheForPod(podUrl?: string): Promise<void> {
  if (podUrl) {
    const scope = podScope(podUrl);
    await clearAppsCacheScope(scope);
    try {
      const rawScopes = await AsyncStorage.getItem(SCOPES_INDEX_KEY);
      if (rawScopes) {
        const remaining = (JSON.parse(rawScopes) as string[]).filter((s) => s !== scope);
        if (remaining.length > 0) await AsyncStorage.setItem(SCOPES_INDEX_KEY, JSON.stringify(remaining));
        else await AsyncStorage.removeItem(SCOPES_INDEX_KEY);
      }
    } catch {
      // Best-effort cleanup.
    }
    return;
  }
  try {
    const rawScopes = await AsyncStorage.getItem(SCOPES_INDEX_KEY);
    const scopes: string[] = rawScopes ? (JSON.parse(rawScopes) as string[]) : [];
    await Promise.all(scopes.map((scope) => clearAppsCacheScope(scope)));
    await AsyncStorage.removeItem(SCOPES_INDEX_KEY);
  } catch {
    // Best-effort cleanup.
  }
  await removeByPrefix(APPS_CACHE_PREFIX);
}

/** Remember which side-chat thread edits a given app page. */
export async function loadChangeThreadId(appId: AppId, pageId: PageId): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(`${CHANGE_THREAD_PREFIX}${appId}.${pageId}`);
  } catch {
    return null;
  }
}

export async function saveChangeThreadId(appId: AppId, pageId: PageId, threadId: ThreadId): Promise<void> {
  const key = `${CHANGE_THREAD_PREFIX}${appId}.${pageId}`;
  try {
    await AsyncStorage.setItem(key, threadId);
    await trackIndexKey(CHANGE_THREAD_INDEX_KEY, key);
  } catch {
    // Best-effort cache write.
  }
}

/** Clear cached app-editor side-chat thread references left on this phone. */
export async function clearChangeThreadsCache(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(CHANGE_THREAD_INDEX_KEY);
    const keys: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    await Promise.all([
      AsyncStorage.removeItem(CHANGE_THREAD_INDEX_KEY),
      ...keys.map((key) => AsyncStorage.removeItem(key)),
    ]);
  } catch {
    // Best-effort cleanup.
  }
  await removeByPrefix(CHANGE_THREAD_PREFIX);
}
