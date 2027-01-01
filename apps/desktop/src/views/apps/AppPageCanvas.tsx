import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Copy, Plus, Search, Trash2, X } from "lucide-react";
import {
  componentParentMap,
  type AppDoc,
  type AppOrigin,
  type AppsActionResult,
  type AppsPageResult,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioCatalogType,
  type StudioComponent,
  type StudioLink,
} from "@helm/protocol";
import { cx } from "../../components/ui";
import { AppPageView, type AppPageApi } from "./AppPageView";
import { partKindLabel, partLabel, resolveLinkParams, searchParts } from "./app-helpers";

export { resolveLinkParams };

/**
 * Thin adapter bridging `AppShell` and `AppEditor` onto A5's single canonical
 * `<AppPageView>` renderer so apps look identical in use AND while changing.
 *
 * In Changing mode (`editing = true`), `wrapPart` layers click-to-point selection
 * (never stealing keyboard focus), `Alt+↑/↓` reordering, duplicate/delete, and
 * the inline `+` inserter between parts right on top of the live `<AppPageView>`.
 */

export interface AppPageCanvasProps {
  doc: AppDoc;
  pageId: PageId;
  pageParams?: Record<string, string | number | boolean>;
  pageData?: AppsPageResult;
  /** Suppress AppPageView's own top error banner when the parent shell already renders it. */
  suppressPageError?: boolean;
  api?: AppPageApi;
  origin?: AppOrigin | null;
  loading?: boolean;
  offline?: boolean;
  /** True while in Changing mode: shows part click-to-point, inline `+`, and dry-run actions. */
  editing?: boolean;
  /** True when previewing an older version in History. */
  readOnlyPreview?: boolean;
  /** Is this app from the company (enables "Tell the owner" on part errors). */
  fromCompany?: boolean;
  /** True when the surrounding AppShell header already renders the page-level snapshot stamp + "Make it live". */
  shellShowsSnapshotBanner?: boolean;
  selectedId?: ComponentId;
  now?: number;
  onSelectPart?(componentId: ComponentId | undefined): void;
  onInsertPart?(type: StudioCatalogType, index: number, parentId?: ComponentId): void;
  onMovePart?(componentId: ComponentId, direction: "up" | "down"): void;
  onDuplicatePart?(componentId: ComponentId): void;
  onRemovePart?(componentId: ComponentId): void;
  onNavigate?(link: StudioLink, ctx?: { row?: Record<string, unknown> }): void;
  onRefresh?(): void;
  onFiltersChange?(filters: Record<string, unknown>): void;
  filters?: Record<string, unknown>;
  onPageChange?(queryId: QueryId, page: number, sort?: { field: string; dir: "asc" | "desc" }): void;
  onRunAction?(input: {
    actionKey: string;
    componentId: ComponentId;
    label: string;
    row?: Record<string, unknown>;
    rowIds?: string[];
    args?: Record<string, unknown>;
    params?: Record<string, unknown>;
    confirmed?: boolean;
    shownConnectionName?: string;
    requestId: string;
  }): Promise<AppsActionResult>;
  onAskHelmFix?(detail: string, componentId?: ComponentId): void;
  onTellOwner?(detail: string, componentId?: ComponentId): void;
  onOpenConnections?(slot?: string): void;
  onOpenOtherApp?(target: { appId?: string; hubAppId?: string; pageId?: PageId }): void;
  onRecordDetailChange?(inDetail: boolean): void;
}

/** Inline `+` popover between parts: short list of common parts + search. */
function InlineInserter({
  index,
  dropUp = false,
  onInsert,
}: {
  index: number;
  dropUp?: boolean;
  onInsert(type: StudioCatalogType, index: number): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const items = useMemo(() => searchParts(query), [query]);

  return (
    <div
      ref={ref}
      onClick={(e) => e.stopPropagation()}
      className={cx(
        "group/ins relative z-10 flex items-center justify-center transition-all",
        open ? "my-1 h-7" : "h-0",
      )}
      data-inline-inserter={index}
    >
      {/* Hover hit band sitting cleanly inside the existing page gap (adds zero height) */}
      <div className="absolute -inset-y-2.5 inset-x-0 flex items-center justify-center">
        <div
          className={cx(
            "h-px flex-1 transition-colors",
            open ? "bg-info/45" : "bg-transparent group-hover/ins:bg-line-2 group-focus-within/ins:bg-line-2",
          )}
        />
        <button
          type="button"
          aria-label={`Add part at position ${index + 1}`}
          aria-expanded={open}
          onClick={() => {
            setOpen((v) => !v);
            setQuery("");
          }}
          className={cx(
            "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-2xs font-medium transition-all",
            open
              ? "border-info/50 bg-info-soft text-fg opacity-100"
              : "border-line-2 bg-raised text-fg-2 opacity-0 shadow-card hover:text-fg focus-visible:opacity-100 group-hover/ins:opacity-100 group-focus-within/ins:opacity-100",
          )}
        >
          <Plus size={12} />
          <span>Add</span>
        </button>
        <div
          className={cx(
            "h-px flex-1 transition-colors",
            open ? "bg-info/45" : "bg-transparent group-hover/ins:bg-line-2 group-focus-within/ins:bg-line-2",
          )}
        />
      </div>

      {open && (
        <div
          role="dialog"
          aria-label="Add a part"
          className={cx(
            "popover absolute left-1/2 z-40 w-[290px] max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-xl border border-line-2 bg-raised p-2 shadow-pop",
            dropUp ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
        >
          <div className="relative mb-2">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3" />
            <input
              autoFocus
              aria-label="Search parts"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search parts…"
              className="field h-8 w-full pr-7 pl-8 text-xs"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="icon-btn absolute top-1/2 right-1 size-6 -translate-y-1/2"
              >
                <X size={11} />
              </button>
            )}
          </div>
          <div className="max-h-[260px] overflow-y-auto">
            {items.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-fg-3">No parts match "{query}".</p>
            ) : (
              items.map((item) => (
                <button
                  key={item.type}
                  type="button"
                  onClick={() => {
                    onInsert(item.type, index);
                    setOpen(false);
                  }}
                  className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left hover:bg-hover"
                >
                  <span className="text-xs font-medium text-fg">{item.label}</span>
                  <span className="text-2xs text-fg-3">{item.hint}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function AppPageCanvas(props: AppPageCanvasProps) {
  const {
    doc,
    pageId,
    pageParams,
    pageData,
    suppressPageError = false,
    origin,
    editing = false,
    readOnlyPreview = false,
    fromCompany = false,
    shellShowsSnapshotBanner = false,
    selectedId,
    now,
    onSelectPart,
    onInsertPart,
    onMovePart,
    onDuplicatePart,
    onRemovePart,
    onNavigate,
    onAskHelmFix,
    onOpenConnections,
    onOpenOtherApp,
    onRecordDetailChange,
  } = props;

  const page = doc.pages[pageId];
  const topIds = page?.components ?? [];

  // Keep latest callbacks in a ref so `bridgedApi` has a stable identity and never
  // triggers AppPageView's fetch effect in a loop on parent re-renders.
  const latestRef = useRef(props);
  latestRef.current = props;

  // Bridge A6 callbacks + optional live AppsApi into AppPageView's AppPageApi.
  const bridgedApi = useMemo<AppPageApi>(() => {
    return {
      page: async (input, signal) => {
        const cur = latestRef.current;
        if (input.fresh && cur.onRefresh && !cur.api) {
          cur.onRefresh();
        }
        if (cur.api) return cur.api.page(input, signal);
        return (
          cur.pageData ?? {
            appId: cur.doc.id,
            pageId: cur.pageId,
            docHash: "preview",
            fetchedAt: new Date(cur.now ?? Date.now()).toISOString(),
            offline: Boolean(cur.offline),
            sources: {},
            connections: [],
            warnings: [],
          }
        );
      },
      action: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.onRunAction) {
          return cur.onRunAction({
            actionKey: input.actionKey,
            componentId: (input.componentId ?? "cmp_action01") as ComponentId,
            label: input.actionKey,
            ...(input.row ? { row: input.row } : {}),
            ...(input.rowIds ? { rowIds: input.rowIds } : {}),
            ...(input.args ? { args: input.args } : {}),
            ...(input.params ? { params: input.params } : {}),
            ...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
            ...(input.shownConnectionName ? { shownConnectionName: input.shownConnectionName } : {}),
            requestId: input.requestId,
          });
        }
        if (cur.api) return cur.api.action(input, signal);
        return {
          ok: false,
          status: "error",
          requestId: input.requestId,
          message: "Actions aren't connected right now.",
        };
      },
      autoPage: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.api) return cur.api.autoPage(input, signal);
        throw new Error("Record pages aren't available in preview.");
      },
      promoteAutoPage: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.api) return cur.api.promoteAutoPage(input, signal);
        throw new Error("Promoting record pages isn't available in preview.");
      },
      recordHistory: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.api) return cur.api.recordHistory(input, signal);
        return { items: [] };
      },
      recordComments: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.api) return cur.api.recordComments(input, signal);
        return { items: [] };
      },
      flagIssue: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.api) return cur.api.flagIssue(input, signal);
        if (cur.onTellOwner) {
          cur.onTellOwner(input.detail ?? input.title, input.componentId);
          return { issueId: "iss_local", queuedForHub: true, hubStatus: "sent" as const };
        }
        return { issueId: "iss_local", queuedForHub: false, hubStatus: "no_hub" as const };
      },
      bindSlot: async (input, signal) => {
        const cur = latestRef.current;
        if (cur.api) return cur.api.bindSlot(input, signal);
        return { slotBindings: input.connectionId ? { [input.slot]: input.connectionId } : {} };
      },
    };
  }, []);

  const effectiveOrigin = useMemo<AppOrigin | null>(
    () => origin ?? (fromCompany ? { hubAppId: "company-app", release: 1, baseHash: "" } : null),
    [origin, fromCompany],
  );

  const parentMap = useMemo(() => (editing ? componentParentMap(doc) : undefined), [doc, editing]);

  const siblingCountOf = (componentId: ComponentId): number => {
    const placement = parentMap?.get(componentId);
    if (!placement) return topIds.length;
    const p = placement.parent;
    if (p.kind === "page") return doc.pages[p.pageId]?.components.length ?? 0;
    const container = doc.components[p.containerId];
    if (!container) return 0;
    if (p.kind === "column" && container.type === "columns") {
      return container.columns.find((col) => col.id === p.slotId)?.children.length ?? 0;
    }
    if (p.kind === "tab" && container.type === "tabs") {
      return container.tabs.find((tab) => tab.id === p.slotId)?.children.length ?? 0;
    }
    if (container.type === "section" || container.type === "dialog") return container.children.length;
    return 0;
  };

  const wrapChangingPart = (
    componentId: ComponentId,
    component: StudioComponent,
    body: ReactNode,
    _index: number,
  ): ReactNode => {
    const selected = selectedId === componentId;
    const isTopLevel = topIds.includes(componentId);
    const topIndex = isTopLevel ? topIds.indexOf(componentId) : -1;
    const placement = parentMap?.get(componentId);
    const siblingIndex = placement?.index ?? topIndex;
    const siblingTotal = siblingCountOf(componentId);
    const canMoveUp = siblingIndex > 0;
    const canMoveDown = siblingIndex >= 0 && siblingIndex < siblingTotal - 1;

    const onPartKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
      if (!selected) return;
      if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        onMovePart?.(componentId, "up");
      } else if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        onMovePart?.(componentId, "down");
      } else if (e.key === "Escape") {
        e.preventDefault();
        onSelectPart?.(undefined);
      }
    };

    const partEl = (
      <div
        role="region"
        aria-label={partLabel(component)}
        tabIndex={0}
        data-app-part={componentId}
        data-selected={selected ? "true" : undefined}
        onClick={(e) => {
          // Pointing at a part attaches it to the chat without stealing keyboard focus.
          e.stopPropagation();
          onSelectPart?.(componentId);
        }}
        onKeyDown={onPartKeyDown}
        className={cx(
          "group/part relative rounded-xl transition-[box-shadow,border-color] outline-none",
          selected
            ? "ring-2 ring-info/70 ring-offset-2 ring-offset-base"
            : "hover:ring-1 hover:ring-line-2",
        )}
      >
        <div
          className={cx(
            "pointer-events-none absolute -top-3.5 right-2 z-20 flex items-center gap-1 rounded-lg border border-line-2 bg-raised/95 px-1.5 py-0.5 shadow-card backdrop-blur-sm transition-opacity",
            selected
              ? "pointer-events-auto opacity-100"
              : "opacity-0 group-hover/part:pointer-events-auto group-hover/part:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100",
          )}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="px-1 text-2xs font-medium text-fg-2">
            {partKindLabel(component)}
            {partLabel(component) !== partKindLabel(component) ? ` · ${partLabel(component)}` : ""}
          </span>
          <div className="flex items-center gap-0.5">
            {onMovePart && (
              <>
                <button
                  type="button"
                  aria-label="Move up"
                  disabled={!canMoveUp}
                  onClick={() => onMovePart(componentId, "up")}
                  className="icon-btn size-7 disabled:opacity-30"
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  type="button"
                  aria-label="Move down"
                  disabled={!canMoveDown}
                  onClick={() => onMovePart(componentId, "down")}
                  className="icon-btn size-7 disabled:opacity-30"
                >
                  <ArrowDown size={12} />
                </button>
              </>
            )}
            {onDuplicatePart && (
              <button
                type="button"
                aria-label="Duplicate part"
                onClick={() => onDuplicatePart(componentId)}
                className="icon-btn size-7"
              >
                <Copy size={12} />
              </button>
            )}
            {onRemovePart && (
              <button
                type="button"
                aria-label="Remove part"
                onClick={() => onRemovePart(componentId)}
                className="icon-btn size-7 hover:text-bad"
              >
                <Trash2 size={12} />
              </button>
            )}
          </div>
        </div>
        {body}
      </div>
    );

    if (isTopLevel && onInsertPart) {
      return (
        <div key={componentId} className="relative flex flex-col">
          <InlineInserter index={topIndex} onInsert={(type, idx) => onInsertPart(type, idx)} />
          {partEl}
        </div>
      );
    }
    return <div key={componentId}>{partEl}</div>;
  };

  return (
    <div
      className={cx("flex min-w-0 flex-col", readOnlyPreview && "pointer-events-none opacity-95")}
      data-app-canvas
      onClick={() => {
        if (editing && selectedId) onSelectPart?.(undefined);
      }}
    >
      <AppPageView
        doc={doc}
        pageId={pageId}
        {...(pageParams ? { params: pageParams } : {})}
        mode={editing ? "changing" : "use"}
        origin={effectiveOrigin}
        api={bridgedApi}
        initialData={pageData}
        hideHeader
        embedded
        shellShowsSnapshotBanner={shellShowsSnapshotBanner}
        suppressPageError={suppressPageError}
        {...(now !== undefined ? { now } : {})}
        {...(editing ? { wrapPart: wrapChangingPart } : {})}
        emptyPage={
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line-2 px-6 py-12 text-center">
            <p className="text-sm font-medium text-fg">This page is empty</p>
            <p className="max-w-sm text-xs text-fg-3">
              {editing
                ? "Tell Helm in the chat what should go here, or add a part below."
                : "Click Change to tell Helm what should go on this page."}
            </p>
            {editing && onInsertPart && (
              <div className="w-full max-w-xs">
                <InlineInserter index={0} onInsert={(type, idx) => onInsertPart(type, idx)} />
              </div>
            )}
          </div>
        }
        afterPage={
          editing && onInsertPart && topIds.length > 0 ? (
            <InlineInserter index={topIds.length} dropUp onInsert={(type, idx) => onInsertPart(type, idx)} />
          ) : undefined
        }
        onNavigate={(entry) => {
          onRecordDetailChange?.(entry.kind === "auto" || Object.keys(entry.params ?? {}).length > 0);
          if (entry.kind === "page" && onNavigate) {
            const constParams: Record<string, { const: string | number | boolean }> = {};
            for (const [k, v] of Object.entries(entry.params ?? {})) {
              if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
                constParams[k] = { const: v };
              }
            }
            const nextLink: StudioLink = {
              kind: "page",
              pageId: entry.pageId,
              ...(Object.keys(constParams).length > 0 ? { params: constParams } : {}),
            };
            onNavigate(nextLink);
          }
        }}
        onAskHelmToFix={
          onAskHelmFix
            ? (ctx) => onAskHelmFix(ctx.message, ctx.componentId)
            : undefined
        }
        onOpenConnections={onOpenConnections}
        onOpenApp={onOpenOtherApp}
      />
    </div>
  );
}
