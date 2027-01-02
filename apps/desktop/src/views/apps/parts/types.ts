import type { ReactNode } from "react";
import type {
  ActionId,
  AppAction,
  AppDoc,
  AppId,
  AppOrigin,
  AppSourceErrorKind,
  AppSourceState,
  AppsActionInput,
  AppsActionResult,
  AppsPageResult,
  ComponentId,
  PageId,
  QueryId,
  StudioComponent,
  StudioLink,
  StudioQueryResult,
  StudioQueryResults,
  StudioRow,
} from "@helm/protocol";
import type { AppsApi } from "../../../lib/helm-client";
import type { AppPageParams, AppPagingMap, CrossAppTarget } from "../auto-nav";

/** Subset of `AppsApi` that `AppPageView` and its parts consume. */
export type AppPageApi = Pick<
  AppsApi,
  | "page"
  | "action"
  | "autoPage"
  | "promoteAutoPage"
  | "recordHistory"
  | "recordComments"
  | "flagIssue"
  | "bindSlot"
>;

export type AppViewMode = "use" | "changing";

/** An action error anchored to the exact surface where the user clicked. */
export interface InlineActionError {
  id: string;
  anchor: string;
  message: string;
  uncertain?: boolean;
  componentId?: ComponentId;
  sourceId?: string;
  retry?: () => void;
}

/** Normalized render view of a single source for stale-while-revalidate display. */
export interface SourceView {
  queryId: QueryId;
  /** True ONLY when this source has never returned data yet and is currently loading. */
  firstLoading: boolean;
  /** True when refreshing in the background while previous data stays visible and slightly dimmed. */
  refreshing: boolean;
  /** Rows to render (fresh or last good kept answer). */
  rows: readonly StudioRow[];
  /** Raw data object if the source returned a non-array payload. */
  data: unknown;
  total?: number;
  scanned?: number;
  hasMore?: boolean;
  page?: number;
  pageSize?: number;
  currency?: string;
  fetchedAt?: string;
  stale: boolean;
  cached: boolean;
  /** Error state (may coexist with `rows` when last good data is kept). */
  error?: {
    kind: AppSourceErrorKind;
    message: string;
    details?: string;
    schemaDiff?: string;
    canRetry: boolean;
    canFixWithHelm: boolean;
    canTellOwner: boolean;
  };
}

/** Build a `SourceView` from current and previous `AppSourceState` maps without ever flashing skeletons on refresh. */
export function resolveSourceView(
  queryId: QueryId,
  currentSources: Record<string, AppSourceState> | undefined,
  previousSources: Record<string, AppSourceState> | undefined,
  loading: boolean,
): SourceView {
  const cur = currentSources?.[queryId];
  const prev = previousSources?.[queryId];

  const extractRows = (state: AppSourceState | undefined): readonly StudioRow[] | undefined => {
    if (!state) return undefined;
    if (Array.isArray(state.rows)) return state.rows as StudioRow[];
    if (Array.isArray(state.data)) return state.data as StudioRow[];
    if (state.data && typeof state.data === "object" && !Array.isArray(state.data)) {
      return [state.data as StudioRow];
    }
    return undefined;
  };

  const curRows = extractRows(cur);
  const prevRows = extractRows(prev);

  if (!cur) {
    if (prev && prevRows !== undefined) {
      return {
        queryId,
        firstLoading: false,
        refreshing: loading,
        rows: prevRows,
        data: prev.data,
        ...(prev.total !== undefined ? { total: prev.total } : {}),
        ...(prev.scanned !== undefined ? { scanned: prev.scanned } : {}),
        ...(prev.hasMore !== undefined ? { hasMore: prev.hasMore } : {}),
        ...(prev.page !== undefined ? { page: prev.page } : {}),
        ...(prev.pageSize !== undefined ? { pageSize: prev.pageSize } : {}),
        ...(prev.currency ? { currency: prev.currency } : {}),
        ...(prev.fetchedAt ? { fetchedAt: prev.fetchedAt } : {}),
        stale: true,
        cached: Boolean(prev.cached),
      };
    }
    return {
      queryId,
      firstLoading: loading,
      refreshing: false,
      rows: [],
      data: undefined,
      stale: false,
      cached: false,
    };
  }

  if (cur.status === "error") {
    const hidePrevious = cur.errorKind === "not_signed_in" || cur.errorKind === "not_allowed";
    const fallbackRows = hidePrevious ? undefined : (curRows ?? prevRows);
    const fallbackFetchedAt = hidePrevious ? undefined : (cur.fetchedAt ?? prev?.fetchedAt);
    return {
      queryId,
      firstLoading: false,
      refreshing: loading,
      rows: fallbackRows ?? [],
      data: hidePrevious ? undefined : (cur.data ?? prev?.data),
      ...(!hidePrevious && cur.total !== undefined ? { total: cur.total } : !hidePrevious && prev?.total !== undefined ? { total: prev.total } : {}),
      ...(!hidePrevious && cur.scanned !== undefined ? { scanned: cur.scanned } : !hidePrevious && prev?.scanned !== undefined ? { scanned: prev.scanned } : {}),
      ...(!hidePrevious && cur.hasMore !== undefined ? { hasMore: cur.hasMore } : !hidePrevious && prev?.hasMore !== undefined ? { hasMore: prev.hasMore } : {}),
      ...(!hidePrevious && cur.page !== undefined ? { page: cur.page } : !hidePrevious && prev?.page !== undefined ? { page: prev.page } : {}),
      ...(!hidePrevious && cur.pageSize !== undefined ? { pageSize: cur.pageSize } : !hidePrevious && prev?.pageSize !== undefined ? { pageSize: prev.pageSize } : {}),
      ...(!hidePrevious && cur.currency ? { currency: cur.currency } : !hidePrevious && prev?.currency ? { currency: prev.currency } : {}),
      ...(fallbackFetchedAt ? { fetchedAt: fallbackFetchedAt } : {}),
      stale: Boolean(fallbackRows && fallbackRows.length > 0),
      cached: Boolean(!hidePrevious && (cur.cached || prev?.cached)),
      error: {
        kind: cur.errorKind ?? "broken",
        message: cur.errorMessage ?? "Couldn’t load this right now.",
        ...(cur.errorDetails ? { details: cur.errorDetails } : {}),
        ...(cur.schemaDiff ? { schemaDiff: cur.schemaDiff } : {}),
        canRetry: cur.canRetry ?? true,
        canFixWithHelm: cur.canFixWithHelm ?? (cur.errorKind === "changed" || cur.errorKind === "broken"),
        canTellOwner: cur.canTellOwner ?? false,
      },
    };
  }

  const cachedError =
    cur.errorKind || cur.errorMessage
      ? {
          kind: cur.errorKind ?? "broken",
          message: cur.errorMessage ?? "Couldn’t refresh right now.",
          ...(cur.errorDetails ? { details: cur.errorDetails } : {}),
          ...(cur.schemaDiff ? { schemaDiff: cur.schemaDiff } : {}),
          canRetry: cur.canRetry ?? true,
          canFixWithHelm: cur.canFixWithHelm ?? (cur.errorKind === "changed" || cur.errorKind === "broken"),
          canTellOwner: cur.canTellOwner ?? false,
        }
      : undefined;

  return {
    queryId,
    firstLoading: false,
    refreshing: loading,
    rows: curRows ?? [],
    data: cur.data,
    ...(cur.total !== undefined ? { total: cur.total } : {}),
    ...(cur.scanned !== undefined ? { scanned: cur.scanned } : {}),
    ...(cur.hasMore !== undefined ? { hasMore: cur.hasMore } : {}),
    ...(cur.page !== undefined ? { page: cur.page } : {}),
    ...(cur.pageSize !== undefined ? { pageSize: cur.pageSize } : {}),
    ...(cur.currency ? { currency: cur.currency } : {}),
    ...(cur.fetchedAt ? { fetchedAt: cur.fetchedAt } : {}),
    stale: Boolean(cur.stale),
    cached: Boolean(cur.cached || cur.status === "cached"),
    ...(cachedError ? { error: cachedError } : {}),
  };
}

/** Convert `AppsPageResult.sources` into `StudioQueryResults` so `@helm/protocol`'s `cellValue` and `joinedRow` work directly. */
export function toStudioQueryResults(
  currentSources: Record<string, AppSourceState> | undefined,
  previousSources: Record<string, AppSourceState> | undefined,
): StudioQueryResults {
  const out: StudioQueryResults = {};
  const keys = new Set([
    ...Object.keys(previousSources ?? {}),
    ...Object.keys(currentSources ?? {}),
  ]);
  for (const key of keys) {
    const view = resolveSourceView(key as QueryId, currentSources, previousSources, false);
    if (!view.error || view.rows.length > 0) {
      out[key as QueryId] = {
        status: "ok",
        rows: view.rows as StudioRow[],
        ...(view.page !== undefined ? { page: view.page } : {}),
        ...(view.pageSize !== undefined ? { pageSize: view.pageSize } : {}),
        ...(view.hasMore !== undefined ? { hasMore: view.hasMore } : {}),
      };
    } else {
      out[key as QueryId] = {
        status: "error",
        message: view.error.message,
      } as StudioQueryResult;
    }
  }
  return out;
}

/** Context passed down from `AppPageView` into every part renderer. */
export interface AppPageContext {
  /** Saved root app id (stays set to the parent app even when rendering an auto-generated record page). */
  appId: AppId;
  doc: AppDoc;
  pageId: PageId;
  mode: AppViewMode;
  now: number;
  offline: boolean;
  loading: boolean;
  isCompanyApp: boolean;
  /** True when the surrounding AppShell header already shows the page-level snapshot stamp + "Make it live". */
  shellShowsSnapshotBanner?: boolean;
  /** Company identifier when this app comes from a company or uses company tools. */
  company?: string;
  origin?: AppOrigin | null;
  params: AppPageParams;
  filters: Record<string, Record<string, unknown>>;
  paging: AppPagingMap;
  pageResult?: AppsPageResult;
  previousResult?: AppsPageResult;
  studioResults: StudioQueryResults;
  /** Focus row key restored on Back navigation. */
  focusRow?: string;
  /** Measured width of the page canvas for responsive behavior (table -> cards, full-height dialogs). */
  containerWidth: number;
  api?: AppPageApi;
  appNames?: Readonly<Record<string, string>>;
  siteNames?: Readonly<Record<string, string>>;

  getSource(queryId: QueryId): SourceView;
  setFilterValue(componentId: ComponentId, key: string, value: unknown, opts?: { debounce?: boolean }): void;
  setFilterValues(componentId: ComponentId, values: Record<string, unknown>): void;
  clearFilters(componentId?: ComponentId): void;
  hasActiveFilters(): boolean;
  setTablePage(queryId: QueryId, page: number): void;
  toggleTableSort(queryId: QueryId, field: string): void;
  refresh(fresh?: boolean): Promise<void>;

  /** Follow any `StudioLink` (page, record, app, site, mailto, tel). */
  followLink(link: StudioLink, opts?: { row?: StudioRow; value?: unknown; fromRow?: string }): void;

  /**
   * Execute an app action with once-per-press `requestId`, confirmation sheet + unforgeable Helm summary,
   * dry-run in Changing mode, and inline error anchoring.
   */
  runAction(opts: {
    actionKey: string;
    label: string;
    /** Human-readable name of the target record(s) for confirmation sheets. */
    targetLabel?: string;
    anchor: string;
    componentId?: ComponentId;
    actionId?: ActionId;
    actionDef?: AppAction;
    args?: Record<string, unknown>;
    rowIds?: string[];
    row?: StudioRow;
    confirmHint?: {
      title: string;
      message?: string;
      confirmLabel?: string;
      tone?: "neutral" | "accent" | "danger";
    };
    /** True for actions triggered by a `code` part: always confirm non-read-only tools even if undoable. */
    fromCodePart?: boolean;
    /** Exact bound connection name shown on a native comment Send button (verified by daemon). */
    shownConnectionName?: string;
    /** Explicit element to return focus to when confirmation closes. */
    triggerEl?: HTMLElement | null;
  }): Promise<AppsActionResult | undefined>;

  /** Inline action error currently anchored to `anchor`, if any. */
  getAnchorError(anchor: string): InlineActionError | undefined;
  clearAnchorError(anchor: string): void;

  /** Toast / quiet feedback message. */
  notify(message: string, tone?: "ok" | "info" | "warn" | "bad"): void;

  /** Escalation callbacks. */
  onOpenConnections?(slot?: string): void;
  onBindSlot?(slot: string, connectionId: string): Promise<void>;
  onAskHelmToFix?(ctx: { componentId?: ComponentId; queryId?: string; message: string; schemaDiff?: string }): void;
  onFlagIssue(input: { title: string; detail?: string; sourceId?: string; componentId?: ComponentId }): Promise<boolean | "sent" | "waiting" | "no_hub">;
  onOpenApp?(target: CrossAppTarget): void;
  onOpenSite?(siteId: string): boolean | void;

  /** Recursive renderer for child parts inside containers (`section`, `tabs`, `columns`, `dialog`). */
  renderComponent(componentId: ComponentId, index: number): ReactNode;
  /** Optional wrapper provided by Changing mode (A6). */
  wrapPart?: (componentId: ComponentId, component: StudioComponent, body: ReactNode, index: number) => ReactNode;
  /** Direct pass-through for raw action calls when needed (e.g. FormPart / CodePart). */
  sendRawAction(input: AppsActionInput): Promise<AppsActionResult>;
}
