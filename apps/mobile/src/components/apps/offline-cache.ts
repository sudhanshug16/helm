import AsyncStorage from "@react-native-async-storage/async-storage";
import type {
  AppDoc, AppId, AppSummary, AppsPageResult, CompanySetupStatus, HubCatalogueApp, PageId,
} from "@helm/protocol";

const PREFIX = "helm.apps.cache.v1.";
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

async function writeCache<T>(key: string, data: T): Promise<CachedEntry<T>> {
  const entry: CachedEntry<T> = { savedAt: new Date().toISOString(), data };
  try {
    await AsyncStorage.setItem(key, JSON.stringify(entry));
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

export function saveAppsListCache(podUrl: string, data: CachedAppsList) {
  return writeCache(`${PREFIX}${podScope(podUrl)}.list`, data);
}

export function loadAppsListCache(podUrl: string) {
  return readCache<CachedAppsList>(`${PREFIX}${podScope(podUrl)}.list`);
}

export function saveAppDocCache(podUrl: string, appId: AppId, data: CachedAppDoc) {
  return writeCache(`${PREFIX}${podScope(podUrl)}.app.${appId}`, data);
}

export function loadAppDocCache(podUrl: string, appId: AppId) {
  return readCache<CachedAppDoc>(`${PREFIX}${podScope(podUrl)}.app.${appId}`);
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
  const indexKey = `${PREFIX}${scope}.pageIndex`;
  const key = `${PREFIX}${scope}.page.${appId}.${pageId}.${paramsKey.slice(0, 64)}`;
  const entry = await writeCache(key, data);
  try {
    const raw = await AsyncStorage.getItem(indexKey);
    const list: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    const next = [key, ...list.filter((k) => k !== key)];
    const evicted = next.slice(MAX_CACHED_PAGES);
    const kept = next.slice(0, MAX_CACHED_PAGES);
    await AsyncStorage.setItem(indexKey, JSON.stringify(kept));
    await Promise.all(evicted.map((oldKey) => AsyncStorage.removeItem(oldKey).catch(() => undefined)));
  } catch {
    // Best-effort LRU trim.
  }
  return entry;
}

export function loadAppPageCache(
  podUrl: string,
  appId: AppId,
  pageId: PageId,
  paramsKey: string,
) {
  const scope = podScope(podUrl);
  const key = `${PREFIX}${scope}.page.${appId}.${pageId}.${paramsKey.slice(0, 64)}`;
  return readCache<AppsPageResult>(key);
}

export function saveCompanyStatusCache(podUrl: string, data: CompanySetupStatus) {
  return writeCache(`${PREFIX}${podScope(podUrl)}.company`, data);
}

export function loadCompanyStatusCache(podUrl: string) {
  return readCache<CompanySetupStatus>(`${PREFIX}${podScope(podUrl)}.company`);
}

/** Clear all cached company/app answers for a pod (e.g., on sign-out or pod removal). */
export async function clearAppsCacheForPod(podUrl: string): Promise<void> {
  const scope = podScope(podUrl);
  const indexKey = `${PREFIX}${scope}.pageIndex`;
  try {
    const raw = await AsyncStorage.getItem(indexKey);
    const pages: string[] = raw ? (JSON.parse(raw) as string[]) : [];
    await Promise.all([
      AsyncStorage.removeItem(`${PREFIX}${scope}.list`),
      AsyncStorage.removeItem(`${PREFIX}${scope}.company`),
      AsyncStorage.removeItem(indexKey),
      ...pages.map((k) => AsyncStorage.removeItem(k)),
    ]);
  } catch {
    // Best-effort cleanup.
  }
}
