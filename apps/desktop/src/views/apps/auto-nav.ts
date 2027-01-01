import {
  analyzeAppLinks,
  isRecordsQuery,
  type AppDoc,
  type AppId,
  type AppsPageResult,
  type HubAppId,
  type PageId,
  type QueryId,
  type StudioLink,
  type StudioSort,
} from "@helm/protocol";

/**
 * Navigation state, free `auto:` record page routing, unreachable-page menu discovery,
 * and an in-memory kept-answer cache for instant (<100ms) first paint with zero layout shift.
 */

export type AppPageParams = Record<string, string | number | boolean>;

export type AppNavEntry =
  | {
      kind: "page";
      appId: AppId;
      pageId: PageId;
      params: AppPageParams;
      /** Row key to scroll to & restore focus on when returning via Back / Escape. */
      focusRow?: string;
    }
  | {
      kind: "auto";
      appId: AppId;
      connection: string;
      resource: string;
      autoKind: "list" | "detail" | "form";
      recordId?: string;
      params: AppPageParams;
      focusRow?: string;
    };

export type AppPagingMap = Record<string, { page: number; sort?: StudioSort }>;

export interface AppMenuPage {
  pageId: PageId;
  name: string;
  isHome: boolean;
  /** True when nothing in the app links to this page, so the menu guarantees reachability. */
  unlinked: boolean;
}

/**
 * Every page that belongs in the app's own page switcher/menu:
 * - Always includes the home page first.
 * - Includes every page that has no required params (top-level sections).
 * - Includes any page that nothing links to (contract: "Every page can be reached:
 *   a page nothing links to is shown in the app's own menu").
 */
export function appMenuPages(doc: AppDoc): AppMenuPage[] {
  const analysis = analyzeAppLinks(doc);
  const unreachable = new Set<PageId>(analysis.disconnectedPageIds);
  const orderedIds: PageId[] = [
    doc.homePageId,
    ...(Object.keys(doc.pages) as PageId[]).filter((id) => id !== doc.homePageId),
  ];

  const out: AppMenuPage[] = [];
  for (const pageId of orderedIds) {
    const page = doc.pages[pageId];
    if (!page) continue;
    const isHome = pageId === doc.homePageId;
    const hasRequiredParam = Object.values(page.params ?? {}).some((p) => p.required !== false);
    const unlinked = !isHome && unreachable.has(pageId);
    if (isHome || !hasRequiredParam || unlinked) {
      out.push({ pageId, name: page.name, isHome, unlinked });
    }
  }
  return out;
}

/**
 * Find an app's own custom page for a `(connection, resource, kind)` record target.
 * Contract: "A link to a record opens the app's own page for that kind if there is one,
 * else the free one (`auto:`)."
 */
export function findCustomRecordPage(
  doc: AppDoc,
  connection: string,
  resource: string,
  kind: "list" | "detail" | "form",
): { pageId: PageId; idParamName?: string } | undefined {
  for (const [pageId, page] of Object.entries(doc.pages) as [PageId, AppDoc["pages"][PageId]][]) {
    if (kind === "detail") {
      // Look for a `get` query on this page targeting (connection, resource) whose id binds a page param.
      for (const q of Object.values(doc.queries)) {
        if (q.pageId === pageId && q.kind === "get" && q.connection === connection && q.resource === resource) {
          if ("param" in q.id) {
            return { pageId, idParamName: q.id.param };
          }
          const paramKeys = Object.keys(page.params ?? {});
          const fallbackParam =
            paramKeys.find((k) => /^(id|record_?id|.*_id|.*Id)$/i.test(k)) ??
            (paramKeys.length === 1 ? paramKeys[0] : undefined);
          return { pageId, ...(fallbackParam ? { idParamName: fallbackParam } : {}) };
        }
      }
    } else if (kind === "list") {
      const hasRequiredParam = Object.values(page.params ?? {}).some((p) => p.required !== false);
      if (hasRequiredParam) continue;
      for (const q of Object.values(doc.queries)) {
        if (q.pageId === pageId && q.kind === "list" && q.connection === connection && q.resource === resource) {
          return { pageId };
        }
      }
    } else if (kind === "form") {
      for (const cid of page.components) {
        const c = doc.components[cid];
        if (c?.type === "form" && c.connection === connection && c.tool.includes(resource)) {
          return { pageId };
        }
      }
    }
  }
  return undefined;
}

/** Resolve a `record` link into either a custom page entry or an `auto:` page entry. */
export function resolveRecordNavigation(
  doc: AppDoc,
  connection: string,
  resource: string,
  recordId: string | number | undefined,
): AppNavEntry {
  const kind = recordId !== undefined && recordId !== "" ? "detail" : "list";
  const custom = findCustomRecordPage(doc, connection, resource, kind);
  if (custom) {
    const params: AppPageParams = {};
    if (custom.idParamName && recordId !== undefined && recordId !== "") {
      params[custom.idParamName] = recordId;
    }
    return { kind: "page", appId: doc.id, pageId: custom.pageId, params };
  }
  const resolvedRecId = recordId !== undefined && recordId !== "" ? String(recordId) : undefined;
  return {
    kind: "auto",
    appId: doc.id,
    connection,
    resource,
    autoKind: kind,
    ...(resolvedRecId ? { recordId: resolvedRecId } : {}),
    params: resolvedRecId ? { id: resolvedRecId } : {},
  };
}

/** Human-readable title for a nav entry (used in Back button and breadcrumbs). */
export function navEntryTitle(doc: AppDoc, entry: AppNavEntry, autoTitle?: string): string {
  if (entry.kind === "auto") {
    if (autoTitle) return autoTitle;
    const pretty = entry.resource
      .replace(/[_-]+/g, " ")
      .replace(/\b\w/g, (m) => m.toUpperCase());
    return entry.recordId ? `${pretty} #${entry.recordId}` : pretty;
  }
  return doc.pages[entry.pageId]?.name ?? doc.name;
}

/** Extract default sort for a query from `AppDoc`. */
export function defaultSortForQuery(doc: AppDoc, queryId: QueryId): StudioSort | undefined {
  const q = doc.queries[queryId];
  if (q && isRecordsQuery(q) && q.kind === "list") return q.sort;
  return undefined;
}

// ---------------------------------------------------------------------------
// Kept-answers cache (stale-while-revalidate, <100ms first paint)
// ---------------------------------------------------------------------------

export interface PageCacheInput {
  appId: string;
  pageKey: string;
  params?: Record<string, unknown>;
  filters?: Record<string, unknown>;
  paging?: Record<string, unknown>;
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function buildPageCacheKey(input: PageCacheInput): string {
  return `${input.appId}::${input.pageKey}::${stableStringify(input.params)}::${stableStringify(input.filters)}::${stableStringify(input.paging)}`;
}

export interface AppPageCache {
  get(key: string): AppsPageResult | undefined;
  set(key: string, result: AppsPageResult): void;
  /** Most recent result for the same appId + pageKey even if filters/paging changed (prevents skeleton flash!). */
  getLatestForPage(appId: string, pageKey: string): AppsPageResult | undefined;
  clear(appId?: string): void;
}

export function createAppPageCache(maxEntries = 120): AppPageCache {
  const exact = new Map<string, AppsPageResult>();
  const latestByPage = new Map<string, AppsPageResult>();
  const pageSlot = (appId: string, pageKey: string) => `${appId}::${pageKey}`;

  return {
    get(key) {
      const hit = exact.get(key);
      if (hit) {
        // Refresh LRU order
        exact.delete(key);
        exact.set(key, hit);
      }
      return hit;
    },
    set(key, result) {
      if (exact.has(key)) exact.delete(key);
      exact.set(key, result);
      if (exact.size > maxEntries) {
        const oldest = exact.keys().next().value;
        if (oldest !== undefined) exact.delete(oldest);
      }
      const parts = key.split("::");
      if (parts.length >= 2) {
        latestByPage.set(pageSlot(parts[0]!, parts[1]!), result);
      }
    },
    getLatestForPage(appId, pageKey) {
      return latestByPage.get(pageSlot(appId, pageKey));
    },
    clear(appId) {
      if (!appId) {
        exact.clear();
        latestByPage.clear();
        return;
      }
      for (const k of [...exact.keys()]) {
        if (k.startsWith(`${appId}::`)) exact.delete(k);
      }
      for (const k of [...latestByPage.keys()]) {
        if (k.startsWith(`${appId}::`)) latestByPage.delete(k);
      }
    },
  };
}

/** Shared module-level cache so navigating away and back to an app paints immediately from kept answers. */
export const sharedAppPageCache = createAppPageCache();

/** Extract link destination display info for tooltips and aria-labels. */
export function describeLinkTarget(
  doc: AppDoc,
  link: StudioLink,
  names?: { apps?: Readonly<Record<string, string>>; sites?: Readonly<Record<string, string>> },
): { name: string; external: boolean } {
  switch (link.kind) {
    case "page":
      return { name: doc.pages[link.pageId]?.name ?? "Page", external: false };
    case "app": {
      if (link.appId && link.appId === doc.id) {
        return { name: doc.pages[link.pageId ?? doc.homePageId]?.name ?? doc.name, external: false };
      }
      const label = (link.appId ? names?.apps?.[link.appId] : undefined) ?? link.hubAppId ?? "Another app";
      return { name: label, external: true };
    }
    case "record":
      return {
        name: link.resource.replace(/[_-]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()),
        external: false,
      };
    case "site":
      return { name: names?.sites?.[link.siteId] ?? link.siteId, external: true };
    case "mailto":
      return { name: "Email", external: true };
    case "tel":
      return { name: "Phone", external: true };
  }
}

export type CrossAppTarget = {
  appId?: AppId;
  hubAppId?: HubAppId;
  pageId?: PageId;
  params?: Record<string, string | number | boolean>;
};
