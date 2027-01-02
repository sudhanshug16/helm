import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChevronDown,
  ChevronLeft,
  FlaskConical,
  Pencil,
  RefreshCw,
  X,
} from "lucide-react";
import {
  resolveLink,
  type AppDoc,
  type AppOrigin,
  type AppsActionInput,
  type AppsActionResult,
  type AppsPageResult,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioComponent,
  type StudioLink,
  type StudioRow,
} from "@helm/protocol";
import { resolveAppDraftCompany, tagAppDraftsCompany } from "../../lib/drafts";
import { cx, Spinner } from "../../components/ui";
import {
  appMenuPages,
  buildPageCacheKey,
  defaultSortForQuery,
  navEntryTitle,
  resolveRecordNavigation,
  sharedAppPageCache,
  type AppNavEntry,
  type AppPageCache,
  type AppPageParams,
  type AppPagingMap,
  type CrossAppTarget,
} from "./auto-nav";
import { BlocksPart } from "./parts/BlocksPart";
import { CodePart } from "./parts/CodePart";
import { ConfirmActionSheet, type PendingConfirmation } from "./parts/ConfirmActionSheet";
import { ColumnsPart, DialogPart, SectionPart, TabsPart } from "./parts/ContainerParts";
import { DetailPart } from "./parts/DetailPart";
import { FilterPart } from "./parts/FilterPart";
import {
  cleanPlainError,
  effectivePageFreshness,
  newActionRequestId,
} from "./parts/format";
import { FormPart } from "./parts/FormPart";
import { MediaPart } from "./parts/MediaPart";
import { ConnectionSlotBanner, OfflineBanner } from "./parts/PartErrorCard";
import { RecordCommentsPart, RecordHistoryPart } from "./parts/RecordActivityParts";
import { TablePart } from "./parts/TablePart";
import {
  resolveSourceView,
  toStudioQueryResults,
  type AppPageApi,
  type AppPageContext,
  type AppViewMode,
  type InlineActionError,
} from "./parts/types";
import { CustomPartView, WidgetPart } from "./parts/WidgetPart";

export { createAppPageCache, sharedAppPageCache, type AppNavEntry, type AppPageCache } from "./auto-nav";
export type { AppPageApi, AppPageContext, AppViewMode } from "./parts/types";

/**
 * `AppPageView`: the single canonical desktop renderer for an app in use (and live canvas in Changing mode).
 *
 * Design principles:
 * - Instant first paint from kept answers (< 100ms) with zero skeleton flash and zero layout shift.
 * - Calm, dense, Linear/Airtable-interface polish in both dark and light themes at 1440, 900, and 420 px.
 * - Every error, offline notice, and confirmation sits right where the user's eyes are, in plain English.
 */

export interface AppPageViewProps {
  doc: AppDoc;
  pageId?: PageId;
  params?: AppPageParams;
  mode?: AppViewMode;
  origin?: AppOrigin | null;
  api?: AppPageApi;
  /** Optional preloaded/kept page result for immediate first paint. */
  initialData?: AppsPageResult;
  /** Optional cache instance (defaults to `sharedAppPageCache`). */
  cache?: AppPageCache;
  /** Fixed clock for deterministic tests/screenshots. */
  now?: number;
  /** Optional known names for cross-app and site links. */
  appNames?: Readonly<Record<string, string>>;
  siteNames?: Readonly<Record<string, string>>;
  /** Hide the built-in app header if the parent shell supplies its own. */
  hideHeader?: boolean;
  /** Embed directly inside a parent scroll shell (omits outer scroll `<main>`, duplicate offline/changing banners). */
  embedded?: boolean;
  /** True when the surrounding AppShell header already shows the page-level snapshot stamp + "Make it live". */
  shellShowsSnapshotBanner?: boolean;
  /** Suppress the top fetch error banner when an outer shell already renders one. */
  suppressPageError?: boolean;
  /** Optional extra controls placed on the right side of the header (used by A6). */
  headerExtra?: ReactNode;
  /** Optional wrapper around each rendered part (used by A6's Changing mode). */
  wrapPart?: (componentId: ComponentId, component: StudioComponent, body: ReactNode, index: number) => ReactNode;
  /** Shown when a page has zero parts. */
  emptyPage?: ReactNode;
  /** Optional trailing slot rendered right below the page parts (used by Changing mode's final `+` inserter). */
  afterPage?: ReactNode;
  /** Called when clicking Back on the root page. */
  onBack?: () => void;
  /** Called when clicking the quiet "Change" button in the header. */
  onChangePage?: () => void;
  /** Called after "Change this page" promotes an `auto:` record page into the app. */
  onPromotedAutoPage?: (nextDoc: AppDoc, pageId: PageId) => void;
  /** Called when navigation changes (page switch, drill-in, or Back). */
  onNavigate?: (entry: AppNavEntry) => void;
  /** Escalation hooks. */
  onOpenConnections?: (slot?: string) => void;
  onAskHelmToFix?: (ctx: { componentId?: ComponentId; queryId?: string; message: string; schemaDiff?: string }) => void;
  onOpenApp?: (target: CrossAppTarget) => void;
  onOpenSite?: (siteId: string) => boolean | void;
}

interface ActiveConfirmState {
  pending: PendingConfirmation;
  requestInput: AppsActionInput;
  resolve: (result: AppsActionResult | undefined) => void;
  after?: { say?: string; refresh?: boolean | QueryId[]; goTo?: StudioLink };
  anchor: string;
  componentId?: ComponentId;
}

export function AppPageView(props: AppPageViewProps) {
  const {
    doc: rootDoc,
    mode = "use",
    origin = null,
    api,
    initialData,
    cache = sharedAppPageCache,
    now: fixedNow,
    appNames,
    siteNames,
    hideHeader = false,
    embedded = false,
    shellShowsSnapshotBanner = false,
    suppressPageError = false,
    headerExtra,
    wrapPart,
    emptyPage,
    afterPage,
    onBack,
    onChangePage,
    onPromotedAutoPage,
    onNavigate,
    onOpenConnections,
    onAskHelmToFix,
    onOpenApp,
    onOpenSite,
  } = props;

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? Math.min(window.innerWidth, 1280) : 1200,
  );
  const [clockNow, setClockNow] = useState<number>(() => fixedNow ?? Date.now());
  const now = fixedNow ?? clockNow;

  // Navigation stack supporting both AppDoc pages and free `auto:` record pages.
  const [stack, setStack] = useState<AppNavEntry[]>(() => [
    {
      kind: "page",
      appId: rootDoc.id,
      pageId: props.pageId ?? rootDoc.homePageId,
      params: props.params ?? {},
    },
  ]);

  // Sync external `doc.id` or controlled `pageId` / `params` changes cleanly without
  // clobbering internal drill-in history when the parent echoes our own navigation.
  const paramsKey = JSON.stringify(props.params ?? {});
  const prevRootRef = useRef({ appId: rootDoc.id, pageId: props.pageId, paramsKey });
  useEffect(() => {
    const appChanged = prevRootRef.current.appId !== rootDoc.id;
    const controlledPageChanged = props.pageId !== undefined && prevRootRef.current.pageId !== props.pageId;
    const controlledParamsChanged = prevRootRef.current.paramsKey !== paramsKey;
    if (appChanged || controlledPageChanged || controlledParamsChanged) {
      prevRootRef.current = { appId: rootDoc.id, pageId: props.pageId, paramsKey };
      setPageFetchError(null);
      setStack((prev) => {
        const top = prev[prev.length - 1];
        const targetPageId = props.pageId ?? rootDoc.homePageId;
        if (
          !appChanged &&
          top &&
          top.kind === "page" &&
          top.pageId === targetPageId &&
          JSON.stringify(top.params ?? {}) === paramsKey
        ) {
          return prev;
        }
        return [
          {
            kind: "page",
            appId: rootDoc.id,
            pageId: targetPageId,
            params: props.params ?? {},
          },
        ];
      });
      setFilters({});
      setPaging({});
      setAnchorErrors({});
      setAutoDoc(null);
    }
  }, [rootDoc.id, rootDoc.homePageId, props.pageId, props.params, paramsKey]);

  const currentEntry = stack[stack.length - 1]!;
  const [autoDoc, setAutoDoc] = useState<{ doc: AppDoc; pageId: PageId } | null>(null);
  const activeDoc = currentEntry.kind === "auto" && autoDoc ? autoDoc.doc : rootDoc;
  const activePageId = currentEntry.kind === "auto" && autoDoc ? autoDoc.pageId : (currentEntry.kind === "page" ? currentEntry.pageId : rootDoc.homePageId);

  const [filters, setFilters] = useState<Record<string, Record<string, unknown>>>({});
  const [paging, setPaging] = useState<AppPagingMap>({});

  // Cache key for the current view.
  const pageKey =
    currentEntry.kind === "auto"
      ? `auto:${currentEntry.connection}:${currentEntry.resource}:${currentEntry.autoKind}:${currentEntry.recordId ?? ""}`
      : currentEntry.pageId;
  const cacheKey = useMemo(
    () =>
      buildPageCacheKey({
        appId: rootDoc.id,
        pageKey,
        params: currentEntry.params,
        filters,
        paging,
      }),
    [rootDoc.id, pageKey, currentEntry.params, filters, paging],
  );

  // Synchronous kept-answer lookup for <100ms first paint with zero skeleton flash.
  const [pageResult, setPageResult] = useState<AppsPageResult | undefined>(() => {
    if (initialData && initialData.pageId === activePageId) {
      cache.set(cacheKey, initialData);
      return initialData;
    }
    return cache.get(cacheKey) ?? cache.getLatestForPage(rootDoc.id, pageKey);
  });
  const [previousResult, setPreviousResult] = useState<AppsPageResult | undefined>(pageResult);
  const [loading, setLoading] = useState(false);
  const [pageFetchError, setPageFetchError] = useState<string | null>(null);
  const [anchorErrors, setAnchorErrors] = useState<Record<string, InlineActionError>>({});
  const [toast, setToast] = useState<{ text: string; tone: "ok" | "info" | "warn" | "bad" } | null>(null);
  const [activeConfirm, setActiveConfirm] = useState<ActiveConfirmState | null>(null);
  const [promoting, setPromoting] = useState(false);

  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const filterDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Update `initialData` if caller pushes a new snapshot (e.g. in tests or A6 live updates).
  useEffect(() => {
    if (initialData && initialData.pageId === activePageId) {
      cache.set(cacheKey, initialData);
      setPageResult((prev) => {
        if (prev) setPreviousResult(prev);
        return initialData;
      });
    }
  }, [initialData, activePageId, cache, cacheKey]);

  // Measure container width cleanly for responsive 420px card switching and column stacking.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);

  // Gentle 30s ticker to keep "Updated just now / 2m ago" fresh without needless re-renders.
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const id = setInterval(() => setClockNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [fixedNow]);

  const notify = useCallback((text: string, tone: "ok" | "info" | "warn" | "bad" = "info") => {
    setToast({ text, tone });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      abortRef.current?.abort();
    };
  }, []);

  // Core page data loader (stale-while-revalidate, aborts superseded fetches).
  const fetchPage = useCallback(
    async (opts: { fresh?: boolean; overrideFilters?: Record<string, Record<string, unknown>>; overridePaging?: AppPagingMap } = {}) => {
      if (!api) return;
      const effFilters = opts.overrideFilters ?? filters;
      const effPaging = opts.overridePaging ?? paging;
      const key = buildPageCacheKey({
        appId: rootDoc.id,
        pageKey,
        params: currentEntry.params,
        filters: effFilters,
        paging: effPaging,
      });

      // Immediately serve any cached exact or same-page result so nothing jumps.
      const cached = cache.get(key) ?? cache.getLatestForPage(rootDoc.id, pageKey);
      if (cached && !pageResult) {
        setPageResult(cached);
        setPreviousResult(cached);
      }

      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const seq = ++loadSeqRef.current;

      setLoading(true);
      setPageFetchError(null);
      try {
        if (currentEntry.kind === "auto") {
          const autoRes = await api.autoPage(
            {
              connection: currentEntry.connection,
              resource: currentEntry.resource,
              kind: currentEntry.autoKind,
              ...(currentEntry.recordId ? { recordId: currentEntry.recordId } : {}),
              params: currentEntry.params,
              filters: effFilters,
              page: Object.values(effPaging)[0]?.page ?? 1,
            },
            ac.signal,
          );
          if (seq !== loadSeqRef.current) return;
          setAutoDoc({ doc: autoRes.doc, pageId: autoRes.pageId });
          const synthesized: AppsPageResult = {
            appId: rootDoc.id,
            pageId: autoRes.pageId,
            docHash: "auto",
            fetchedAt: new Date(fixedNow ?? Date.now()).toISOString(),
            offline: false,
            sources: autoRes.sources,
            connections: autoRes.connections,
            warnings: [],
          };
          cache.set(key, synthesized);
          setPageResult((prev) => {
            if (prev) setPreviousResult(prev);
            return synthesized;
          });
        } else {
          const res = await api.page(
            {
              appId: rootDoc.id,
              pageId: currentEntry.pageId,
              params: currentEntry.params,
              filters: effFilters,
              paging: effPaging,
              ...(opts.fresh ? { fresh: true } : {}),
              ...(mode === "changing" ? { draftDoc: rootDoc } : {}),
            },
            ac.signal,
          );
          if (seq !== loadSeqRef.current) return;
          cache.set(key, res);
          setPageResult((prev) => {
            if (prev) setPreviousResult(prev);
            return res;
          });
        }
      } catch (err) {
        if (ac.signal.aborted || seq !== loadSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setPageFetchError(cleanPlainError(msg, "Couldn’t reach the server right now."));
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, cache, currentEntry, filters, fixedNow, mode, pageKey, paging, rootDoc],
  );

  // Trigger fetch on entry / paging changes.
  useEffect(() => {
    if (!api) return;
    // If initialData was already supplied for the initial entry with no filters/paging, don't force an unnecessary immediate re-fetch unless stale.
    const isInitialHit =
      initialData &&
      currentEntry.kind === "page" &&
      currentEntry.pageId === initialData.pageId &&
      Object.keys(filters).length === 0 &&
      Object.keys(paging).length === 0;
    if (isInitialHit) return;
    void fetchPage();
  }, [api, currentEntry, paging, fetchPage, initialData, filters]);

  // Navigation helpers
  const goBack = useCallback(() => {
    if (stack.length > 1) {
      const top = stack[stack.length - 2];
      setStack((prev) => prev.slice(0, -1));
      setAnchorErrors({});
      setAutoDoc(null);
      setPageFetchError(null);
      if (top) onNavigate?.(top);
    } else if (onBack) {
      onBack();
    }
  }, [onBack, onNavigate, stack]);

  // Escape pops the navigation stack when no dialog or text field owns focus.
  useEffect(() => {
    if (stack.length <= 1 || activeConfirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      goBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeConfirm, goBack, stack.length]);

  const navigateToPage = useCallback(
    (pageId: PageId, params: AppPageParams = {}, fromRow?: string) => {
      const entry: AppNavEntry = { kind: "page", appId: rootDoc.id, pageId, params };
      setStack((prev) => {
        const updated = [...prev];
        if (fromRow && updated.length > 0) {
          updated[updated.length - 1] = { ...updated[updated.length - 1]!, focusRow: fromRow };
        }
        updated.push(entry);
        return updated;
      });
      setFilters({});
      setPaging({});
      setAnchorErrors({});
      setAutoDoc(null);
      setPageFetchError(null);
      setPageResult(cache.getLatestForPage(rootDoc.id, pageId));
      onNavigate?.(entry);
    },
    [cache, onNavigate, rootDoc.id],
  );

  const switchMenuPage = useCallback(
    (pageId: PageId) => {
      const entry: AppNavEntry = { kind: "page", appId: rootDoc.id, pageId, params: {} };
      setStack([entry]);
      setFilters({});
      setPaging({});
      setAnchorErrors({});
      setAutoDoc(null);
      setPageFetchError(null);
      setPageResult(cache.getLatestForPage(rootDoc.id, pageId));
      onNavigate?.(entry);
    },
    [cache, onNavigate, rootDoc.id],
  );

  const followLink = useCallback(
    (link: StudioLink, opts?: { row?: StudioRow; value?: unknown; fromRow?: string }) => {
      if (link.kind === "record") {
        const resolvedId =
          "const" in link.id
            ? link.id.const
            : "param" in link.id
              ? currentEntry.params[link.id.param]
              : opts?.row
                ? (opts.row[link.id.row] as string | number | undefined)
                : undefined;
        const rawNextEntry = resolveRecordNavigation(
          rootDoc,
          link.connection,
          link.resource,
          typeof resolvedId === "string" || typeof resolvedId === "number" ? resolvedId : undefined,
        );
        const boundConnection = pageResult?.connections.find((c) => c.slot === link.connection)?.boundConnectionId;
        const nextEntry: AppNavEntry =
          rawNextEntry.kind === "auto" && boundConnection
            ? { ...rawNextEntry, connection: boundConnection }
            : rawNextEntry;
        setStack((prev) => {
          const updated = [...prev];
          if (opts?.fromRow && updated.length > 0) {
            updated[updated.length - 1] = { ...updated[updated.length - 1]!, focusRow: opts.fromRow };
          }
          updated.push(nextEntry);
          return updated;
        });
        setFilters({});
        setPaging({});
        setAnchorErrors({});
        if (nextEntry.kind === "page") {
          setAutoDoc(null);
          setPageResult(cache.getLatestForPage(rootDoc.id, nextEntry.pageId));
        } else {
          setPageResult(undefined);
        }
        onNavigate?.(nextEntry);
        return;
      }

      const studioParams: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(currentEntry.params)) {
        if (typeof v === "string" || typeof v === "number") studioParams[k] = v;
      }
      const resolved = resolveLink(activeDoc, link, {
        params: studioParams,
        ...(opts?.row ? { row: opts.row } : {}),
        ...(opts?.value !== undefined ? { value: opts.value } : {}),
      });

      if (resolved.kind === "page") {
        const nextParams: AppPageParams = {};
        for (const [k, v] of Object.entries(resolved.params)) {
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            nextParams[k] = v;
          }
        }
        const isLocal = (!resolved.hubAppId && (!resolved.appId || resolved.appId === rootDoc.id));
        if (isLocal) {
          navigateToPage(resolved.pageId ?? rootDoc.homePageId, nextParams, opts?.fromRow);
        } else {
          onOpenApp?.({
            ...(resolved.appId ? { appId: resolved.appId } : {}),
            ...(resolved.hubAppId ? { hubAppId: resolved.hubAppId } : {}),
            ...(resolved.pageId ? { pageId: resolved.pageId } : {}),
            params: nextParams,
          });
        }
      } else if (resolved.kind === "site") {
        onOpenSite?.(resolved.siteId);
      } else if (resolved.kind === "url") {
        window.open(resolved.url, "_blank", "noopener,noreferrer");
      }
    },
    [activeDoc, cache, currentEntry.params, navigateToPage, onNavigate, onOpenApp, onOpenSite, rootDoc],
  );

  // Filter & paging updates
  const setFilterValue = useCallback(
    (componentId: ComponentId, key: string, value: unknown, opts?: { debounce?: boolean }) => {
      setFilters((prev) => {
        const curComp = { ...(prev[componentId] ?? {}) };
        if (value === undefined || value === "" || value === null || (Array.isArray(value) && value.length === 0)) {
          delete curComp[key];
        } else {
          curComp[key] = value;
        }
        const next = { ...prev };
        if (Object.keys(curComp).length === 0) delete next[componentId];
        else next[componentId] = curComp;

        // Reset paging to page 1 on filter change while preserving sorts.
        const resetPaging: AppPagingMap = {};
        for (const [qid, p] of Object.entries(paging)) {
          resetPaging[qid] = { page: 1, ...(p.sort ? { sort: p.sort } : {}) };
        }

        if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
        if (opts?.debounce) {
          filterDebounceRef.current = setTimeout(() => {
            void fetchPage({ overrideFilters: next, overridePaging: resetPaging });
          }, 200);
        } else {
          void fetchPage({ overrideFilters: next, overridePaging: resetPaging });
        }
        return next;
      });
    },
    [fetchPage, paging],
  );

  const setFilterValues = useCallback(
    (componentId: ComponentId, values: Record<string, unknown>) => {
      if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
      setFilters((prev) => {
        const cleaned: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(values)) {
          if (v === undefined || v === "" || v === null || (Array.isArray(v) && v.length === 0)) continue;
          cleaned[k] = v;
        }
        const next = { ...prev };
        if (Object.keys(cleaned).length === 0) delete next[componentId];
        else next[componentId] = cleaned;
        const resetPaging: AppPagingMap = {};
        for (const [qid, p] of Object.entries(paging)) {
          resetPaging[qid] = { page: 1, ...(p.sort ? { sort: p.sort } : {}) };
        }
        void fetchPage({ overrideFilters: next, overridePaging: resetPaging });
        return next;
      });
    },
    [fetchPage, paging],
  );

  const clearFilters = useCallback(
    (componentId?: ComponentId) => {
      if (filterDebounceRef.current) clearTimeout(filterDebounceRef.current);
      setFilters((prev) => {
        if (!componentId) {
          void fetchPage({ overrideFilters: {}, overridePaging: {} });
          return {};
        }
        const next = { ...prev };
        delete next[componentId];
        void fetchPage({ overrideFilters: next });
        return next;
      });
    },
    [fetchPage],
  );

  const hasActiveFilters = useCallback(() => {
    return Object.values(filters).some((comp) =>
      Object.values(comp).some((v) => v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)),
    );
  }, [filters]);

  const setTablePage = useCallback((queryId: QueryId, page: number) => {
    setPaging((prev) => ({
      ...prev,
      [queryId]: { page: Math.max(1, page), ...(prev[queryId]?.sort ? { sort: prev[queryId]!.sort } : {}) },
    }));
  }, []);

  const toggleTableSort = useCallback(
    (queryId: QueryId, field: string) => {
      setPaging((prev) => {
        const cur = prev[queryId]?.sort ?? defaultSortForQuery(activeDoc, queryId);
        const nextDir: "asc" | "desc" = cur && cur.field === field && cur.dir === "asc" ? "desc" : "asc";
        return {
          ...prev,
          [queryId]: { page: 1, sort: { field, dir: nextDir } },
        };
      });
    },
    [activeDoc],
  );

  // Action execution with once-per-press requestId + ConfirmActionSheet + Helm summary
  const sendRawAction = useCallback(
    async (input: AppsActionInput): Promise<AppsActionResult> => {
      if (!api) {
        return {
          ok: true,
          status: mode === "changing" ? "dry_run" : "done",
          requestId: input.requestId,
          message: mode === "changing" ? "Trying out: nothing is sent." : "Done.",
        };
      }
      return api.action(input);
    },
    [api, mode],
  );

  const finalizeActionResult = useCallback(
    (
      result: AppsActionResult,
      anchor: string,
      componentId: ComponentId | undefined,
      after: { say?: string; refresh?: boolean | QueryId[]; goTo?: StudioLink } | undefined,
      retryFn?: () => void,
    ) => {
      if (result.status === "done") {
        setAnchorErrors((prev) => {
          if (!prev[anchor]) return prev;
          const next = { ...prev };
          delete next[anchor];
          return next;
        });
        const say = after?.say ?? result.message;
        if (say) notify(say, "ok");
        const shouldRefresh = result.refresh ?? after?.refresh ?? true;
        if (shouldRefresh) void fetchPage({ fresh: true });
        const goTo = result.goTo ?? after?.goTo;
        if (goTo) followLink(goTo);
      } else if (result.status === "dry_run") {
        notify("Trying out: nothing is sent.", "info");
      } else if (result.status === "uncertain") {
        setAnchorErrors((prev) => ({
          ...prev,
          [anchor]: {
            id: result.requestId,
            anchor,
            message: result.message ?? "The reply was lost before finishing.",
            uncertain: true,
            ...(componentId ? { componentId } : {}),
          },
        }));
      } else if (result.status === "error") {
        // Field errors are rendered beside each field; only show anchor bar if there's a general message or no fieldErrors.
        if (!result.fieldErrors || Object.keys(result.fieldErrors).length === 0 || result.message) {
          setAnchorErrors((prev) => ({
            ...prev,
            [anchor]: {
              id: result.requestId,
              anchor,
              message: result.message ?? "Couldn’t finish that action.",
              ...(componentId ? { componentId } : {}),
              ...(retryFn ? { retry: retryFn } : {}),
            },
          }));
        }
      }
    },
    [fetchPage, followLink, notify],
  );

  const runAction: AppPageContext["runAction"] = useCallback(
    async (opts) => {
      const requestId = newActionRequestId();
      const baseInput: AppsActionInput = {
        appId: rootDoc.id,
        actionKey: opts.actionKey,
        ...(opts.componentId ? { componentId: opts.componentId } : {}),
        ...(opts.actionId ? { actionId: opts.actionId } : {}),
        requestId,
        ...(opts.args ? { args: opts.args } : {}),
        ...(opts.rowIds ? { rowIds: opts.rowIds } : {}),
        ...(opts.row ? { row: opts.row } : {}),
        params: currentEntry.params,
        confirmed: false,
        ...(opts.shownConnectionName ? { shownConnectionName: opts.shownConnectionName } : {}),
        dryRun: mode === "changing",
        ...(mode === "changing" ? { draftDoc: rootDoc } : {}),
      };

      const retry = () => {
        void runAction(opts);
      };

      // Clear prior error at this anchor before starting.
      setAnchorErrors((prev) => {
        if (!prev[opts.anchor]) return prev;
        const next = { ...prev };
        delete next[opts.anchor];
        return next;
      });

      let firstRes: AppsActionResult;
      try {
        if (!api && (opts.confirmHint || opts.actionDef)) {
          // Local preview without a daemon: still show ConfirmActionSheet with Helm's own summary!
          firstRes = {
            ok: true,
            status: "needs_confirm",
            requestId,
            summary: {
              connection: opts.actionDef?.connection ?? "connection",
              tool: opts.actionDef?.tool ?? opts.actionKey,
              args: opts.args ?? {},
            },
            confirm: {
              title: opts.confirmHint?.title ?? `${opts.label}?`,
              ...(opts.confirmHint?.message ? { message: opts.confirmHint.message } : {}),
              confirmLabel: opts.confirmHint?.confirmLabel ?? opts.label,
            },
          };
        } else {
          firstRes = await sendRawAction(baseInput);
        }
      } catch (err) {
        const msg = cleanPlainError(err instanceof Error ? err.message : String(err));
        setAnchorErrors((prev) => ({
          ...prev,
          [opts.anchor]: {
            id: requestId,
            anchor: opts.anchor,
            message: msg,
            ...(opts.componentId ? { componentId: opts.componentId } : {}),
            retry,
          },
        }));
        return undefined;
      }

      // Contract ▸R: code parts always show confirm for non-read-only tools (even undoable ones).
      const forceConfirm =
        firstRes.status === "needs_confirm" ||
        (opts.fromCodePart && firstRes.summary && firstRes.status === "dry_run");

      if (forceConfirm) {
        const summary = firstRes.summary ?? {
          connection: opts.actionDef?.connection ?? "Connection",
          tool: opts.actionDef?.tool ?? opts.actionKey,
          args: opts.args ?? {},
        };
        const confirmTitle = firstRes.confirm?.title ?? opts.confirmHint?.title ?? `${opts.label}?`;
        const confirmMessage = firstRes.confirm?.message ?? opts.confirmHint?.message;
        const confirmLabel = firstRes.confirm?.confirmLabel ?? opts.confirmHint?.confirmLabel ?? opts.label;

        return new Promise<AppsActionResult | undefined>((resolve) => {
          setActiveConfirm({
            pending: {
              title: confirmTitle,
              ...(confirmMessage ? { message: confirmMessage } : {}),
              confirmLabel,
              actionLabel: opts.label,
              ...(opts.targetLabel ? { targetLabel: opts.targetLabel } : {}),
              tone: opts.confirmHint?.tone ?? opts.actionDef?.tone ?? "accent",
              summary,
              dryRun: mode === "changing",
              ...(opts.fromCodePart ? { fromCodePart: true } : {}),
              ...(opts.triggerEl ? { triggerEl: opts.triggerEl } : {}),
            },
            requestInput: { ...baseInput, confirmed: true },
            resolve,
            ...(opts.actionDef?.after ? { after: opts.actionDef.after } : {}),
            anchor: opts.anchor,
            ...(opts.componentId ? { componentId: opts.componentId } : {}),
          });
        });
      }

      finalizeActionResult(firstRes, opts.anchor, opts.componentId, opts.actionDef?.after, retry);
      return firstRes;
    },
    [api, currentEntry.params, finalizeActionResult, mode, rootDoc, sendRawAction],
  );

  const handleConfirmExecute = useCallback(async () => {
    if (!activeConfirm) return;
    setActiveConfirm((cur) => (cur ? { ...cur, pending: { ...cur.pending, busy: true, errorMessage: undefined } } : null));
    try {
      const res = await sendRawAction(activeConfirm.requestInput);
      if (res.status === "uncertain") {
        setActiveConfirm((cur) =>
          cur
            ? {
                ...cur,
                pending: {
                  ...cur.pending,
                  busy: false,
                  uncertainMessage: res.message ?? "The connection dropped before we heard back.",
                },
              }
            : null,
        );
        return;
      }
      if (res.status === "error" && (!res.fieldErrors || Object.keys(res.fieldErrors).length === 0)) {
        setActiveConfirm(null);
        finalizeActionResult(res, activeConfirm.anchor, activeConfirm.componentId, activeConfirm.after);
        activeConfirm.resolve(res);
        return;
      }
      const { resolve, anchor, componentId, after } = activeConfirm;
      setActiveConfirm(null);
      finalizeActionResult(res, anchor, componentId, after);
      resolve(res);
    } catch (err) {
      // Network error while sending a confirmed write -> uncertain, never silently retry!
      const msg = cleanPlainError(err instanceof Error ? err.message : String(err), "Connection interrupted.");
      setActiveConfirm((cur) =>
        cur
          ? {
              ...cur,
              pending: {
                ...cur.pending,
                busy: false,
                uncertainMessage: msg,
              },
            }
          : null,
      );
    }
  }, [activeConfirm, finalizeActionResult, sendRawAction]);

  const handleFlagIssue = useCallback(
    async (input: { title: string; detail?: string; sourceId?: string; componentId?: ComponentId }): Promise<false | "sent" | "waiting" | "no_hub"> => {
      if (!api) {
        notify("Sent to the owner.", "ok");
        return "sent";
      }
      try {
        const res = await api.flagIssue({
          appId: rootDoc.id,
          title: input.title,
          ...(input.detail ? { detail: input.detail } : {}),
          ...(input.sourceId ? { sourceId: input.sourceId } : {}),
          ...(input.componentId ? { componentId: input.componentId } : {}),
        });
        const status = res.hubStatus ?? (res.queuedForHub ? "sent" : "no_hub");
        if (status === "sent") {
          notify("Sent to the owner.", "ok");
        } else if (status === "waiting") {
          notify("Saved — will send to the owner when your company Hub is back.", "warn");
        } else {
          notify("Saved on this computer. Connect to a company Hub to reach the owner.", "info");
        }
        return status;
      } catch {
        notify("Couldn’t send that report right now.", "bad");
        return false;
      }
    },
    [api, notify, rootDoc.id],
  );

  const handleBindSlot = useCallback(
    async (slot: string, connectionId: string) => {
      if (!api) return;
      await api.bindSlot({ appId: rootDoc.id, slot, connectionId });
      await fetchPage({ fresh: true });
    },
    [api, fetchPage, rootDoc.id],
  );

  const handlePromoteAutoPage = useCallback(async () => {
    if (currentEntry.kind !== "auto" || !api || promoting) return;
    setPromoting(true);
    try {
      const res = await api.promoteAutoPage({
        appId: rootDoc.id,
        connection: currentEntry.connection,
        resource: currentEntry.resource,
        kind: currentEntry.autoKind,
      });
      onPromotedAutoPage?.(res.doc, res.pageId);
      notify("This page is now yours to change.", "ok");
    } catch (err) {
      notify(cleanPlainError(err instanceof Error ? err.message : String(err), "Couldn’t customize this page."), "bad");
    } finally {
      setPromoting(false);
    }
  }, [api, currentEntry, notify, onPromotedAutoPage, promoting, rootDoc.id]);

  // Derived render state
  const studioResults = useMemo(
    () => toStudioQueryResults(pageResult?.sources, previousResult?.sources),
    [pageResult?.sources, previousResult?.sources],
  );

  const getSource = useCallback(
    (queryId: QueryId) => resolveSourceView(queryId, pageResult?.sources, previousResult?.sources, loading),
    [pageResult?.sources, previousResult?.sources, loading],
  );

  const isOffline = Boolean(pageResult?.offline || (pageFetchError && !navigator.onLine));
  const menuPages = useMemo(() => appMenuPages(rootDoc), [rootDoc]);
  const narrow = containerWidth > 0 && containerWidth < 560;
  const page = activeDoc.pages[activePageId];
  const isCompanyApp = Boolean(origin);

  const ctxRef = useRef<AppPageContext | null>(null);

  const renderComponent = useCallback(
    (componentId: ComponentId, index: number): ReactNode => {
      const ctx = ctxRef.current;
      if (!ctx) return null;
      const component = activeDoc.components[componentId];
      if (!component) return null;

      let body: ReactNode;
      switch (component.type) {
        case "filters":
          body = <FilterPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "table":
          body = <TablePart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "detail":
          body = <DetailPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "form":
          body = <FormPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "section":
          body = <SectionPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "tabs":
          body = <TabsPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "columns":
          body = <ColumnsPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "dialog":
          body = <DialogPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "code":
          body = <CodePart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "blocks":
          body = <BlocksPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "recordHistory":
          body = <RecordHistoryPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "recordComments":
          body = <RecordCommentsPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "media":
          body = <MediaPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "widget":
          // Kept apps: omit the top heading when it duplicates the app name already shown in the bar.
          if (
            mode === "use" &&
            index === 0 &&
            component.kind === "heading" &&
            !component.query &&
            component.text.trim().toLowerCase() === rootDoc.name.trim().toLowerCase()
          ) {
            return null;
          }
          body = <WidgetPart ctx={ctx} componentId={componentId} component={component} />;
          break;
        case "custom":
          body = <CustomPartView ctx={ctx} componentId={componentId} component={component} />;
          break;
      }

      return <Fragment key={componentId}>{wrapPart ? wrapPart(componentId, component, body, index) : body}</Fragment>;
    },
    [activeDoc.components, wrapPart],
  );

  const appCompany = useMemo(
    () =>
      resolveAppDraftCompany({
        appId: rootDoc.id,
        origin,
        isCompanyApp,
        connections: (pageResult ?? previousResult)?.connections,
      }),
    [isCompanyApp, origin, pageResult, previousResult, rootDoc.id],
  );

  useEffect(() => {
    if (appCompany) tagAppDraftsCompany(rootDoc.id, appCompany);
  }, [appCompany, rootDoc.id]);

  const ctx: AppPageContext = {
    appId: rootDoc.id,
    doc: activeDoc,
    pageId: activePageId,
    mode,
    now,
    offline: isOffline,
    loading,
    isCompanyApp,
    shellShowsSnapshotBanner,
    ...(appCompany ? { company: appCompany } : {}),
    origin,
    params: currentEntry.params,
    filters,
    paging,
    ...(pageResult ? { pageResult } : {}),
    ...(previousResult ? { previousResult } : {}),
    studioResults,
    ...(currentEntry.focusRow ? { focusRow: currentEntry.focusRow } : {}),
    containerWidth,
    ...(api ? { api } : {}),
    ...(appNames ? { appNames } : {}),
    ...(siteNames ? { siteNames } : {}),
    getSource,
    setFilterValue,
    setFilterValues,
    clearFilters,
    hasActiveFilters,
    setTablePage,
    toggleTableSort,
    refresh: (fresh = true) => fetchPage({ fresh }),
    followLink,
    runAction,
    getAnchorError: (anchor) => anchorErrors[anchor],
    clearAnchorError: (anchor) =>
      setAnchorErrors((prev) => {
        if (!prev[anchor]) return prev;
        const next = { ...prev };
        delete next[anchor];
        return next;
      }),
    notify,
    ...(onOpenConnections ? { onOpenConnections } : {}),
    onBindSlot: handleBindSlot,
    ...(onAskHelmToFix ? { onAskHelmToFix } : {}),
    onFlagIssue: handleFlagIssue,
    ...(onOpenApp ? { onOpenApp } : {}),
    ...(onOpenSite ? { onOpenSite } : {}),
    renderComponent,
    ...(wrapPart ? { wrapPart } : {}),
    sendRawAction,
  };
  ctxRef.current = ctx;

  const previousEntry = stack.length > 1 ? stack[stack.length - 2] : undefined;
  const backLabel = previousEntry ? navEntryTitle(rootDoc, previousEntry) : "Apps";
  const showBack = stack.length > 1 || Boolean(onBack);
  const freshness = effectivePageFreshness(pageResult ?? previousResult, now);
  const pendingConnections = (pageResult?.connections ?? []).filter((c) => c.state !== "matched");

  return (
    <div
      ref={containerRef}
      data-app-page-view={rootDoc.id}
      data-app-page-id={activePageId}
      data-app-mode={mode}
      className="relative flex h-full min-h-0 flex-col bg-canvas text-fg"
    >
      {/* Calm App Header — title stays visible at 420 px */}
      {!hideHeader && (
        <header
          data-app-header
          className="flex min-h-[48px] shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-line bg-canvas/95 px-4 py-1.5 backdrop-blur-sm"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {showBack && (
              <button
                type="button"
                className="btn btn-ghost -ml-1.5 h-7 shrink-0 gap-1 px-1.5 text-xs text-fg-2"
                aria-label={`Back to ${backLabel}`}
                onClick={goBack}
              >
                <ChevronLeft size={15} aria-hidden />
                {!narrow && <span className="max-w-[120px] truncate">{backLabel}</span>}
              </button>
            )}

            <h1 className="min-w-0 truncate text-[14.5px] font-semibold tracking-[-0.015em] text-fg">
              {stack.length > 1 ? navEntryTitle(activeDoc, currentEntry, page?.name) : rootDoc.name}
            </h1>

            {/* Multi-page menu / tabs on root level (only when the active page is a menu page) */}
            {stack.length === 1 && menuPages.length > 1 && menuPages.some((p) => p.pageId === activePageId) && (
              narrow ? (
                <label className="relative ml-1 inline-flex shrink-0 items-center">
                  <span className="sr-only">Switch page</span>
                  <select
                    aria-label="Switch page"
                    className="h-7 max-w-[140px] appearance-none rounded-md border border-line bg-field pr-6 pl-2 text-xs font-medium text-fg"
                    value={activePageId}
                    onChange={(e) => switchMenuPage(e.target.value as PageId)}
                  >
                    {menuPages.map((p) => (
                      <option key={p.pageId} value={p.pageId}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={12} className="pointer-events-none absolute right-1.5 text-fg-3" aria-hidden />
                </label>
              ) : (
                <nav aria-label="App pages" className="ml-2 flex items-center gap-0.5 overflow-x-auto">
                  {menuPages.map((p) => {
                    const current = p.pageId === activePageId;
                    return (
                      <button
                        key={p.pageId}
                        type="button"
                        aria-current={current ? "page" : undefined}
                        onClick={() => switchMenuPage(p.pageId)}
                        className={cx(
                          "h-7 shrink-0 rounded-md px-2.5 text-xs font-medium transition-colors",
                          current ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2",
                        )}
                      >
                        {p.name}
                      </button>
                    );
                  })}
                </nav>
              )
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {freshness && !narrow && (
              <span className={cx("text-2xs tnum", freshness.isStale ? "text-warn" : "text-fg-3")} data-freshness>
                {freshness.label}
              </span>
            )}
            <button
              type="button"
              className="icon-btn size-7"
              aria-label="Refresh page"
              title={freshness ? `${freshness.label} · Click to refresh` : "Refresh"}
              disabled={loading}
              onClick={() => void fetchPage({ fresh: true })}
            >
              {loading ? <Spinner size={13} /> : <RefreshCw size={13} />}
            </button>

            {currentEntry.kind === "auto" && api && (
              <button
                type="button"
                className="btn h-7 px-2.5 text-xs"
                disabled={promoting}
                onClick={() => void handlePromoteAutoPage()}
              >
                {promoting ? <Spinner size={12} /> : <Pencil size={12} aria-hidden />}
                Change this page
              </button>
            )}

            {currentEntry.kind === "page" && onChangePage && mode === "use" && (
              <button
                type="button"
                className="btn btn-ghost h-7 px-2.5 text-xs text-fg-2"
                onClick={onChangePage}
              >
                Change
              </button>
            )}

            {headerExtra}
          </div>
        </header>
      )}

      {/* Sticky Offline Banner (always visible regardless of scroll!) */}
      {!embedded && isOffline && (
        <OfflineBanner
          {...((pageResult?.fetchedAt ?? previousResult?.fetchedAt) ? { fetchedAt: pageResult?.fetchedAt ?? previousResult?.fetchedAt } : {})}
          now={now}
          retrying={loading}
          onRetry={() => void fetchPage({ fresh: true })}
        />
      )}

      {/* Changing mode dry-run notice */}
      {!embedded && mode === "changing" && (
        <div
          role="status"
          data-changing-banner
          className="flex items-center gap-2 border-b border-line bg-info-soft/45 px-4 py-1.5 text-xs text-fg-2"
        >
          <FlaskConical size={13} className="shrink-0 text-info" aria-hidden />
          <span>Trying out: actions won’t send anything until you finish changing.</span>
        </div>
      )}

      {/* Sticky page-level connection error banner (when online fetch fails) */}
      {pageFetchError && !isOffline && !suppressPageError && (
        <div
          role="alert"
          data-page-error-banner
          className={cx(
            "flex flex-wrap items-center gap-2 text-xs text-fg",
            embedded
              ? "mb-3 rounded-xl border border-[color-mix(in_srgb,var(--c-bad)_28%,transparent)] bg-bad-soft/90 px-4 py-2.5"
              : "sticky top-0 z-30 border-b border-[color-mix(in_srgb,var(--c-bad)_28%,transparent)] bg-bad-soft/90 px-4 py-2 backdrop-blur-sm",
          )}
        >
          <span className="min-w-0 flex-1 font-medium">{pageFetchError}</span>
          <button
            type="button"
            className="btn h-6 px-2.5 text-2xs"
            disabled={loading}
            onClick={() => void fetchPage({ fresh: true })}
          >
            Try again
          </button>
        </div>
      )}

      {/* Embedded drill-in breadcrumb bar when viewing a record detail inside a parent shell */}
      {hideHeader && stack.length > 1 && (
        <div
          data-app-subpage-bar
          data-embedded-back-bar
          className="mb-3 flex flex-wrap items-center gap-2 border-b border-line pb-2.5"
        >
          <button
            type="button"
            data-app-subpage-back
            className="btn btn-ghost -ml-1.5 h-7 shrink-0 gap-1 px-2 text-xs text-fg-2"
            aria-label={`Back to ${backLabel}`}
            onClick={goBack}
          >
            <ChevronLeft size={14} aria-hidden />
            <span className="max-w-[240px] truncate">Back to {backLabel}</span>
          </button>
          {currentEntry.kind === "auto" && api && (
            <button
              type="button"
              className="btn ml-auto h-7 px-2.5 text-xs"
              disabled={promoting}
              onClick={() => void handlePromoteAutoPage()}
            >
              {promoting ? <Spinner size={12} /> : <Pencil size={12} aria-hidden />}
              Change this page
            </button>
          )}
        </div>
      )}

      {/* Page Canvas */}
      {embedded ? (
        <div className="flex min-w-0 flex-col gap-5">
          {!page ? (
            <div role="status" className="rounded-xl border border-line bg-surface px-5 py-10 text-center text-sm text-fg-2">
              This page isn’t in the app anymore.
            </div>
          ) : page.components.length === 0 ? (
            emptyPage ?? (
              <div role="status" className="rounded-xl border border-dashed border-line-2 px-5 py-12 text-center text-sm text-fg-3">
                {page.emptyText ?? "Nothing on this page yet."}
              </div>
            )
          ) : (
            <>
              {page.components.map((componentId, i) => renderComponent(componentId, i))}
              {afterPage}
            </>
          )}
        </div>
      ) : (
        <main className="min-h-0 flex-1 overflow-y-auto">
          <div className={cx("mx-auto flex w-full max-w-[1360px] flex-col gap-5", narrow ? "px-3.5 py-4" : "px-6 py-5")}>
            {/* Missing / unconsented connection banners */}
            {pendingConnections.length > 0 && (
              <div className="flex flex-col gap-2">
                {pendingConnections.map((match) => (
                  <ConnectionSlotBanner
                    key={match.slot}
                    match={match}
                    {...(onOpenConnections ? { onOpenConnections } : {})}
                    onBindSlot={handleBindSlot}
                  />
                ))}
              </div>
            )}

            {/* Page parts */}
            {!page ? (
              <div role="status" className="rounded-xl border border-line bg-surface px-5 py-10 text-center text-sm text-fg-2">
                This page isn’t in the app anymore.
              </div>
            ) : page.components.length === 0 ? (
              emptyPage ?? (
                <div role="status" className="rounded-xl border border-dashed border-line-2 px-5 py-12 text-center text-sm text-fg-3">
                  {page.emptyText ?? "Nothing on this page yet."}
                </div>
              )
            ) : (
              <>
                {page.components.map((componentId, i) => renderComponent(componentId, i))}
                {afterPage}
              </>
            )}
          </div>
        </main>
      )}

      {/* Quiet Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          data-app-toast
          data-action-notice
          className="fixed top-4 right-4 z-50 flex max-w-[min(420px,calc(100vw-32px))] items-start gap-2.5 rounded-xl border border-line-2 bg-raised py-2.5 pr-2.5 pl-3.5 text-xs font-medium text-fg shadow-pop animate-pop-in"
        >
          <span
            className={cx(
              "mt-1 size-1.5 shrink-0 rounded-full",
              toast.tone === "ok"
                ? "bg-ok"
                : toast.tone === "bad"
                  ? "bg-bad"
                  : toast.tone === "warn"
                    ? "bg-warn"
                    : "bg-info",
            )}
            aria-hidden
          />
          <span className="min-w-0 flex-1 line-clamp-3 break-words leading-[18px]">{toast.text}</span>
          <button type="button" className="icon-btn -mt-0.5 size-6 shrink-0" aria-label="Dismiss" onClick={() => setToast(null)}>
            <X size={12} />
          </button>
        </div>
      )}

      {/* Confirmation Sheet (with Helm's unforgeable summary) */}
      {activeConfirm && (
        <ConfirmActionSheet
          pending={activeConfirm.pending}
          narrow={narrow}
          onConfirm={() => void handleConfirmExecute()}
          onCancel={() => {
            const { resolve } = activeConfirm;
            setActiveConfirm(null);
            resolve(undefined);
          }}
          onRefreshToCheck={() => {
            const { resolve } = activeConfirm;
            setActiveConfirm(null);
            resolve(undefined);
            void fetchPage({ fresh: true });
          }}
        />
      )}
    </div>
  );
}
