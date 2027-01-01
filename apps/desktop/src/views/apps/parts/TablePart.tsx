import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Mail,
  Phone,
  Table2,
  X,
} from "lucide-react";
import {
  appActionId,
  cellValue,
  isRowButtonVisible,
  isRowSelectable,
  renderConfirmText,
  resolveLink,
  rowIdOf,
  type ComponentId,
  type QueryId,
  type StudioColumn,
  type StudioFormat,
  type StudioLink,
  type StudioRow,
  type StudioRowButton,
  type StudioSort,
  type StudioTableComponent,
} from "@helm/protocol";
import { cx } from "../../../components/ui";
import { defaultSortForQuery, describeLinkTarget } from "../auto-nav";
import {
  BADGE_CLASSES,
  BADGE_DOT_CLASSES,
  computeColumnWidths,
  detectColumnNumberStyle,
  EMPTY_MARK,
  formatCellText,
  formatDateTimeHuman,
  isNumericColumn,
  resolveActionArgs,
  rowDisplayLabel,
  stableRowKey,
  stateBadgeTone,
  type ColumnNumberStyle,
} from "./format";
import { InlineActionErrorBar, PartErrorCard, RefreshHairline, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * High-density, calm data table (Linear / Airtable Interfaces feel):
 * - Sticky header + sticky left selection checkbox + sticky right actions & disclosure chevron
 * - Smart column widths, numbers right-aligned (tnum), human dates, quiet semantic status badges
 * - Server-side sort & paging ("Showing 1–25 of 300" or "Looked at N records")
 * - Row windowing for 300+ rows & 40+ columns with smooth scrolling and full keyboard ArrowUp/Down/Enter/Space
 * - Floating selection bar pinned to the window's foot when rows are selected
 * - Responsive card layout below 560 px with right-aligned chevron and crisp hierarchy
 * - Skeleton only on first load; thereafter previous rows stay slightly dimmed with a top hairline bar
 */

const ROW_HEIGHT = 42;
const VIRTUAL_THRESHOLD = 80;
const VIRTUAL_OVERSCAN = 8;
const DEFAULT_VIEWPORT_HEIGHT = 540;

export function TablePart({
  ctx,
  componentId,
  component: table,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioTableComponent;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);
  const [hasRightOverflow, setHasRightOverflow] = useState(false);

  const queryId = table.query;
  const query = queryId ? ctx.doc.queries[queryId] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const source = queryId ? ctx.getSource(queryId) : undefined;
  const rows = source?.rows ?? [];

  const columns = table.columns;
  const rowButtons = table.rowButtons ?? [];
  const rowLink = table.rowLink;
  const batchAction = table.batchAction;
  const selectable = Boolean(table.selection || batchAction);
  const narrow = ctx.containerWidth > 0 && ctx.containerWidth < 560;

  // Keep selection valid as rows change (drop ids no longer on this page).
  const pageRowIdMap = useMemo(() => {
    const map = new Map<string, StudioRow>();
    for (const row of rows) {
      const id = rowIdOf(table, row);
      if (id !== undefined) map.set(String(id), row);
    }
    return map;
  }, [rows, table]);

  const validSelectedIds = useMemo(
    () => selectedIds.filter((id) => pageRowIdMap.has(id)),
    [selectedIds, pageRowIdMap],
  );
  const selectedSet = useMemo(() => new Set(validSelectedIds), [validSelectedIds]);

  const eligibleIds = useMemo(() => {
    if (!selectable) return [] as string[];
    const ids: string[] = [];
    for (const row of rows) {
      const id = rowIdOf(table, row);
      if (id !== undefined && isRowSelectable(table, row)) ids.push(String(id));
    }
    return ids;
  }, [rows, selectable, table]);

  const allEligibleSelected = eligibleIds.length > 0 && eligibleIds.every((id) => selectedSet.has(id));

  // Measure horizontal overflow and scroll viewport height.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
      setHasRightOverflow(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [columns.length, rows.length, narrow]);

  // Restore focus & flash when returning from a detail page via Back / Escape.
  useEffect(() => {
    if (!ctx.focusRow) return;
    const idx = rows.findIndex((row, r) => {
      const id = rowIdOf(table, row);
      const key = id === undefined ? `idx:${r}` : stableRowKey(id);
      return key === ctx.focusRow;
    });
    if (idx < 0) return;
    setActiveIndex(idx);
    if (rows.length > VIRTUAL_THRESHOLD && scrollRef.current) {
      const targetTop = Math.max(0, idx * ROW_HEIGHT - viewportHeight / 2);
      scrollRef.current.scrollTop = targetTop;
      setScrollTop(targetTop);
    }
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-row-index="${idx}"]`);
      el?.scrollIntoView?.({ block: "nearest" });
      el?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [ctx.focusRow, rows, table, viewportHeight]);

  // Compute smart column widths, numeric flags, and consistent decimal/currency styles once per snapshot.
  const colMeta = useMemo(() => {
    return columns.map((col) => {
      const numeric = isNumericColumn(col, rows, ctx.doc, ctx.studioResults);
      return {
        column: col,
        numeric,
        numberStyle: numeric ? detectColumnNumberStyle(col, rows, ctx.doc, ctx.studioResults, source?.currency) : undefined,
        widths: computeColumnWidths(col, rows, ctx.doc, ctx.studioResults, ctx.now),
      };
    });
  }, [columns, rows, ctx.doc, ctx.studioResults, ctx.now, source?.currency]);

  const sort: StudioSort | undefined = queryId
    ? (ctx.paging[queryId]?.sort ?? defaultSortForQuery(ctx.doc, queryId))
    : undefined;

  const toggleRowSelection = useCallback((id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  const toggleSelectAll = useCallback(() => {
    if (allEligibleSelected) setSelectedIds([]);
    else setSelectedIds(eligibleIds);
  }, [allEligibleSelected, eligibleIds]);

  const openRow = useCallback(
    (row: StudioRow, rowIndex: number) => {
      if (!rowLink) return;
      const id = rowIdOf(table, row);
      const fromRow = id === undefined ? `idx:${rowIndex}` : stableRowKey(id);
      ctx.followLink(rowLink, { row, fromRow });
    },
    [ctx, rowLink, table],
  );

  const runRowButton = useCallback(
    (btn: StudioRowButton, row: StudioRow, rowIndex: number, triggerEl: HTMLElement | null) => {
      const id = rowIdOf(table, row);
      const rowKey = id === undefined ? `idx:${rowIndex}` : stableRowKey(id);
      if (btn.action) {
        const actionKey = appActionId({ kind: "rowButton", button: btn });
        if (!actionKey) return;
        const label = rowDisplayLabel(ctx.doc, table, row, ctx.studioResults, ctx.now);
        const args = resolveActionArgs(btn.action.input, {
          params: ctx.params,
          filters: ctx.filters,
          row,
        });
        const confirmTitle = btn.action.confirm?.title
          ? renderConfirmText(btn.action.confirm.title, { count: 1, record: row })
          : `${btn.action.label} — ${label}?`;
        const confirmMessage = btn.action.confirm?.message
          ? renderConfirmText(btn.action.confirm.message, { count: 1, record: row })
          : `This will run “${btn.action.label}” for ${label}.`;
        void ctx.runAction({
          actionKey,
          label: btn.action.label,
          targetLabel: label,
          anchor: `row:${componentId}:${rowKey}`,
          componentId,
          actionDef: btn.action,
          args,
          row,
          confirmHint: {
            title: confirmTitle,
            message: confirmMessage,
            ...(btn.action.confirm?.confirmLabel ? { confirmLabel: btn.action.confirm.confirmLabel } : {}),
            ...(btn.action.tone ? { tone: btn.action.tone } : btn.tone ? { tone: btn.tone } : {}),
          },
          triggerEl,
        });
      } else if (btn.link) {
        ctx.followLink(btn.link, { row, fromRow: rowKey });
      }
    },
    [componentId, ctx, table],
  );

  const runBatchAction = useCallback(
    (triggerEl: HTMLElement | null) => {
      if (!batchAction || validSelectedIds.length === 0) return;
      const firstRow = pageRowIdMap.get(validSelectedIds[0]!);
      const selectedLabels = validSelectedIds
        .slice(0, 3)
        .map((id) => {
          const r = pageRowIdMap.get(id);
          return r ? rowDisplayLabel(ctx.doc, table, r, ctx.studioResults, ctx.now) : `#${id}`;
        });
      const extra = validSelectedIds.length > 3 ? ` and ${validSelectedIds.length - 3} more` : "";
      const named = `${selectedLabels.join(", ")}${extra}`;

      const args = resolveActionArgs(batchAction.input, {
        params: ctx.params,
        filters: ctx.filters,
        rowIds: validSelectedIds,
      });

      const title = renderConfirmText(batchAction.confirm.title, {
        count: validSelectedIds.length,
        ...(firstRow ? { record: firstRow } : {}),
      });
      const message = batchAction.confirm.message
        ? `${renderConfirmText(batchAction.confirm.message, { count: validSelectedIds.length, ...(firstRow ? { record: firstRow } : {}) })} (${named})`
        : `Applies to ${named}.`;

      const batchActionKey = appActionId({ kind: "batch", componentId, batchAction });
      if (!batchActionKey) return;
      void ctx
        .runAction({
          actionKey: batchActionKey,
          label: batchAction.label,
          targetLabel: named,
          anchor: `batch:${componentId}`,
          componentId,
          actionDef: {
            label: batchAction.label,
            connection: batchAction.connection,
            tool: batchAction.tool,
            input: batchAction.input,
            ...(batchAction.record ? { record: batchAction.record } : {}),
            confirm: batchAction.confirm,
            ...(batchAction.tone ? { tone: batchAction.tone } : {}),
          },
          args,
          rowIds: validSelectedIds,
          ...(firstRow ? { row: firstRow } : {}),
          confirmHint: {
            title,
            message,
            confirmLabel: batchAction.confirm.confirmLabel ?? batchAction.label,
            tone: batchAction.tone ?? "accent",
          },
          triggerEl,
        })
        .then((res) => {
          if (res?.status === "done") setSelectedIds([]);
        });
    },
    [batchAction, componentId, ctx, pageRowIdMap, table, validSelectedIds],
  );

  // Move keyboard focus between rows (handles virtualized rows smoothly).
  const moveFocusToRow = useCallback(
    (nextIndex: number) => {
      if (rows.length === 0) return;
      const clamped = Math.max(0, Math.min(rows.length - 1, nextIndex));
      setActiveIndex(clamped);
      if (rows.length > VIRTUAL_THRESHOLD && scrollRef.current) {
        const rowTop = clamped * ROW_HEIGHT;
        const rowBottom = rowTop + ROW_HEIGHT;
        const curTop = scrollRef.current.scrollTop;
        const visibleBottom = curTop + viewportHeight - 40;
        if (rowTop < curTop) {
          scrollRef.current.scrollTop = rowTop;
          setScrollTop(rowTop);
        } else if (rowBottom > visibleBottom) {
          const nextTop = Math.max(0, rowBottom - viewportHeight + 48);
          scrollRef.current.scrollTop = nextTop;
          setScrollTop(nextTop);
        }
      }
      requestAnimationFrame(() => {
        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-row-index="${clamped}"]`);
        el?.focus({ preventScroll: true });
      });
    },
    [rows.length, viewportHeight],
  );

  const handleRowKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>, index: number, row: StudioRow) => {
      // Let inner buttons/inputs handle their own keys.
      if (e.target !== e.currentTarget) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveFocusToRow(index + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        moveFocusToRow(index - 1);
      } else if (e.key === "Home") {
        e.preventDefault();
        moveFocusToRow(0);
      } else if (e.key === "End") {
        e.preventDefault();
        moveFocusToRow(rows.length - 1);
      } else if (e.key === "Enter") {
        if (rowLink) {
          e.preventDefault();
          openRow(row, index);
        }
      } else if (e.key === " ") {
        if (selectable) {
          const id = rowIdOf(table, row);
          if (id !== undefined && isRowSelectable(table, row)) {
            e.preventDefault();
            toggleRowSelection(String(id));
          }
        } else if (rowLink) {
          e.preventDefault();
          openRow(row, index);
        }
      }
    },
    [moveFocusToRow, openRow, rowLink, rows.length, selectable, table, toggleRowSelection],
  );

  if (!queryId || !source) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-dashed border-line-2 px-4 py-6 text-sm text-fg-3">
        <Table2 size={15} aria-hidden />
        <span>This table isn’t connected to data yet.</span>
      </div>
    );
  }

  // First load ONLY: show skeleton (never on refresh).
  if (source.firstLoading) {
    return (
      <section aria-label={table.title ?? "Table"} data-app-part="table" data-part-id={componentId} className="flex flex-col gap-2">
        {table.title && <h3 className="text-[13px] font-semibold text-fg">{table.title}</h3>}
        <TableFirstSkeleton cols={Math.min(Math.max(columns.length, 3), 6)} />
      </section>
    );
  }

  // Hard error with no kept rows.
  if (source.error && rows.length === 0) {
    return (
      <section aria-label={table.title ?? "Table"} data-app-part="table" data-part-id={componentId} className="flex flex-col gap-2">
        {table.title && <h3 className="text-[13px] font-semibold text-fg">{table.title}</h3>}
        <PartErrorCard
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          {...(table.title ? { title: table.title } : {})}
          {...(table.errorText ? { fallbackMessage: table.errorText } : {})}
        />
      </section>
    );
  }

  const pageNo = source.page ?? ctx.paging[queryId]?.page ?? 1;
  const pageSize = source.pageSize ?? (query?.kind === "list" ? (query.pageSize ?? 25) : rows.length || 25);
  const startRowNum = rows.length === 0 ? 0 : (pageNo - 1) * pageSize + 1;
  const endRowNum = rows.length === 0 ? 0 : startRowNum + rows.length - 1;
  const countSummary =
    rows.length === 0
      ? "0 items"
      : source.total !== undefined
        ? `${startRowNum.toLocaleString()}–${endRowNum.toLocaleString()} of ${source.total.toLocaleString()}`
        : source.scanned !== undefined
          ? `${rows.length.toLocaleString()} shown · looked at ${source.scanned.toLocaleString()}`
          : pageNo > 1 || source.hasMore
            ? `${startRowNum.toLocaleString()}–${endRowNum.toLocaleString()}${source.hasMore ? "+" : ""}`
            : `${rows.length.toLocaleString()} ${rows.length === 1 ? "item" : "items"}`;

  const rowTarget = rowLink ? describeLinkTarget(ctx.doc, rowLink, { apps: ctx.appNames, sites: ctx.siteNames }) : undefined;
  const batchError = ctx.getAnchorError(`batch:${componentId}`);

  // Virtual window calculation for large tables (300 rows).
  const isVirtual = !narrow && rows.length > VIRTUAL_THRESHOLD;
  const visibleStart = isVirtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - VIRTUAL_OVERSCAN) : 0;
  const visibleEnd = isVirtual
    ? Math.min(rows.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + VIRTUAL_OVERSCAN)
    : rows.length;
  const topPad = isVirtual ? visibleStart * ROW_HEIGHT : 0;
  const bottomPad = isVirtual ? (rows.length - visibleEnd) * ROW_HEIGHT : 0;

  const hasRightSticky = rowButtons.length > 0 || Boolean(rowLink);
  const totalColSpan = columns.length + (selectable ? 1 : 0) + (hasRightSticky ? 1 : 0);

  return (
    <section
      aria-label={table.title ?? "Table"}
      data-app-part="table"
      data-part-id={componentId}
      className="flex min-w-0 flex-col gap-2"
    >
      {/* Header row with title + count */}
      <div className="flex min-h-6 flex-wrap items-baseline gap-x-2.5 gap-y-1">
        {table.title && <h3 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{table.title}</h3>}
        <span className="text-xs text-fg-3 tnum" data-table-count>
          {countSummary}
        </span>
        {source.refreshing && (
          <span className="text-[11px] text-fg-3" role="status">
            Updating…
          </span>
        )}
      </div>

      {/* Stale strip if refresh failed while kept rows remain visible */}
      {source.error && rows.length > 0 && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          {...(table.title ? { title: table.title } : {})}
        />
      )}

      {/* Main data surface */}
      {narrow ? (
        <NarrowCardsList
          ctx={ctx}
          componentId={componentId}
          table={table}
          queryId={queryId}
          rows={rows}
          columns={columns}
          rowButtons={rowButtons}
          rowLink={rowLink}
          rowTarget={rowTarget}
          selectable={selectable}
          selectedSet={selectedSet}
          sort={sort}
          refreshing={source.refreshing}
          activeIndex={activeIndex}
          onToggleSelect={toggleRowSelection}
          onOpenRow={openRow}
          onRowButton={runRowButton}
          onRowKeyDown={handleRowKeyDown}
        />
      ) : (
        <div className="relative overflow-hidden rounded-xl border border-line bg-surface shadow-card">
          <RefreshHairline active={source.refreshing} />

          <div
            ref={scrollRef}
            data-table-scroll
            className="max-h-[min(640px,70vh)] overflow-auto overscroll-x-contain"
            onScroll={(e) => {
              const el = e.currentTarget;
              if (isVirtual) setScrollTop(el.scrollTop);
              const nextOverflow = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
              if (nextOverflow !== hasRightOverflow) setHasRightOverflow(nextOverflow);
            }}
          >
            <table
              className={cx(
                "w-full border-separate border-spacing-0 text-[12.5px] transition-opacity duration-150",
                source.refreshing && "opacity-60",
              )}
              aria-label={table.title ?? "Data table"}
              aria-busy={source.refreshing || undefined}
            >
              <thead className="sticky top-0 z-20">
                <tr>
                  {selectable && (
                    <th
                      scope="col"
                      className="sticky left-0 z-30 h-9 w-10 border-b border-line bg-surface pr-1 pl-3 text-left [background-image:linear-gradient(var(--c-field),var(--c-field))]"
                    >
                      <input
                        type="checkbox"
                        className="size-3.5 rounded accent-[var(--c-primary)]"
                        aria-label={allEligibleSelected ? "Clear selection on this page" : "Select all on this page"}
                        checked={allEligibleSelected}
                        disabled={eligibleIds.length === 0}
                        onChange={toggleSelectAll}
                      />
                    </th>
                  )}
                  {colMeta.map(({ column, numeric, widths }, i) => (
                    <SortableHeader
                      key={column.id ?? `${column.field}-${i}`}
                      column={column}
                      numeric={numeric}
                      widths={widths}
                      sort={sort}
                      onSort={() => ctx.toggleTableSort(queryId, column.field)}
                    />
                  ))}
                  {hasRightSticky && (
                    <th
                      scope="col"
                      className={cx(
                        "sticky right-0 z-30 h-9 w-px border-b border-line bg-surface px-2.5 text-right [background-image:linear-gradient(var(--c-field),var(--c-field))]",
                        hasRightOverflow && "shadow-[-8px_0_12px_-8px_rgb(0_0_0/0.35)]",
                      )}
                    >
                      <span className="sr-only">Actions</span>
                    </th>
                  )}
                </tr>
              </thead>

              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={totalColSpan} className="h-28 px-4 text-center text-sm text-fg-2">
                      <span>
                        {ctx.offline && !source.cached
                          ? "You’re offline — reconnect to load this list."
                          : ctx.hasActiveFilters()
                            ? (table.emptyText ?? "Nothing matches right now.")
                            : (table.emptyText ?? "Nothing here yet.")}
                      </span>
                      {ctx.hasActiveFilters() && (
                        <>
                          {" "}
                          <button
                            type="button"
                            className="font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg"
                            onClick={() => ctx.clearFilters()}
                          >
                            Clear filters
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ) : (
                  <>
                    {topPad > 0 && (
                      <tr aria-hidden data-virtual-spacer="top">
                        <td colSpan={totalColSpan} style={{ height: topPad, padding: 0, border: 0 }} />
                      </tr>
                    )}
                    {rows.slice(visibleStart, visibleEnd).map((row, offset) => {
                      const idx = visibleStart + offset;
                      const id = rowIdOf(table, row);
                      const idStr = id !== undefined ? String(id) : undefined;
                      const rowKey = id === undefined ? `idx:${idx}` : stableRowKey(id);
                      const isSelected = idStr !== undefined && selectedSet.has(idStr);
                      const eligible = selectable && idStr !== undefined && isRowSelectable(table, row);
                      const isLast = idx === rows.length - 1;
                      const clickable = Boolean(rowLink);
                      const rowLabel = rowDisplayLabel(ctx.doc, table, row, ctx.studioResults, ctx.now);
                      const rowError = ctx.getAnchorError(`row:${componentId}:${rowKey}`);
                      const isFocusedTarget = rowKey === ctx.focusRow;

                      return (
                        <Fragment key={rowKey}>
                          <tr
                            data-row-key={rowKey}
                            data-row-index={idx}
                            tabIndex={clickable || selectable ? (activeIndex === idx || (activeIndex < 0 && idx === 0) ? 0 : -1) : undefined}
                            aria-selected={selectable ? isSelected : undefined}
                            aria-label={clickable && rowTarget ? `${rowLabel}. Opens ${rowTarget.name}` : rowLabel}
                            onFocus={() => setActiveIndex(idx)}
                            onClick={clickable ? () => openRow(row, idx) : undefined}
                            onKeyDown={(e) => handleRowKeyDown(e, idx, row)}
                            className={cx(
                              "group transition-colors duration-75 outline-none",
                              clickable && "cursor-pointer",
                              isSelected
                                ? "bg-info-soft/55 hover:bg-info-soft/75"
                                : "hover:bg-hover/70 focus-visible:bg-hover/90",
                              isFocusedTarget && "animate-[studio-flash_1.5s_ease-out]",
                            )}
                            style={isVirtual ? { height: ROW_HEIGHT } : undefined}
                          >
                            {selectable && (
                              <td
                                className={cx(
                                  "sticky left-0 z-10 w-10 pr-1 pl-3 align-middle",
                                  !isLast && !rowError && "border-b border-line",
                                  isSelected ? "bg-surface [background-image:linear-gradient(var(--c-info-soft),var(--c-info-soft))]" : "bg-surface group-hover:bg-hover",
                                )}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <input
                                  type="checkbox"
                                  className="size-3.5 rounded accent-[var(--c-primary)] disabled:opacity-35"
                                  checked={isSelected}
                                  disabled={!eligible}
                                  aria-label={`Select ${rowLabel}`}
                                  title={!eligible ? "This row can’t be selected" : undefined}
                                  onChange={() => idStr !== undefined && toggleRowSelection(idStr)}
                                  onKeyDown={(e) => e.stopPropagation()}
                                />
                              </td>
                            )}

                            {colMeta.map(({ column, numeric, numberStyle, widths }, cIdx) => {
                              const raw = cellValue(ctx.doc, column, row, ctx.studioResults);
                              const isPrimary = cIdx === 0;
                              return (
                                <td
                                  key={column.id ?? `${column.field}-${cIdx}`}
                                  className={cx(
                                    "h-[42px] px-3 py-1.5 align-middle",
                                    !isLast && !rowError && "border-b border-line",
                                    numeric && "text-right tnum",
                                  )}
                                  style={{ minWidth: widths.min, maxWidth: widths.max }}
                                >
                                  <CellContent
                                    ctx={ctx}
                                    value={raw}
                                    column={column}
                                    row={row}
                                    rowKey={rowKey}
                                    isPrimary={isPrimary}
                                    numeric={numeric}
                                    {...(numberStyle ? { numberStyle } : {})}
                                    clickableRow={clickable}
                                  />
                                </td>
                              );
                            })}

                            {hasRightSticky && (
                              <td
                                className={cx(
                                  "sticky right-0 z-10 w-px px-2.5 py-1.5 align-middle whitespace-nowrap",
                                  !isLast && !rowError && "border-b border-line",
                                  isSelected
                                    ? "bg-surface [background-image:linear-gradient(var(--c-info-soft),var(--c-info-soft))]"
                                    : "bg-surface group-hover:bg-hover",
                                  hasRightOverflow && "shadow-[-8px_0_12px_-8px_rgb(0_0_0/0.35)]",
                                )}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="flex items-center justify-end gap-1.5">
                                  {rowButtons
                                    .filter((btn) => isRowButtonVisible(btn, row))
                                    .map((btn, bIdx) => (
                                      <button
                                        key={btn.id ?? `${btn.label}-${bIdx}`}
                                        type="button"
                                        data-row-button={appActionId({ kind: "rowButton", button: btn }) ?? btn.label}
                                        className={cx(
                                          "btn h-7 px-2.5 text-xs",
                                          btn.tone === "danger"
                                            ? "btn-danger"
                                            : "text-fg-2 hover:text-fg",
                                        )}
                                        onClick={(e: MouseEvent<HTMLButtonElement>) => {
                                          e.stopPropagation();
                                          runRowButton(btn, row, idx, e.currentTarget);
                                        }}
                                      >
                                        {btn.label}
                                      </button>
                                    ))}
                                  {rowLink && (
                                    <button
                                      type="button"
                                      className="icon-btn size-7 text-fg-3 group-hover:text-fg"
                                      aria-label={`Open ${rowLabel}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        openRow(row, idx);
                                      }}
                                    >
                                      {rowTarget?.external ? <ArrowUpRight size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                                    </button>
                                  )}
                                </div>
                              </td>
                            )}
                          </tr>

                          {rowError && (
                            <tr data-row-error={rowKey}>
                              <td colSpan={totalColSpan} className={cx("bg-surface px-3 py-2", !isLast && "border-b border-line")}>
                                <InlineActionErrorBar
                                  ctx={ctx}
                                  error={rowError}
                                  onDismiss={() => ctx.clearAnchorError(rowError.anchor)}
                                />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                    {bottomPad > 0 && (
                      <tr aria-hidden data-virtual-spacer="bottom">
                        <td colSpan={totalColSpan} style={{ height: bottomPad, padding: 0, border: 0 }} />
                      </tr>
                    )}
                  </>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Paging footer */}
      {(pageNo > 1 || source.hasMore) && (
        <div className="flex items-center justify-between gap-2 pt-0.5 text-xs text-fg-2">
          <span className="tnum text-fg-3">{countSummary}</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="btn h-7 px-2.5 text-xs"
              disabled={pageNo <= 1 || source.refreshing}
              onClick={() => {
                setSelectedIds([]);
                ctx.setTablePage(queryId, Math.max(1, pageNo - 1));
              }}
            >
              <ChevronLeft size={13} aria-hidden />
              Previous
            </button>
            <span className="px-2 text-fg-2 tnum">Page {pageNo}</span>
            <button
              type="button"
              className="btn h-7 px-2.5 text-xs"
              disabled={!source.hasMore || source.refreshing}
              onClick={() => {
                setSelectedIds([]);
                ctx.setTablePage(queryId, pageNo + 1);
              }}
            >
              Next
              <ChevronRight size={13} aria-hidden />
            </button>
          </div>
        </div>
      )}

      {/* Selection bar pinned at the window's foot */}
      {selectable && validSelectedIds.length > 0 && (
        <div
          role="region"
          aria-label="Selection actions"
          data-selection-bar={componentId}
          className="sticky bottom-3 z-30 mt-1 flex flex-col gap-2"
        >
          {batchError && (
            <InlineActionErrorBar
              ctx={ctx}
              error={batchError}
              onDismiss={() => ctx.clearAnchorError(batchError.anchor)}
            />
          )}
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line-2 bg-raised/95 px-3.5 py-2 text-xs text-fg shadow-pop backdrop-blur-md animate-rise-in">
            <span className="font-semibold tnum">{validSelectedIds.length} selected</span>
            {eligibleIds.length > validSelectedIds.length && (
              <button
                type="button"
                className="btn btn-ghost h-6 px-2 text-xs"
                onClick={toggleSelectAll}
              >
                Select all {eligibleIds.length}
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost h-6 px-2 text-xs text-fg-3"
              onClick={() => setSelectedIds([])}
            >
              <X size={12} aria-hidden />
              Clear
            </button>
            <div className="ml-auto flex items-center gap-2">
              {batchAction && (
                <button
                  type="button"
                  data-batch-action-btn
                  className={cx(
                    "btn h-7 px-3 text-xs",
                    batchAction.tone === "danger"
                      ? "border-[color-mix(in_srgb,var(--c-bad)_40%,transparent)] bg-bad-soft text-bad hover:bg-bad hover:text-white"
                      : "btn-primary",
                  )}
                  onClick={(e) => runBatchAction(e.currentTarget)}
                >
                  {batchAction.label}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Sortable Header
// ---------------------------------------------------------------------------

function SortableHeader({
  column,
  numeric,
  widths,
  sort,
  onSort,
}: {
  column: StudioColumn;
  numeric: boolean;
  widths: { min: number; max: number; preferred: number };
  sort?: StudioSort;
  onSort: () => void;
}) {
  const canSort = Boolean(column.sortable && !column.from);
  const active = canSort && sort?.field === column.field ? sort.dir : undefined;

  return (
    <th
      scope="col"
      aria-sort={canSort ? (active === "asc" ? "ascending" : active === "desc" ? "descending" : "none") : undefined}
      className={cx(
        "h-9 border-b border-line bg-surface px-3 text-[11.5px] font-medium whitespace-nowrap text-fg-2 [background-image:linear-gradient(var(--c-field),var(--c-field))]",
        numeric ? "text-right" : "text-left",
      )}
      style={{ minWidth: widths.min, maxWidth: widths.max, width: widths.preferred }}
    >
      {canSort ? (
        <button
          type="button"
          className={cx(
            "inline-flex max-w-full items-center gap-1 rounded px-0.5 py-0.5 font-medium transition-colors hover:text-fg",
            active ? "text-fg" : "text-fg-2",
            numeric && "ml-auto flex-row-reverse",
          )}
          onClick={onSort}
        >
          <span className="truncate">{column.label}</span>
          {active === "asc" ? (
            <ArrowUp size={12} className="shrink-0 text-fg" aria-hidden />
          ) : active === "desc" ? (
            <ArrowDown size={12} className="shrink-0 text-fg" aria-hidden />
          ) : (
            <ArrowUpDown size={11} className="shrink-0 text-fg-3 opacity-70" aria-hidden />
          )}
        </button>
      ) : (
        <span className="block truncate">{column.label}</span>
      )}
    </th>
  );
}

// ---------------------------------------------------------------------------
// Cell Renderer
// ---------------------------------------------------------------------------

export function CellValueDisplay({
  value,
  format,
  now,
  compact,
  numeric,
  numberStyle,
  isPrimary,
  multiline,
}: {
  value: unknown;
  format?: StudioFormat;
  now: number;
  compact?: boolean;
  numeric?: boolean;
  numberStyle?: ColumnNumberStyle;
  isPrimary?: boolean;
  multiline?: boolean;
}) {
  if (value === undefined || value === null || value === "") {
    return <span className="text-fg-3">{EMPTY_MARK}</span>;
  }
  if (format === "badge") {
    const tone = stateBadgeTone(value);
    const label = formatCellText(value, "badge", now);
    return (
      <span
        className={cx(
          "inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full px-2 text-[11px] font-medium whitespace-nowrap",
          BADGE_CLASSES[tone],
        )}
        title={label}
      >
        <span className={cx("size-1.5 shrink-0 rounded-full", BADGE_DOT_CLASSES[tone])} aria-hidden />
        <span className="truncate">{label}</span>
      </span>
    );
  }
  if (format === "mono") {
    const text = formatCellText(value, "mono", now);
    return (
      <span
        className={cx(
          "block truncate font-mono text-[12px] tracking-[-0.01em]",
          isPrimary ? "font-medium text-fg" : "text-fg-2",
        )}
        title={text}
      >
        {text}
      </span>
    );
  }
  if (format === "datetime") {
    const parts = formatDateTimeHuman(value, now);
    if (parts) {
      if (compact) {
        return (
          <span className="block truncate text-fg-2 tnum" title={parts.full}>
            {parts.inline}
          </span>
        );
      }
      return (
        <span className="flex flex-col leading-[16px] tnum" title={parts.full}>
          <span className="truncate font-medium text-fg">{parts.primary}</span>
          <span className="truncate text-[11px] leading-[14px] text-fg-3">{parts.secondary}</span>
        </span>
      );
    }
  }
  if (format === "date") {
    const text = formatCellText(value, "date", now);
    return (
      <span className="block truncate text-fg-2 tnum" title={String(value)}>
        {text}
      </span>
    );
  }
  const text = formatCellText(value, numeric ? "number" : format, now, numberStyle);
  return (
    <span
      className={cx(
        multiline ? "block whitespace-pre-wrap break-words leading-relaxed" : "block truncate",
        numeric && "tnum font-medium text-fg",
        !numeric && (isPrimary ? "font-medium text-fg" : "text-fg-2"),
      )}
      title={!multiline && text.length > 24 ? text : undefined}
    >
      {text}
    </span>
  );
}

function CellContent({
  ctx,
  value,
  column,
  row,
  rowKey,
  isPrimary,
  numeric,
  numberStyle,
  clickableRow,
}: {
  ctx: AppPageContext;
  value: unknown;
  column: StudioColumn;
  row: StudioRow;
  rowKey: string;
  isPrimary: boolean;
  numeric: boolean;
  numberStyle?: ColumnNumberStyle;
  clickableRow: boolean;
}) {
  if (column.link && value !== undefined && value !== null && value !== "") {
    return (
      <CellLink
        ctx={ctx}
        link={column.link}
        value={value}
        format={column.format}
        row={row}
        rowKey={rowKey}
      />
    );
  }
  return (
    <div className={cx("min-w-0", isPrimary && clickableRow && "group-hover:text-fg")}>
      <CellValueDisplay
        value={value}
        {...(column.format ? { format: column.format } : {})}
        now={ctx.now}
        numeric={numeric}
        {...(numberStyle ? { numberStyle } : {})}
        isPrimary={isPrimary}
      />
    </div>
  );
}

export function CellLink({
  ctx,
  link,
  value,
  format,
  row,
  rowKey,
}: {
  ctx: AppPageContext;
  link: StudioLink;
  value: unknown;
  format?: StudioFormat;
  row: StudioRow;
  rowKey?: string;
}) {
  const text = formatCellText(value, format, ctx.now);
  const studioParams: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(ctx.params)) {
    if (typeof v === "string" || typeof v === "number") studioParams[k] = v;
  }
  const resolved = resolveLink(ctx.doc, link, { params: studioParams, row, value });

  if (link.kind === "mailto" || link.kind === "tel") {
    const Icon = link.kind === "mailto" ? Mail : Phone;
    if (resolved.kind !== "url") return <span className="truncate text-fg-2">{text}</span>;
    return (
      <a
        href={resolved.url}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        className="inline-flex max-w-full items-center gap-1 text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg"
      >
        <Icon size={12} className="shrink-0 text-fg-3" aria-hidden />
        <span className="truncate">{text}</span>
      </a>
    );
  }
  if (resolved.kind === "disabled") {
    return (
      <span className="block truncate text-fg-2" title={resolved.reason}>
        {text}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="inline-flex min-h-7 min-w-7 max-w-full items-center truncate text-left font-medium text-fg underline decoration-line-2 underline-offset-[3px] hover:decoration-fg"
      onClick={(e) => {
        e.stopPropagation();
        ctx.followLink(link, { row, value, ...(rowKey ? { fromRow: rowKey } : {}) });
      }}
    >
      {text}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Narrow (420px) Card View — fixes UX fault #12
// ---------------------------------------------------------------------------

function NarrowCardsList({
  ctx,
  componentId,
  table,
  queryId,
  rows,
  columns,
  rowButtons,
  rowLink,
  rowTarget,
  selectable,
  selectedSet,
  sort,
  refreshing,
  activeIndex,
  onToggleSelect,
  onOpenRow,
  onRowButton,
  onRowKeyDown,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  table: StudioTableComponent;
  queryId: QueryId;
  rows: readonly StudioRow[];
  columns: readonly StudioColumn[];
  rowButtons: readonly StudioRowButton[];
  rowLink?: StudioLink;
  rowTarget?: { name: string; external: boolean };
  selectable: boolean;
  selectedSet: ReadonlySet<string>;
  sort?: StudioSort;
  refreshing: boolean;
  activeIndex: number;
  onToggleSelect: (id: string) => void;
  onOpenRow: (row: StudioRow, index: number) => void;
  onRowButton: (btn: StudioRowButton, row: StudioRow, index: number, el: HTMLElement | null) => void;
  onRowKeyDown: (e: KeyboardEvent<HTMLElement>, index: number, row: StudioRow) => void;
}) {
  const sortableCols = columns.filter((c) => c.sortable && !c.from);
  const badgeCol = columns.find((c) => c.format === "badge");
  const primaryCol = columns[0];
  const secondaryCol = columns.find((c) => c !== primaryCol && c !== badgeCol && (!c.format || c.format === "text"));
  const metaCols = columns.filter((c) => c !== primaryCol && c !== badgeCol && c !== secondaryCol).slice(0, 4);

  return (
    <div
      data-table-cards={componentId}
      className={cx("relative flex flex-col gap-2 transition-opacity duration-150", refreshing && "opacity-60")}
    >
      <RefreshHairline active={refreshing} />

      {sortableCols.length > 0 && (
        <div className="flex items-center gap-1.5 text-xs" data-narrow-sort>
          <label className="relative inline-flex items-center">
            <span className="sr-only">Sort by</span>
            <select
              aria-label="Sort by"
              className="field h-7 w-auto max-w-[200px] pr-7 pl-2.5 text-xs font-medium text-fg-2"
              value={sort?.field ?? ""}
              onChange={(e) => {
                const field = e.target.value;
                if (field) ctx.toggleTableSort(queryId, field);
              }}
            >
              {!sort && <option value="">Sort…</option>}
              {sortableCols.map((col) => (
                <option key={col.id ?? col.field} value={col.field}>
                  Sort: {col.label}
                </option>
              ))}
            </select>
          </label>
          {sort && (
            <button
              type="button"
              className="btn h-7 px-2 text-xs text-fg-2 hover:text-fg"
              aria-label={`Sort direction: ${sort.dir === "asc" ? "ascending" : "descending"}`}
              onClick={() => ctx.toggleTableSort(queryId, sort.field)}
            >
              {sort.dir === "asc" ? <ArrowUp size={12} aria-hidden /> : <ArrowDown size={12} aria-hidden />}
            </button>
          )}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface px-4 py-8 text-center text-sm text-fg-2">
          {ctx.offline && !ctx.getSource(queryId).cached
            ? "You’re offline — reconnect to load this list."
            : ctx.hasActiveFilters()
              ? (table.emptyText ?? "Nothing matches right now.")
              : (table.emptyText ?? "Nothing here yet.")}
          {ctx.hasActiveFilters() && (
            <>
              {" "}
              <button
                type="button"
                className="font-medium text-fg underline decoration-line-2 underline-offset-[3px]"
                onClick={() => ctx.clearFilters()}
              >
                Clear filters
              </button>
            </>
          )}
        </div>
      ) : (
        <ul className="flex flex-col gap-2" role="list">
          {rows.map((row, idx) => {
            const id = rowIdOf(table, row);
            const idStr = id !== undefined ? String(id) : undefined;
            const rowKey = id === undefined ? `idx:${idx}` : stableRowKey(id);
            const isSelected = idStr !== undefined && selectedSet.has(idStr);
            const eligible = selectable && idStr !== undefined && isRowSelectable(table, row);
            const rowLabel = rowDisplayLabel(ctx.doc, table, row, ctx.studioResults, ctx.now);
            const rowError = ctx.getAnchorError(`row:${componentId}:${rowKey}`);
            const primaryVal = primaryCol ? cellValue(ctx.doc, primaryCol, row, ctx.studioResults) : undefined;
            const secondaryVal = secondaryCol ? cellValue(ctx.doc, secondaryCol, row, ctx.studioResults) : undefined;
            const badgeVal = badgeCol ? cellValue(ctx.doc, badgeCol, row, ctx.studioResults) : undefined;

            return (
              <li
                key={rowKey}
                data-row-key={rowKey}
                data-row-index={idx}
                tabIndex={rowLink || selectable ? (activeIndex === idx || (activeIndex < 0 && idx === 0) ? 0 : -1) : undefined}
                onKeyDown={(e) => onRowKeyDown(e, idx, row)}
                onClick={rowLink ? () => onOpenRow(row, idx) : undefined}
                className={cx(
                  "flex flex-col gap-2 rounded-xl border p-3 transition-colors outline-none",
                  isSelected ? "border-info/40 bg-info-soft/40" : "border-line bg-surface",
                  rowLink && "cursor-pointer hover:border-line-2 hover:bg-hover/40 focus-visible:border-line-2",
                )}
              >
                {/* Top row: checkbox + name + state badge + right-aligned chevron */}
                <div className="flex items-start gap-2">
                  {selectable && (
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 rounded accent-[var(--c-primary)] disabled:opacity-35"
                      checked={isSelected}
                      disabled={!eligible}
                      aria-label={`Select ${rowLabel}`}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => idStr !== undefined && onToggleSelect(idStr)}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 truncate text-[13.5px] font-semibold text-fg">
                        {primaryCol ? formatCellText(primaryVal, primaryCol.format, ctx.now) : rowLabel}
                      </span>
                      {badgeCol && badgeVal !== undefined && badgeVal !== null && badgeVal !== "" && (
                        <CellValueDisplay value={badgeVal} format="badge" now={ctx.now} />
                      )}
                    </div>
                    {secondaryCol && secondaryVal !== undefined && secondaryVal !== null && secondaryVal !== "" && (
                      <p className="mt-0.5 truncate text-xs text-fg-2">
                        {formatCellText(secondaryVal, secondaryCol.format, ctx.now)}
                      </p>
                    )}
                  </div>
                  {rowLink && (
                    <span
                      className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-md text-fg-3"
                      aria-hidden
                    >
                      {rowTarget?.external ? <ArrowUpRight size={15} /> : <ChevronRight size={15} />}
                    </span>
                  )}
                </div>

                {/* Compact secondary metadata */}
                {metaCols.length > 0 && (
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-line pt-2 text-xs">
                    {metaCols.map((col, mIdx) => {
                      const raw = cellValue(ctx.doc, col, row, ctx.studioResults);
                      return (
                        <div key={col.id ?? `${col.field}-${mIdx}`} className="min-w-0">
                          <dt className="truncate text-[10.5px] text-fg-3">{col.label}</dt>
                          <dd className="min-w-0 truncate text-fg-2">
                            <CellValueDisplay
                              value={raw}
                              {...(col.format ? { format: col.format } : {})}
                              now={ctx.now}
                              compact
                              numeric={col.format === "number"}
                            />
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                )}

                {/* Row actions */}
                {(() => {
                  const visibleButtons = rowButtons.filter((btn) => isRowButtonVisible(btn, row));
                  if (visibleButtons.length === 0) return null;
                  return (
                    <div
                      className="flex flex-wrap items-center gap-1.5 border-t border-line pt-2"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {visibleButtons.map((btn, bIdx) => (
                        <button
                          key={btn.id ?? `${btn.label}-${bIdx}`}
                          type="button"
                          data-row-button={appActionId({ kind: "rowButton", button: btn }) ?? btn.label}
                          className={cx(
                            "btn h-7 px-2.5 text-xs",
                            btn.tone === "danger"
                              ? "btn-danger"
                              : "text-fg-2 hover:text-fg",
                          )}
                          onClick={(e) => onRowButton(btn, row, idx, e.currentTarget)}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>
                  );
                })()}

                {rowError && (
                  <div onClick={(e) => e.stopPropagation()}>
                    <InlineActionErrorBar
                      ctx={ctx}
                      error={rowError}
                      onDismiss={() => ctx.clearAnchorError(rowError.anchor)}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// First-load Skeleton (never used on refresh)
// ---------------------------------------------------------------------------

function TableFirstSkeleton({ cols = 5, rows = 6 }: { cols?: number; rows?: number }) {
  const widths = [
    [64, 128, 72, 54, 96, 80],
    [58, 146, 80, 48, 84, 72],
    [70, 112, 68, 56, 108, 66],
    [60, 152, 76, 44, 78, 90],
    [66, 104, 72, 52, 92, 74],
    [56, 134, 64, 50, 86, 82],
  ];
  return (
    <div
      className="overflow-hidden rounded-xl border border-line bg-surface"
      aria-busy="true"
      aria-label="Loading table"
      data-table-skeleton
    >
      <div className="flex h-9 items-center gap-6 border-b border-line bg-field px-3">
        {Array.from({ length: cols }, (_, i) => (
          <SkeletonBar key={i} w={[44, 76, 52, 42, 64, 56][i % 6]!} h={7} />
        ))}
      </div>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className={cx("flex h-[42px] items-center gap-6 px-3", r < rows - 1 && "border-b border-line")}>
          {Array.from({ length: cols }, (_, c) => (
            <SkeletonBar key={c} w={widths[r % widths.length]![c % 6]!} h={8} />
          ))}
        </div>
      ))}
    </div>
  );
}
