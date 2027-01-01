import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  Flag,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  type AppAction,
  type AppDoc,
  type AppsActionResult,
  type AppsPageResult,
  type AppSourceState,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioCatalogType,
  type StudioComponent,
  type StudioLink,
  type StudioTableComponent,
  newId,
} from "@helm/protocol";
import { cx, Modal, Pill, Spinner } from "../../components/ui";
import {
  formatClockTime,
  friendlySourceError,
  partKindLabel,
  partLabel,
  resolveLinkParams,
  searchParts,
} from "./app-helpers";

/**
 * Adapter & fallback renderer for an App page (`AppDoc` + live `AppsPageResult`).
 *
 * A5 owns `AppPageView.tsx` and `parts/**`. Until A5 merges into this branch,
 * `AppPageCanvas` renders real live data (tables, filters, details, forms,
 * buttons, stats, containers, errors, offline/stale states, mobile cards,
 * sticky bulk bars, and confirm boxes) AND Changing-mode overlays (click-to-point
 * without stealing focus, inline `+` inserter with short list + search, move/duplicate/delete).
 *
 * When A5 lands, swap the body renderer inside this one file to `<AppPageView ... />`.
 */

export interface AppPageCanvasProps {
  doc: AppDoc;
  pageId: PageId;
  pageData?: AppsPageResult;
  loading?: boolean;
  offline?: boolean;
  /** True while in Changing mode: shows part click-to-point, inline `+`, and dry-run action banner. */
  editing?: boolean;
  /** True when previewing an older version in History. */
  readOnlyPreview?: boolean;
  /** Is this app from the company (enables "Tell the owner" on part errors). */
  fromCompany?: boolean;
  selectedId?: ComponentId;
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
    confirmed?: boolean;
    requestId: string;
  }): Promise<AppsActionResult>;
  onAskHelmFix?(detail: string, componentId?: ComponentId): void;
  onTellOwner?(detail: string, componentId?: ComponentId): void;
}

function readField(row: Record<string, unknown> | undefined, path: string): unknown {
  if (!row) return undefined;
  const parts = path.split(".");
  let cur: unknown = row;
  for (const part of parts) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function formatCell(value: unknown, format?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (format === "date" || format === "datetime") {
    const ts = Date.parse(String(value));
    if (Number.isFinite(ts)) {
      return format === "date"
        ? new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric" })
        : new Date(ts).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    }
  }
  if (format === "badge") {
    return String(value).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return String(value);
}

function primaryRowLabel(table: StudioTableComponent, row: Record<string, unknown>): string {
  const first = table.columns[0];
  const second = table.columns[1];
  const a = first ? formatCell(readField(row, first.field), first.format) : undefined;
  const b = second ? formatCell(readField(row, second.field), second.format) : undefined;
  if (a && a !== "—" && b && b !== "—") return `${a} · ${b}`;
  if (a && a !== "—") return a;
  return String(row[table.rowIdField ?? "id"] ?? "this item");
}

function badgeTone(val: unknown): "ok" | "warn" | "bad" | "info" | "quiet" {
  const s = String(val ?? "").toLowerCase();
  if (/late|overdue|urgent|failed|cancel|high|error/.test(s)) return "bad";
  if (/pending|warn|delay|hold|medium|wait/.test(s)) return "warn";
  if (/done|deliver|complete|paid|active|ready|ok/.test(s)) return "ok";
  if (/progress|route|dispatch|transit/.test(s)) return "info";
  return "quiet";
}

/** Inline `+` popover between parts: short list of common parts + search. */
function InlineInserter({ index, onInsert }: { index: number; onInsert(type: StudioCatalogType, index: number): void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const items = useMemo(() => searchParts(query), [query]);

  return (
    <div ref={ref} className="group/ins relative flex items-center justify-center py-1" data-inline-inserter={index}>
      <div className="h-px flex-1 bg-transparent transition-colors group-hover/ins:bg-line" />
      <button
        type="button"
        aria-label="Add a part here"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setQuery("");
          setOpen((v) => !v);
        }}
        className={cx(
          "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-2xs font-medium transition-all",
          open
            ? "border-info/40 bg-info-soft text-fg"
            : "border-line bg-surface text-fg-3 opacity-70 hover:border-line-2 hover:bg-hover hover:text-fg hover:opacity-100 focus-visible:opacity-100",
        )}
      >
        <Plus size={11} />
        <span className="hidden sm:inline">Add</span>
      </button>
      <div className="h-px flex-1 bg-transparent transition-colors group-hover/ins:bg-line" />

      {open && (
        <div
          role="dialog"
          aria-label="Add a part"
          onClick={(e) => e.stopPropagation()}
          className="absolute top-[calc(100%+4px)] left-1/2 z-40 w-[min(320px,calc(100vw-32px))] -translate-x-1/2 rounded-xl border border-line-2 bg-raised p-2 shadow-pop animate-pop-in"
        >
          <div className="relative mb-1.5">
            <Search size={12} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3" />
            <input
              autoFocus
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search parts…"
              aria-label="Search parts"
              className="field h-7 w-full pr-2 pl-7 text-xs"
            />
          </div>
          <div className="grid max-h-[260px] grid-cols-2 gap-1 overflow-y-auto">
            {items.length === 0 ? (
              <p className="col-span-2 py-4 text-center text-xs text-fg-3">No matching parts</p>
            ) : (
              items.map((item) => (
                <button
                  key={item.type}
                  type="button"
                  onClick={() => {
                    onInsert(item.type, index);
                    setOpen(false);
                  }}
                  className="flex flex-col items-start rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
                >
                  <span className="text-xs font-medium text-fg">{item.label}</span>
                  <span className="line-clamp-1 text-2xs text-fg-3">{item.hint}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Calm in-place error card that never breaks the rest of the page. */
function PartErrorBox({
  source,
  fromCompany,
  editing,
  onRetry,
  onAskHelmFix,
  onTellOwner,
}: {
  source: AppSourceState;
  fromCompany?: boolean;
  editing?: boolean;
  onRetry?(): void;
  onAskHelmFix?(): void;
  onTellOwner?(): void;
}) {
  const { title, hint } = friendlySourceError(source.errorKind, source.errorMessage);
  return (
    <div role="alert" className="flex flex-col gap-2.5 rounded-xl border border-bad/25 bg-bad-soft/60 p-4 text-sm" data-part-error>
      <div className="flex items-start gap-2.5">
        <AlertCircle size={15} className="mt-0.5 shrink-0 text-bad" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-fg">{title}</p>
          <p className="mt-0.5 text-xs text-fg-2">{hint}</p>
          {source.fetchedAt && (
            <p className="mt-1 text-2xs text-fg-3">Last updated at {formatClockTime(source.fetchedAt)}</p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {onRetry && (
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={onRetry}>
            <RefreshCw size={12} /> Try again
          </button>
        )}
        {onAskHelmFix && (
          <button type="button" className="btn h-7 px-2.5 text-xs" onClick={onAskHelmFix}>
            <Sparkles size={12} /> {editing ? "Fix in chat" : "Ask Helm to fix it"}
          </button>
        )}
        {fromCompany && onTellOwner && (
          <button type="button" className="btn btn-ghost h-7 px-2.5 text-xs" onClick={onTellOwner}>
            <Flag size={12} /> Tell the owner
          </button>
        )}
      </div>
    </div>
  );
}

/** Confirmation sheet naming the record + Helm's unforgeable server/tool/args summary. */
function ActionConfirmModal({
  pending,
  busy,
  onConfirm,
  onClose,
}: {
  pending: {
    title: string;
    message?: string;
    confirmLabel: string;
    summary?: AppsActionResult["summary"];
  };
  busy: boolean;
  onConfirm(): void;
  onClose(): void;
}) {
  return (
    <Modal title={pending.title} description={pending.message} onClose={onClose} width={440}>
      <div className="flex flex-col gap-3">
        {pending.summary && (
          <div className="rounded-lg border border-line bg-field p-3 text-xs text-fg-2" data-unforgeable-summary>
            <p className="font-medium text-fg">What Helm will send</p>
            <p className="mt-1 text-fg-2">
              {pending.summary.connection} · <span className="font-mono text-2xs">{pending.summary.tool}</span>
            </p>
            {Object.keys(pending.summary.args).length > 0 && (
              <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-2xs">
                {Object.entries(pending.summary.args).map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt className="text-fg-3">{k}</dt>
                    <dd className="truncate font-mono text-fg">{typeof v === "string" ? v : JSON.stringify(v)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={onConfirm} disabled={busy}>
            {busy && <Spinner size={12} className="text-primary-ink" />}
            {pending.confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function AppPageCanvas(props: AppPageCanvasProps) {
  const {
    doc,
    pageId,
    pageData,
    loading = false,
    editing = false,
    readOnlyPreview = false,
    fromCompany = false,
    selectedId,
    onSelectPart,
    onInsertPart,
    onMovePart,
    onDuplicatePart,
    onRemovePart,
    onNavigate,
    onRefresh,
    onFiltersChange,
    filters = {},
    onPageChange,
    onRunAction,
    onAskHelmFix,
    onTellOwner,
  } = props;

  const page = doc.pages[pageId];
  const [selectedRows, setSelectedRows] = useState<Record<string, string[]>>({});
  const [actionNotice, setActionNotice] = useState<{ tone: "ok" | "warn" | "bad" | "info"; text: string; componentId?: ComponentId }>();
  const [pendingConfirm, setPendingConfirm] = useState<{
    actionKey: string;
    componentId: ComponentId;
    label: string;
    row?: Record<string, unknown>;
    rowIds?: string[];
    args?: Record<string, unknown>;
    requestId: string;
    title: string;
    message?: string;
    confirmLabel: string;
    summary?: AppsActionResult["summary"];
  }>();
  const [actionBusy, setActionBusy] = useState(false);
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({});
  const [formErrors, setFormErrors] = useState<Record<string, Record<string, string>>>({});
  const [activeTabs, setActiveTabs] = useState<Record<string, string>>({});

  useEffect(() => {
    setSelectedRows({});
    setActionNotice(undefined);
  }, [pageId, doc.id]);

  const invokeAction = async (req: {
    actionKey: string;
    componentId: ComponentId;
    label: string;
    action?: AppAction;
    row?: Record<string, unknown>;
    rowIds?: string[];
    args?: Record<string, unknown>;
    confirmed?: boolean;
    requestId?: string;
  }) => {
    if (readOnlyPreview) return;
    const requestId = req.requestId ?? newId("command");
    if (!onRunAction) {
      if (editing) {
        setActionNotice({ tone: "info", text: `Trying out: "${req.label}" — nothing is sent.`, componentId: req.componentId });
      }
      return;
    }
    setActionBusy(true);
    try {
      const res = await onRunAction({
        actionKey: req.actionKey,
        componentId: req.componentId,
        label: req.label,
        row: req.row,
        rowIds: req.rowIds,
        args: req.args,
        confirmed: req.confirmed,
        requestId,
      });
      if (res.status === "needs_confirm") {
        setPendingConfirm({
          actionKey: req.actionKey,
          componentId: req.componentId,
          label: req.label,
          row: req.row,
          rowIds: req.rowIds,
          args: req.args,
          requestId,
          title: res.confirm?.title || `${req.label}?`,
          message: res.confirm?.message,
          confirmLabel: res.confirm?.confirmLabel || req.label,
          summary: res.summary,
        });
        return;
      }
      setPendingConfirm(undefined);
      if (res.status === "dry_run") {
        setActionNotice({
          tone: "info",
          text: res.message || `Trying out: "${req.label}" — nothing is sent.`,
          componentId: req.componentId,
        });
        return;
      }
      if (res.status === "uncertain") {
        setActionNotice({
          tone: "warn",
          text: res.message || "We don't know whether it worked. Refresh to check before trying again.",
          componentId: req.componentId,
        });
        return;
      }
      if (!res.ok || res.status === "error") {
        if (res.fieldErrors) {
          setFormErrors((prev) => ({ ...prev, [req.componentId]: res.fieldErrors! }));
        }
        setActionNotice({
          tone: "bad",
          text: res.message || `Couldn't finish "${req.label}".`,
          componentId: req.componentId,
        });
        return;
      }
      setFormErrors((prev) => {
        if (!prev[req.componentId]) return prev;
        const next = { ...prev };
        delete next[req.componentId];
        return next;
      });
      setSelectedRows((prev) => ({ ...prev, [req.componentId]: [] }));
      setActionNotice({ tone: "ok", text: res.message || `${req.label} — done.`, componentId: req.componentId });
      if (res.goTo) onNavigate?.(res.goTo, { row: req.row });
      if (res.refresh) onRefresh?.();
    } catch (err) {
      setActionNotice({
        tone: "bad",
        text: err instanceof Error ? err.message : `Couldn't finish "${req.label}".`,
        componentId: req.componentId,
      });
    } finally {
      setActionBusy(false);
    }
  };

  if (!page) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-fg-3">
        This page couldn't be found.
      </div>
    );
  }

  const wrapEditable = (componentId: ComponentId, component: StudioComponent, idx: number, total: number, content: ReactNode) => {
    if (!editing) return <div key={componentId} data-app-part={componentId}>{content}</div>;
    const selected = selectedId === componentId;
    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        onMovePart?.(componentId, "up");
      } else if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        onMovePart?.(componentId, "down");
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        onRemovePart?.(componentId);
      } else if (e.key === "Escape") {
        e.preventDefault();
        onSelectPart?.(undefined);
      }
    };
    return (
      <div
        key={componentId}
        tabIndex={0}
        role="region"
        aria-label={`${partLabel(component)} (${partKindLabel(component)})`}
        data-app-part={componentId}
        data-selected={selected || undefined}
        onClick={(e) => {
          e.stopPropagation();
          onSelectPart?.(componentId);
        }}
        onKeyDown={onKeyDown}
        className={cx(
          "group/part relative rounded-xl transition-all outline-none",
          selected
            ? "ring-2 ring-info/70 ring-offset-2 ring-offset-canvas"
            : "hover:ring-1 hover:ring-line-2 hover:ring-offset-2 hover:ring-offset-canvas",
        )}
      >
        <div
          className={cx(
            "absolute -top-3 right-2 z-20 flex items-center gap-0.5 rounded-lg border border-line-2 bg-raised px-1 py-0.5 shadow-card transition-opacity",
            selected ? "opacity-100" : "opacity-0 group-hover/part:opacity-100 focus-within:opacity-100",
          )}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="px-1.5 text-2xs font-medium text-fg-2">{partLabel(component)}</span>
          <button
            type="button"
            disabled={idx === 0}
            aria-label={`Move ${partLabel(component)} up`}
            title="Move up (Alt+Up)"
            onClick={() => onMovePart?.(componentId, "up")}
            className="icon-btn size-5 disabled:opacity-30"
          >
            <ArrowUp size={11} />
          </button>
          <button
            type="button"
            disabled={idx >= total - 1}
            aria-label={`Move ${partLabel(component)} down`}
            title="Move down (Alt+Down)"
            onClick={() => onMovePart?.(componentId, "down")}
            className="icon-btn size-5 disabled:opacity-30"
          >
            <ArrowDown size={11} />
          </button>
          <button
            type="button"
            aria-label={`Duplicate ${partLabel(component)}`}
            title="Duplicate"
            onClick={() => onDuplicatePart?.(componentId)}
            className="icon-btn size-5"
          >
            <Copy size={11} />
          </button>
          <button
            type="button"
            aria-label={`Remove ${partLabel(component)}`}
            title="Remove"
            onClick={() => onRemovePart?.(componentId)}
            className="icon-btn size-5 hover:text-bad"
          >
            <Trash2 size={11} />
          </button>
        </div>
        {content}
      </div>
    );
  };

  const renderComponent = (componentId: ComponentId): ReactNode => {
    const comp = doc.components[componentId];
    if (!comp) return null;

    if (comp.type === "filters") {
      return (
        <div className="flex flex-wrap items-end gap-2.5 rounded-xl border border-line bg-surface p-3 shadow-card">
          {comp.fields.length === 0 ? (
            <span className="text-xs text-fg-3">No filters set up yet.</span>
          ) : (
            comp.fields.map((field) => {
              const val = String(filters[field.key] ?? "");
              return (
                <label key={field.id ?? field.key} className="flex min-w-[140px] flex-1 flex-col gap-1 text-xs text-fg-2">
                  <span>{field.label}</span>
                  {field.input === "select" ? (
                    <select
                      className="field h-8 text-xs"
                      value={val}
                      onChange={(e) => onFiltersChange?.({ ...filters, [field.key]: e.target.value || undefined })}
                    >
                      <option value="">All</option>
                      {(field.options ?? []).map((opt) => (
                        <option key={String(opt.value)} value={String(opt.value)}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={field.input === "date" ? "date" : field.input === "number" ? "number" : "text"}
                      className="field h-8 text-xs"
                      placeholder={`Filter by ${field.label.toLowerCase()}…`}
                      value={val}
                      onChange={(e) => onFiltersChange?.({ ...filters, [field.key]: e.target.value || undefined })}
                    />
                  )}
                </label>
              );
            })
          )}
        </div>
      );
    }

    if (comp.type === "table") {
      const source = comp.query ? pageData?.sources[comp.query] : undefined;
      if (source?.status === "error" && (!source.rows || source.rows.length === 0)) {
        return (
          <PartErrorBox
            source={source}
            fromCompany={fromCompany}
            editing={editing}
            onRetry={onRefresh}
            onAskHelmFix={() => onAskHelmFix?.(`Fix the "${comp.title || "Table"}" part: ${source.errorMessage || "it couldn't load"}.`, componentId)}
            onTellOwner={() => onTellOwner?.(`${comp.title || "Table"}: ${source.errorMessage || "failed to load"}`, componentId)}
          />
        );
      }
      const rows = source?.rows ?? [];
      const rowIdField = comp.rowIdField ?? "id";
      const pageNum = source?.page ?? 1;
      const pageSize = source?.pageSize ?? (rows.length || 25);
      const startIdx = rows.length ? (pageNum - 1) * pageSize + 1 : 0;
      const endIdx = rows.length ? startIdx + rows.length - 1 : 0;
      const countText = source?.total !== undefined
        ? `${startIdx}–${endIdx} of ${source.total}`
        : rows.length > 0
          ? `${rows.length} ${rows.length === 1 ? "row" : "rows"}${source?.hasMore ? "+" : ""}`
          : "0 rows";
      const chosen = selectedRows[componentId] ?? [];
      const toggleRow = (id: string) => {
        setSelectedRows((prev) => {
          const cur = prev[componentId] ?? [];
          const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
          return { ...prev, [componentId]: next };
        });
      };

      return (
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {comp.title && <h3 className="truncate text-sm font-medium text-fg">{comp.title}</h3>}
              <span className="text-xs text-fg-3 tnum">{countText}</span>
              {source?.scanned !== undefined && (
                <span className="text-2xs text-fg-3">· looked at {source.scanned}</span>
              )}
            </div>
            {source?.status === "error" && (
              <span className="text-2xs text-warn">Showing saved view · couldn't refresh</span>
            )}
          </div>

          {loading && (
            <div className="h-0.5 w-full overflow-hidden bg-field" aria-hidden>
              <div className="h-full w-1/3 bg-info animate-indeterminate" />
            </div>
          )}

          {rows.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-fg-3">
              {loading ? "Loading…" : comp.emptyText || "Nothing here yet."}
            </div>
          ) : (
            <>
              {/* Wide view: crisp table with ellipsis truncation & sticky right chevron */}
              <div className={cx("hidden overflow-x-auto sm:block transition-opacity", loading && "opacity-60")}>
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-line text-2xs tracking-wide text-fg-3 uppercase">
                      {(comp.selection || comp.batchAction) && <th className="w-9 px-3 py-2" aria-label="Select" />}
                      {comp.columns.map((col) => (
                        <th key={col.id ?? col.field} className="max-w-[240px] px-3 py-2 font-medium whitespace-nowrap">
                          {col.label}
                        </th>
                      ))}
                      {(comp.rowButtons?.length || comp.rowLink) && <th className="sticky right-0 bg-surface px-3 py-2 text-right font-medium" />}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, rIdx) => {
                      const rowId = String(row[rowIdField] ?? rIdx);
                      const isSelected = chosen.includes(rowId);
                      return (
                        <tr
                          key={rowId}
                          tabIndex={comp.rowLink ? 0 : undefined}
                          onClick={() => {
                            if (!editing && comp.rowLink) onNavigate?.(comp.rowLink, { row });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !editing && comp.rowLink) {
                              e.preventDefault();
                              onNavigate?.(comp.rowLink, { row });
                            }
                          }}
                          className={cx(
                            "border-b border-line last:border-0 transition-colors",
                            comp.rowLink && !editing && "cursor-pointer hover:bg-hover focus-visible:bg-hover focus-visible:outline-none",
                            isSelected && "bg-info-soft/40",
                          )}
                        >
                          {(comp.selection || comp.batchAction) && (
                            <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                aria-label={`Select ${primaryRowLabel(comp, row)}`}
                                checked={isSelected}
                                onChange={() => toggleRow(rowId)}
                              />
                            </td>
                          )}
                          {comp.columns.map((col) => {
                            const raw = readField(row, col.field);
                            const text = formatCell(raw, col.format);
                            return (
                              <td
                                key={col.id ?? col.field}
                                title={text}
                                className={cx(
                                  "px-3 py-2.5",
                                  col.format === "mono" ? "font-mono text-xs text-fg whitespace-nowrap" : "text-fg-2",
                                )}
                              >
                                {col.format === "badge" ? (
                                  <Pill tone={badgeTone(raw)}>{text}</Pill>
                                ) : (
                                  <span className="block max-w-[170px] truncate">{text}</span>
                                )}
                              </td>
                            );
                          })}
                          {(comp.rowButtons?.length || comp.rowLink) && (
                            <td
                              className="sticky right-0 border-l border-line/60 bg-surface px-3 py-2 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {comp.rowButtons?.map((btn) => (
                                  <button
                                    key={btn.id ?? btn.label}
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => {
                                      if (btn.action) {
                                        void invokeAction({
                                          actionKey: `row:${componentId}:${btn.id ?? btn.label}`,
                                          componentId,
                                          label: btn.label,
                                          action: btn.action,
                                          row,
                                        });
                                      } else if (btn.link) {
                                        onNavigate?.(btn.link, { row });
                                      }
                                    }}
                                    className={cx(
                                      "btn h-7 px-2.5 text-xs",
                                      btn.tone === "danger" && "btn-danger",
                                    )}
                                  >
                                    {btn.label}
                                  </button>
                                ))}
                                {comp.rowLink && (
                                  <button
                                    type="button"
                                    aria-label={`Open ${primaryRowLabel(comp, row)}`}
                                    onClick={() => onNavigate?.(comp.rowLink!, { row })}
                                    className="icon-btn size-7 text-fg-3 hover:text-fg"
                                  >
                                    <ChevronRight size={14} />
                                  </button>
                                )}
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Narrow (420 px) card layout: name, status badge, right-aligned chevron, row actions */}
              <ul className={cx("flex flex-col divide-y divide-line sm:hidden transition-opacity", loading && "opacity-60")}>
                {rows.map((row, rIdx) => {
                  const rowId = String(row[rowIdField] ?? rIdx);
                  const first = comp.columns[0];
                  const statusCol = comp.columns.find((c) => c.format === "badge");
                  const subtitleCols = comp.columns.filter((c) => c !== first && c !== statusCol).slice(0, 2);
                  return (
                    <li key={rowId} className="flex flex-col gap-2 px-3.5 py-3">
                      <div
                        className="flex items-center gap-2"
                        onClick={() => { if (!editing && comp.rowLink) onNavigate?.(comp.rowLink, { row }); }}
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-fg">
                            {first ? formatCell(readField(row, first.field), first.format) : rowId}
                          </p>
                          {subtitleCols.length > 0 && (
                            <p className="mt-0.5 truncate text-xs text-fg-3">
                              {subtitleCols.map((c) => formatCell(readField(row, c.field), c.format)).join(" · ")}
                            </p>
                          )}
                        </div>
                        {statusCol && (
                          <Pill tone={badgeTone(readField(row, statusCol.field))}>
                            {formatCell(readField(row, statusCol.field), "badge")}
                          </Pill>
                        )}
                        {comp.rowLink && <ChevronRight size={15} className="ml-auto shrink-0 text-fg-3" aria-hidden />}
                      </div>
                      {comp.rowButtons && comp.rowButtons.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {comp.rowButtons.map((btn) => (
                            <button
                              key={btn.id ?? btn.label}
                              type="button"
                              className={cx("btn h-7 px-2.5 text-xs", btn.tone === "danger" && "btn-danger")}
                              onClick={() => {
                                if (btn.action) {
                                  void invokeAction({
                                    actionKey: `row:${componentId}:${btn.id ?? btn.label}`,
                                    componentId,
                                    label: btn.label,
                                    action: btn.action,
                                    row,
                                  });
                                } else if (btn.link) {
                                  onNavigate?.(btn.link, { row });
                                }
                              }}
                            >
                              {btn.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {/* Paging footer */}
          {comp.query && (pageNum > 1 || source?.hasMore) && (
            <div className="flex items-center justify-between border-t border-line px-4 py-2 text-xs text-fg-3">
              <span>Page {pageNum}</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-xs"
                  disabled={pageNum <= 1 || loading}
                  onClick={() => onPageChange?.(comp.query!, pageNum - 1)}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn h-7 px-2.5 text-xs"
                  disabled={!source?.hasMore || loading}
                  onClick={() => onPageChange?.(comp.query!, pageNum + 1)}
                >
                  Next
                </button>
              </div>
            </div>
          )}

          {/* Sticky bottom bulk selection bar */}
          {comp.batchAction && chosen.length > 0 && (
            <div
              className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-info/30 bg-raised px-4 py-2.5 shadow-dock"
              data-bulk-action-bar
            >
              <span className="text-xs font-medium text-fg">
                {chosen.length} selected
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn btn-ghost h-7 px-2 text-xs"
                  onClick={() => setSelectedRows((prev) => ({ ...prev, [componentId]: [] }))}
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  className={cx("btn h-7 px-3 text-xs", comp.batchAction.tone === "danger" ? "btn-danger" : "btn-primary")}
                  onClick={() =>
                    void invokeAction({
                      actionKey: `batch:${componentId}`,
                      componentId,
                      label: comp.batchAction!.label,
                      rowIds: chosen,
                    })
                  }
                >
                  {comp.batchAction.label}
                </button>
              </div>
            </div>
          )}
        </div>
      );
    }

    if (comp.type === "detail") {
      const source = comp.query ? pageData?.sources[comp.query] : undefined;
      if (source?.status === "error") {
        return (
          <PartErrorBox
            source={source}
            fromCompany={fromCompany}
            editing={editing}
            onRetry={onRefresh}
            onAskHelmFix={() => onAskHelmFix?.(`Fix the details card: ${source.errorMessage || "it couldn't load"}.`, componentId)}
            onTellOwner={() => onTellOwner?.(`Details card: ${source.errorMessage || "failed to load"}`, componentId)}
          />
        );
      }
      const record = (source?.data && typeof source.data === "object" ? source.data : source?.rows?.[0]) as Record<string, unknown> | undefined;
      const heading = comp.titleField && record ? formatCell(readField(record, comp.titleField)) : "Details";
      return (
        <div className="rounded-xl border border-line bg-surface p-4 shadow-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
            <h3 className="text-base font-semibold text-fg">{heading}</h3>
            {comp.actions && comp.actions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {comp.actions.map((act) => (
                  <button
                    key={act.id ?? act.label}
                    type="button"
                    disabled={actionBusy}
                    onClick={() =>
                      void invokeAction({
                        actionKey: `detail:${componentId}:${act.id ?? act.label}`,
                        componentId,
                        label: act.label,
                        action: act,
                        row: record,
                      })
                    }
                    className={cx("btn h-7 px-2.5 text-xs", act.tone === "accent" && "btn-primary", act.tone === "danger" && "btn-danger")}
                  >
                    {act.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {!record ? (
            <p className="py-5 text-sm text-fg-3">{comp.emptyText || "No record loaded yet."}</p>
          ) : (
            <dl className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {comp.fields.map((f) => {
                const raw = readField(record, f.field);
                const text = formatCell(raw, f.format);
                return (
                  <div key={f.id ?? f.field} className="flex flex-col gap-0.5">
                    <dt className="text-2xs text-fg-3">{f.label}</dt>
                    <dd className="text-sm text-fg">
                      {f.format === "badge" ? <Pill tone={badgeTone(raw)}>{text}</Pill> : text}
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
        </div>
      );
    }

    if (comp.type === "form") {
      const vals = formValues[componentId] ?? {};
      const errs = formErrors[componentId] ?? {};
      return (
        <form
          className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-card"
          onSubmit={(e) => {
            e.preventDefault();
            void invokeAction({
              actionKey: `form:${componentId}`,
              componentId,
              label: comp.submitLabel || comp.title || "Submit",
              args: vals,
            });
          }}
        >
          {comp.title && <h3 className="text-sm font-semibold text-fg">{comp.title}</h3>}
          {comp.description && <p className="text-xs text-fg-3">{comp.description}</p>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {comp.fields.map((field) => (
              <label key={field.id} className="flex flex-col gap-1 text-xs text-fg-2">
                <span>
                  {field.label}
                  {field.required && <span className="ml-0.5 text-bad">*</span>}
                </span>
                {field.input === "textarea" ? (
                  <textarea
                    className="field min-h-[72px] text-xs"
                    placeholder={field.placeholder}
                    value={String(vals[field.name] ?? field.defaultValue ?? "")}
                    onChange={(e) => setFormValues((prev) => ({ ...prev, [componentId]: { ...vals, [field.name]: e.target.value } }))}
                  />
                ) : field.input === "select" ? (
                  <select
                    className="field h-8 text-xs"
                    value={String(vals[field.name] ?? field.defaultValue ?? "")}
                    onChange={(e) => setFormValues((prev) => ({ ...prev, [componentId]: { ...vals, [field.name]: e.target.value } }))}
                  >
                    <option value="">Choose…</option>
                    {(field.options ?? []).map((opt) => (
                      <option key={String(opt.value)} value={String(opt.value)}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type={field.input === "number" ? "number" : field.input === "date" ? "date" : "text"}
                    className="field h-8 text-xs"
                    placeholder={field.placeholder}
                    value={String(vals[field.name] ?? field.defaultValue ?? "")}
                    onChange={(e) => setFormValues((prev) => ({ ...prev, [componentId]: { ...vals, [field.name]: e.target.value } }))}
                  />
                )}
                {field.help && <span className="text-2xs text-fg-3">{field.help}</span>}
                {errs[field.name] && <span className="text-2xs text-bad">{errs[field.name]}</span>}
              </label>
            ))}
          </div>
          <div className="flex justify-end pt-1">
            <button type="submit" className="btn btn-primary h-8 px-3 text-xs" disabled={actionBusy}>
              {comp.submitLabel || "Save"}
            </button>
          </div>
        </form>
      );
    }

    if (comp.type === "section") {
      return (
        <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface/60 p-4">
          {comp.title && <h3 className="text-sm font-semibold text-fg">{comp.title}</h3>}
          {comp.description && <p className="text-xs text-fg-3">{comp.description}</p>}
          {comp.children.length === 0 ? (
            <p className="text-xs text-fg-3">Empty section</p>
          ) : (
            comp.children.map((childId, i) =>
              doc.components[childId]
                ? wrapEditable(childId, doc.components[childId]!, i, comp.children.length, renderComponent(childId))
                : null,
            )
          )}
        </section>
      );
    }

    if (comp.type === "tabs") {
      const currentTabId = activeTabs[componentId] ?? comp.tabs[0]?.id;
      const activeTab = comp.tabs.find((t) => t.id === currentTabId) ?? comp.tabs[0];
      return (
        <div className="flex flex-col gap-3">
          <div role="tablist" className="flex gap-1 border-b border-line">
            {comp.tabs.map((tab) => {
              const active = tab.id === activeTab?.id;
              return (
                <button
                  key={tab.id}
                  role="tab"
                  type="button"
                  aria-selected={active}
                  onClick={() => setActiveTabs((prev) => ({ ...prev, [componentId]: tab.id }))}
                  className={cx(
                    "border-b-2 px-3 py-2 text-xs font-medium transition-colors",
                    active ? "border-fg text-fg" : "border-transparent text-fg-3 hover:text-fg-2",
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-3">
            {(activeTab?.children ?? []).map((childId, i, list) =>
              doc.components[childId]
                ? wrapEditable(childId, doc.components[childId]!, i, list.length, renderComponent(childId))
                : null,
            )}
          </div>
        </div>
      );
    }

    if (comp.type === "columns") {
      return (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {comp.columns.map((col) => (
            <div key={col.id} className="flex flex-col gap-3">
              {col.children.map((childId, i, list) =>
                doc.components[childId]
                  ? wrapEditable(childId, doc.components[childId]!, i, list.length, renderComponent(childId))
                  : null,
              )}
            </div>
          ))}
        </div>
      );
    }

    if (comp.type === "widget") {
      if (comp.kind === "heading") {
        return <h2 className="text-base font-semibold tracking-[-0.01em] text-fg">{comp.text || comp.label}</h2>;
      }
      if (comp.kind === "markdown") {
        return <p className="text-sm leading-relaxed text-fg-2 whitespace-pre-wrap">{comp.text}</p>;
      }
      if (comp.kind === "alert") {
        const toneCls = comp.tone === "danger" ? "border-bad/30 bg-bad-soft text-fg" : comp.tone === "warning" ? "border-warn/30 bg-warn-soft text-fg" : "border-line bg-surface text-fg-2";
        return <div className={cx("rounded-xl border px-4 py-3 text-sm", toneCls)}>{comp.text}</div>;
      }
      if (comp.kind === "badge") {
        return <div><Pill tone={comp.tone === "success" ? "ok" : comp.tone === "danger" ? "bad" : comp.tone === "warning" ? "warn" : "info"}>{comp.text}</Pill></div>;
      }
      if (comp.kind === "stat") {
        const source = comp.query ? pageData?.sources[comp.query] : undefined;
        const firstRow = source?.rows?.[0];
        const liveVal = comp.valueField && firstRow ? readField(firstRow, comp.valueField) : source?.total;
        const display = liveVal !== undefined ? String(liveVal) : comp.value !== undefined ? String(comp.value) : "—";
        return (
          <div className="flex flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3 shadow-card">
            <span className="text-xs text-fg-3">{comp.label}</span>
            <span className="text-2xl font-semibold tracking-[-0.02em] text-fg tnum">
              {display}{comp.unit ? ` ${comp.unit}` : ""}
            </span>
          </div>
        );
      }
      if (comp.kind === "button") {
        return (
          <div>
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => {
                if (comp.action === "refresh") onRefresh?.();
                else if (comp.action === "reset") onFiltersChange?.({});
                else if (comp.action === "link" && comp.link) onNavigate?.(comp.link);
                else if (comp.action === "tool") {
                  void invokeAction({
                    actionKey: `button:${componentId}`,
                    componentId,
                    label: comp.label,
                    action: comp.toolAction,
                  });
                }
              }}
              className={cx(
                "btn h-8 px-3 text-xs",
                comp.tone === "accent" && "btn-primary",
                comp.tone === "danger" && "btn-danger",
              )}
            >
              {comp.label}
            </button>
          </div>
        );
      }
      if (comp.kind === "divider") return <hr className="border-line" />;
      if (comp.kind === "spacer") return <div style={{ height: comp.height ?? 16 }} />;
      return (
        <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-fg-2 shadow-card">
          <span className="font-medium text-fg">{comp.label}</span>
        </div>
      );
    }

    if (comp.type === "code") {
      return (
        <div className="rounded-xl border border-line bg-surface p-4 shadow-card">
          {comp.title && <p className="mb-1 text-xs font-medium text-fg-2">{comp.title}</p>}
          <p className="text-sm text-fg-2">{comp.fallback}</p>
        </div>
      );
    }

    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-fg-2 shadow-card">
        {partLabel(comp)}
      </div>
    );
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3"
      data-app-page-canvas={pageId}
      onClick={() => { if (editing) onSelectPart?.(undefined); }}
    >
      {actionNotice && (
        <div
          role="status"
          data-action-notice
          className={cx(
            "flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs",
            actionNotice.tone === "bad"
              ? "border-bad/30 bg-bad-soft text-fg"
              : actionNotice.tone === "warn"
                ? "border-warn/30 bg-warn-soft text-fg"
                : actionNotice.tone === "ok"
                  ? "border-ok/30 bg-ok-soft text-fg"
                  : "border-info/30 bg-info-soft text-fg",
          )}
        >
          {actionNotice.tone === "ok" ? <Check size={13} className="shrink-0 text-ok" /> : <AlertCircle size={13} className="shrink-0 text-fg-2" />}
          <span className="min-w-0 flex-1">{actionNotice.text}</span>
          {actionNotice.tone === "bad" && onAskHelmFix && (
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() => onAskHelmFix(actionNotice.text, actionNotice.componentId)}
            >
              Ask Helm to fix it
            </button>
          )}
          <button type="button" className="icon-btn size-5" aria-label="Dismiss" onClick={() => setActionNotice(undefined)}>
            <X size={12} />
          </button>
        </div>
      )}

      {page.components.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line-2 px-6 py-14 text-center">
          <p className="text-sm font-medium text-fg">
            {editing ? "This page is empty" : page.emptyText || "Nothing on this page yet"}
          </p>
          <p className="max-w-[340px] text-xs text-fg-3">
            {editing
              ? "Say what you want in the chat on the side, or click Add below to place a part by hand."
              : "Click Change to tell Helm what this page should show."}
          </p>
          {editing && onInsertPart && <InlineInserter index={0} onInsert={onInsertPart} />}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {editing && onInsertPart && <InlineInserter index={0} onInsert={onInsertPart} />}
          {page.components.map((componentId, idx) => {
            const comp = doc.components[componentId];
            if (!comp) return null;
            return (
              <div key={componentId} className="flex flex-col gap-1">
                {wrapEditable(componentId, comp, idx, page.components.length, renderComponent(componentId))}
                {editing && onInsertPart && <InlineInserter index={idx + 1} onInsert={onInsertPart} />}
              </div>
            );
          })}
        </div>
      )}

      {pendingConfirm && (
        <ActionConfirmModal
          pending={pendingConfirm}
          busy={actionBusy}
          onClose={() => setPendingConfirm(undefined)}
          onConfirm={() =>
            void invokeAction({
              actionKey: pendingConfirm.actionKey,
              componentId: pendingConfirm.componentId,
              label: pendingConfirm.label,
              row: pendingConfirm.row,
              rowIds: pendingConfirm.rowIds,
              args: pendingConfirm.args,
              confirmed: true,
              requestId: pendingConfirm.requestId,
            })
          }
        />
      )}
    </div>
  );
}

/** Re-export helper so callers can resolve link params consistently. */
export { resolveLinkParams };
