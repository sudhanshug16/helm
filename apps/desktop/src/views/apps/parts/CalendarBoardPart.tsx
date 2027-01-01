import { useMemo, useState } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
} from "lucide-react";
import {
  readField,
  type ComponentId,
  type QueryId,
  type StudioLink,
  type StudioRecordWidget,
  type StudioRow,
} from "@helm/protocol";
import { cx } from "../../../components/ui";
import { describeLinkTarget } from "../auto-nav";
import {
  BADGE_CLASSES,
  BADGE_DOT_CLASSES,
  formatCellText,
  formatDateTimeHuman,
  humanizeState,
  initialsOf,
  parseTimestamp,
  stateBadgeTone,
} from "./format";
import { PartErrorCard, RefreshHairline, SkeletonBar, StaleDataStrip } from "./PartErrorCard";
import type { AppPageContext } from "./types";

/**
 * Self-contained Calendar, Board (Kanban), Cards, List, and Record views
 * (`calendar`, `timeline`, `recordTabs`, `accordion`, `tagList`, `jsonExplorer`, `codeViewer`).
 * Zero imports from legacy `views/studio/`.
 */

const textOf = (value: unknown, max = 180): string => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : "";
  if (typeof value === "string") return value.trim().slice(0, max);
  return "";
};

const rowKeyOf = (row: StudioRow, idx: number) => {
  const id = readField(row, "id");
  return typeof id === "string" || typeof id === "number" ? `${typeof id}:${id}:${idx}` : `idx:${idx}`;
};

// ---------------------------------------------------------------------------
// Collections: Kanban Board, Cards, List
// ---------------------------------------------------------------------------

export function CollectionPart({
  ctx,
  componentId,
  kind,
  label,
  queryId,
  labelField,
  valueField,
  categoryField,
  link,
  emptyText,
  errorText,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  kind: "list" | "cards" | "kanban";
  label: string;
  queryId?: QueryId;
  labelField?: string;
  valueField?: string;
  categoryField?: string;
  link?: StudioLink;
  emptyText?: string;
  errorText?: string;
}) {
  const source = queryId ? ctx.getSource(queryId) : undefined;
  const query = queryId ? ctx.doc.queries[queryId] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const rows = source?.rows ?? [];
  const target = link ? describeLinkTarget(ctx.doc, link, { apps: ctx.appNames, sites: ctx.siteNames }) : undefined;

  if (!queryId || !source) {
    return (
      <div className="rounded-xl border border-dashed border-line-2 px-4 py-6 text-center text-xs text-fg-3">
        {label}: not connected to data yet.
      </div>
    );
  }

  if (source.firstLoading) {
    return (
      <section aria-label={label} className="flex flex-col gap-2" aria-busy="true">
        <SkeletonBar w={110} h={10} />
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {[1, 2, 3].map((n) => (
            <div key={n} className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-3.5">
              <SkeletonBar w={72} h={8} />
              <SkeletonBar w="90%" h={11} />
              <SkeletonBar w={60} h={9} />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (source.error && rows.length === 0) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={label}
        {...(errorText ? { fallbackMessage: errorText } : {})}
      />
    );
  }

  const readItem = (row: StudioRow, i: number) => {
    const title = (labelField && textOf(readField(row, labelField), 140)) || `Item ${i + 1}`;
    const rawVal = valueField ? readField(row, valueField) : undefined;
    const valueText =
      rawVal !== undefined && rawVal !== null && rawVal !== ""
        ? formatCellText(rawVal, typeof rawVal === "number" ? "number" : undefined, ctx.now)
        : "";
    const category = categoryField ? textOf(readField(row, categoryField), 60) : "";
    return { title, valueText, category };
  };

  const openRow = (row: StudioRow) => {
    if (link) ctx.followLink(link, { row });
  };

  return (
    <section
      aria-label={label}
      data-app-part={kind}
      data-part-id={componentId}
      className="relative flex min-w-0 flex-col gap-2.5"
    >
      <header className="flex items-baseline gap-2">
        <h3 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{label}</h3>
        <span className="text-xs text-fg-3 tnum">
          {source.total !== undefined ? source.total.toLocaleString() : rows.length.toLocaleString()}
        </span>
      </header>

      {source.error && rows.length > 0 && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={label}
        />
      )}

      <div className={cx("relative transition-opacity duration-150", source.refreshing && "opacity-60")}>
        <RefreshHairline active={source.refreshing} />

        {rows.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface px-4 py-8 text-center text-sm text-fg-2">
            {ctx.offline && !source.cached
              ? "You’re offline — reconnect to load this section."
              : (emptyText ?? "Nothing to show right now.")}
          </div>
        ) : kind === "kanban" ? (
          <KanbanBoard
            rows={rows}
            categoryField={categoryField}
            readItem={readItem}
            clickable={Boolean(link)}
            onOpen={openRow}
          />
        ) : kind === "cards" ? (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,210px),1fr))] gap-3">
            {rows.map((row, i) => {
              const it = readItem(row, i);
              const tone = stateBadgeTone(it.category);
              const body = (
                <>
                  <div className="flex w-full items-center gap-2">
                    {it.category && (
                      <span
                        className={cx(
                          "inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-[10.5px] font-medium",
                          BADGE_CLASSES[tone],
                        )}
                      >
                        <span className={cx("size-1.5 rounded-full", BADGE_DOT_CLASSES[tone])} aria-hidden />
                        {humanizeState(it.category)}
                      </span>
                    )}
                    {link && (
                      <span className="ml-auto text-fg-3">
                        {target?.external ? <ArrowUpRight size={13} /> : <ChevronRight size={13} />}
                      </span>
                    )}
                  </div>
                  <span className="line-clamp-2 text-[13.5px] font-semibold text-fg">{it.title}</span>
                  {it.valueText && (
                    <span className="mt-auto text-base font-semibold tracking-[-0.01em] text-fg-2 tnum">
                      {it.valueText}
                    </span>
                  )}
                </>
              );
              return (
                <li key={rowKeyOf(row, i)}>
                  {link ? (
                    <button
                      type="button"
                      onClick={() => openRow(row)}
                      className="flex h-full w-full flex-col items-start gap-2 rounded-xl border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:border-line-2 hover:bg-hover/40"
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="flex h-full w-full flex-col items-start gap-2 rounded-xl border border-line bg-surface p-3.5 shadow-card">
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <ul className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
            {rows.map((row, i) => {
              const it = readItem(row, i);
              const tone = stateBadgeTone(it.category);
              const inner = (
                <>
                  <span
                    aria-hidden
                    className="grid size-7 shrink-0 place-items-center rounded-full bg-field text-[10.5px] font-semibold text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line)]"
                  >
                    {initialsOf(it.title)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-fg">{it.title}</span>
                  </span>
                  {it.category && (
                    <span
                      className={cx(
                        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[10.5px] font-medium",
                        BADGE_CLASSES[tone],
                      )}
                    >
                      <span className={cx("size-1.5 rounded-full", BADGE_DOT_CLASSES[tone])} aria-hidden />
                      {humanizeState(it.category)}
                    </span>
                  )}
                  {it.valueText && (
                    <span className="shrink-0 text-xs font-medium text-fg-2 tnum">{it.valueText}</span>
                  )}
                  {link && (
                    <span className="shrink-0 text-fg-3">
                      {target?.external ? <ArrowUpRight size={14} /> : <ChevronRight size={14} />}
                    </span>
                  )}
                </>
              );
              return (
                <li key={rowKeyOf(row, i)} className={cx(i < rows.length - 1 && "border-b border-line")}>
                  {link ? (
                    <button
                      type="button"
                      onClick={() => openRow(row)}
                      className="flex min-h-11 w-full items-center gap-3 px-3.5 py-2 text-left transition-colors hover:bg-hover/60"
                    >
                      {inner}
                    </button>
                  ) : (
                    <div className="flex min-h-11 w-full items-center gap-3 px-3.5 py-2">{inner}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

function KanbanBoard({
  rows,
  categoryField,
  readItem,
  clickable,
  onOpen,
}: {
  rows: readonly StudioRow[];
  categoryField?: string;
  readItem: (row: StudioRow, i: number) => { title: string; valueText: string; category: string };
  clickable: boolean;
  onOpen: (row: StudioRow) => void;
}) {
  const columns = useMemo(() => {
    const map = new Map<string, { key: string; label: string; rows: { row: StudioRow; origIdx: number }[] }>();
    rows.forEach((row, origIdx) => {
      const cat = categoryField ? textOf(readField(row, categoryField), 60) : "";
      const key = cat || "__none";
      let col = map.get(key);
      if (!col) {
        col = { key, label: cat ? humanizeState(cat) : "Uncategorized", rows: [] };
        map.set(key, col);
      }
      col.rows.push({ row, origIdx });
    });
    return [...map.values()];
  }, [rows, categoryField]);

  return (
    <div
      className="flex snap-x gap-3 overflow-x-auto pb-1.5"
      role="list"
      aria-label="Board columns"
      data-kanban-board
    >
      {columns.map((col) => {
        const tone = stateBadgeTone(col.label);
        return (
          <section
            key={col.key}
            role="listitem"
            aria-label={`${col.label}, ${col.rows.length}`}
            className="flex w-[264px] shrink-0 snap-start flex-col gap-2 rounded-xl border border-line bg-field p-2.5"
          >
            <header className="flex items-center gap-2 px-1 py-0.5">
              <span className={cx("size-2 shrink-0 rounded-full", BADGE_DOT_CLASSES[tone])} aria-hidden />
              <span className="truncate text-xs font-semibold text-fg">{col.label}</span>
              <span className="ml-auto rounded-full bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-fg-3 shadow-[inset_0_0_0_1px_var(--c-line)] tnum">
                {col.rows.length}
              </span>
            </header>
            <ul className="flex flex-col gap-2">
              {col.rows.map(({ row, origIdx }, idx) => {
                const it = readItem(row, origIdx);
                const inner = (
                  <>
                    <span className="line-clamp-2 text-[12.5px] font-medium leading-snug text-fg">{it.title}</span>
                    {it.valueText && (
                      <span className="text-xs text-fg-3 tnum">{it.valueText}</span>
                    )}
                  </>
                );
                return (
                  <li key={rowKeyOf(row, idx)}>
                    {clickable ? (
                      <button
                        type="button"
                        onClick={() => onOpen(row)}
                        className="flex w-full flex-col items-start gap-1 rounded-lg border border-line bg-surface px-3 py-2.5 text-left shadow-card transition-colors hover:border-line-2 hover:bg-hover/40"
                      >
                        {inner}
                      </button>
                    ) : (
                      <div className="flex w-full flex-col items-start gap-1 rounded-lg border border-line bg-surface px-3 py-2.5 shadow-card">
                        {inner}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Record Views: Calendar, Timeline, Record Tabs, Accordion, Tag List, JSON, Code
// ---------------------------------------------------------------------------

export function RecordWidgetPart({
  ctx,
  componentId,
  component,
}: {
  ctx: AppPageContext;
  componentId: ComponentId;
  component: StudioRecordWidget;
}) {
  const source = component.query ? ctx.getSource(component.query) : undefined;
  const query = component.query ? ctx.doc.queries[component.query] : undefined;
  const connSlot = query && query.kind !== "script" ? query.connection : undefined;
  const rows = source?.rows ?? [];

  if (!component.query || !source) {
    return (
      <div className="rounded-xl border border-dashed border-line-2 px-4 py-6 text-center text-xs text-fg-3">
        {component.label}: not connected to data yet.
      </div>
    );
  }

  if (source.firstLoading) {
    return (
      <section aria-label={component.label} className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-4" aria-busy="true">
        <SkeletonBar w={130} h={10} />
        <SkeletonBar w="100%" h={140} />
      </section>
    );
  }

  if (source.error && rows.length === 0) {
    return (
      <PartErrorCard
        ctx={ctx}
        source={source}
        componentId={componentId}
        {...(connSlot ? { connectionSlot: connSlot } : {})}
        title={component.label}
      />
    );
  }

  const onOpen = component.link ? (row: StudioRow) => ctx.followLink(component.link!, { row }) : undefined;

  return (
    <section
      aria-label={component.label}
      data-app-part={component.kind}
      data-part-id={componentId}
      className="relative flex min-w-0 flex-col gap-2.5"
    >
      <header className="flex items-baseline gap-2">
        <h3 className="text-[13.5px] font-semibold tracking-[-0.01em] text-fg">{component.label}</h3>
        {rows.length > 0 && component.kind !== "jsonExplorer" && component.kind !== "codeViewer" && (
          <span className="text-xs text-fg-3 tnum">{rows.length}</span>
        )}
      </header>

      {source.error && rows.length > 0 && (
        <StaleDataStrip
          ctx={ctx}
          source={source}
          componentId={componentId}
          {...(connSlot ? { connectionSlot: connSlot } : {})}
          title={component.label}
        />
      )}

      <div className={cx("relative transition-opacity duration-150", source.refreshing && "opacity-60")}>
        <RefreshHairline active={source.refreshing} />
        {rows.length === 0 ? (
          <div className="rounded-xl border border-line bg-surface px-4 py-8 text-center text-sm text-fg-2">
            {ctx.offline && !source.cached
              ? "You’re offline — reconnect to load this section."
              : "Nothing to show right now."}
          </div>
        ) : component.kind === "calendar" ? (
          <CalendarMonthGrid
            rows={rows}
            labelField={component.labelField}
            dateField={component.valueField}
            categoryField={component.categoryField}
            now={ctx.now}
            {...(onOpen ? { onOpen } : {})}
          />
        ) : component.kind === "timeline" ? (
          <TimelineList
            rows={rows}
            labelField={component.labelField}
            dateField={component.valueField}
            categoryField={component.categoryField}
            now={ctx.now}
            {...(onOpen ? { onOpen } : {})}
          />
        ) : component.kind === "tagList" ? (
          <TagListView
            rows={rows}
            labelField={component.labelField}
            categoryField={component.categoryField}
            {...(onOpen ? { onOpen } : {})}
          />
        ) : component.kind === "accordion" ? (
          <AccordionList
            rows={rows}
            labelField={component.labelField}
            valueField={component.valueField}
            categoryField={component.categoryField}
            {...(onOpen ? { onOpen } : {})}
          />
        ) : component.kind === "recordTabs" ? (
          <RecordTabsList
            rows={rows}
            labelField={component.labelField}
            {...(onOpen ? { onOpen } : {})}
          />
        ) : (
          <CodeOrJsonBlock
            kind={component.kind}
            row={rows[0]!}
            valueField={component.valueField}
          />
        )}
      </div>
    </section>
  );
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function dayIsoKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function CalendarMonthGrid({
  rows,
  labelField,
  dateField,
  categoryField,
  now,
  onOpen,
}: {
  rows: readonly StudioRow[];
  labelField?: string;
  dateField?: string;
  categoryField?: string;
  now: number;
  onOpen?: (row: StudioRow) => void;
}) {
  const events = useMemo(() => {
    const list: { date: Date; key: string; title: string; category: string; row: StudioRow }[] = [];
    rows.forEach((row, i) => {
      const d = dateField ? parseTimestamp(readField(row, dateField)) : undefined;
      if (!d) return;
      const title = (labelField && textOf(readField(row, labelField), 80)) || `Event ${i + 1}`;
      const category = categoryField ? textOf(readField(row, categoryField), 40) : "";
      list.push({ date: d, key: dayIsoKey(d), title, category, row });
    });
    return list;
  }, [rows, labelField, dateField, categoryField]);

  const initialDate = events[0]?.date ?? new Date(now);
  const [monthCursor, setMonthCursor] = useState(() => new Date(initialDate.getFullYear(), initialDate.getMonth(), 1));
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);

  const byDay = useMemo(() => {
    const map = new Map<string, typeof events>();
    for (const ev of events) {
      const arr = map.get(ev.key) ?? [];
      arr.push(ev);
      map.set(ev.key, arr);
    }
    return map;
  }, [events]);

  const year = monthCursor.getFullYear();
  const month = monthCursor.getMonth();
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayKey = dayIsoKey(new Date(now));
  const monthLabel = monthCursor.toLocaleDateString("en-US", { month: "long", year: "numeric" });

  const cells: (Date | null)[] = [];
  for (let i = 0; i < firstDow; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d));
  while (cells.length % 7 !== 0) cells.push(null);

  const selectedEvents = selectedDayKey ? (byDay.get(selectedDayKey) ?? []) : [];

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-3.5 shadow-card" data-calendar-grid>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-fg">{monthLabel}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="btn h-6 px-2 text-2xs"
            onClick={() => setMonthCursor(new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1))}
          >
            Today
          </button>
          <button
            type="button"
            className="icon-btn size-6"
            aria-label="Previous month"
            onClick={() => setMonthCursor(new Date(year, month - 1, 1))}
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="icon-btn size-6"
            aria-label="Next month"
            onClick={() => setMonthCursor(new Date(year, month + 1, 1))}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg border border-line bg-line text-xs">
        {WEEKDAYS.map((w) => (
          <div key={w} className="bg-field py-1.5 text-center text-[10.5px] font-medium text-fg-3">
            {w}
          </div>
        ))}
        {cells.map((date, idx) => {
          if (!date) return <div key={`empty-${idx}`} className="min-h-[72px] bg-surface/50" />;
          const key = dayIsoKey(date);
          const dayEvents = byDay.get(key) ?? [];
          const isToday = key === todayKey;
          const isSelected = key === selectedDayKey;
          return (
            <div
              key={key}
              role="button"
              tabIndex={0}
              onClick={() => setSelectedDayKey(isSelected ? null : key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setSelectedDayKey(isSelected ? null : key);
                }
              }}
              className={cx(
                "flex min-h-[72px] cursor-pointer flex-col gap-1 bg-surface p-1.5 text-left transition-colors hover:bg-hover/50",
                isSelected && "bg-info-soft/45",
              )}
            >
              <span
                className={cx(
                  "inline-flex size-5 items-center justify-center rounded-full text-[11px] font-medium tnum",
                  isToday ? "bg-primary text-primary-ink" : "text-fg-2",
                )}
              >
                {date.getDate()}
              </span>
              <div className="flex flex-col gap-0.5">
                {dayEvents.slice(0, 2).map((ev, eIdx) => {
                  const tone = stateBadgeTone(ev.category);
                  return (
                    <span
                      key={eIdx}
                      title={ev.title}
                      className={cx("truncate rounded px-1 py-0.5 text-[10px] font-medium", BADGE_CLASSES[tone])}
                    >
                      {ev.title}
                    </span>
                  );
                })}
                {dayEvents.length > 2 && (
                  <span className="px-1 text-[10px] text-fg-3 tnum">+{dayEvents.length - 2} more</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {selectedDayKey && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-field p-3 text-xs">
          <div className="font-semibold text-fg">{selectedDayKey}</div>
          {selectedEvents.length === 0 ? (
            <p className="text-fg-3">Nothing scheduled on this day.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {selectedEvents.map((ev, i) => (
                <li key={i} className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-fg">{ev.title}</span>
                  <span className="shrink-0 text-fg-3 tnum">
                    {formatDateTimeHuman(ev.date, now)?.secondary}
                  </span>
                  {onOpen && (
                    <button type="button" className="btn h-6 px-2 text-2xs" onClick={() => onOpen(ev.row)}>
                      Open
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function TimelineList({
  rows,
  labelField,
  dateField,
  categoryField,
  now,
  onOpen,
}: {
  rows: readonly StudioRow[];
  labelField?: string;
  dateField?: string;
  categoryField?: string;
  now: number;
  onOpen?: (row: StudioRow) => void;
}) {
  return (
    <ol className="flex flex-col rounded-xl border border-line bg-surface p-4 shadow-card">
      {rows.slice(0, 30).map((row, i) => {
        const title = (labelField && textOf(readField(row, labelField), 140)) || `Event ${i + 1}`;
        const rawDate = dateField ? readField(row, dateField) : undefined;
        const dt = formatDateTimeHuman(rawDate, now);
        const cat = categoryField ? textOf(readField(row, categoryField), 60) : "";
        const tone = stateBadgeTone(cat);
        return (
          <li key={rowKeyOf(row, i)} className="relative flex gap-3 pb-4 last:pb-0">
            <div className="flex flex-col items-center">
              <span className={cx("mt-1.5 size-2 shrink-0 rounded-full", BADGE_DOT_CLASSES[tone])} />
              {i < rows.length - 1 && <span className="mt-1 w-px flex-1 bg-line" />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                {onOpen ? (
                  <button
                    type="button"
                    className="text-left text-[13px] font-medium text-fg hover:underline"
                    onClick={() => onOpen(row)}
                  >
                    {title}
                  </button>
                ) : (
                  <span className="text-[13px] font-medium text-fg">{title}</span>
                )}
                {cat && (
                  <span className={cx("inline-flex h-5 items-center rounded-full px-2 text-[10.5px] font-medium", BADGE_CLASSES[tone])}>
                    {humanizeState(cat)}
                  </span>
                )}
                {dt && (
                  <time className="ml-auto text-xs text-fg-3 tnum" title={dt.full}>
                    {dt.inline}
                  </time>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function TagListView({
  rows,
  labelField,
  categoryField,
  onOpen,
}: {
  rows: readonly StudioRow[];
  labelField?: string;
  categoryField?: string;
  onOpen?: (row: StudioRow) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {rows.map((row, i) => {
        const title = (labelField && textOf(readField(row, labelField), 80)) || `Tag ${i + 1}`;
        const cat = categoryField ? textOf(readField(row, categoryField), 40) : title;
        const tone = stateBadgeTone(cat);
        return onOpen ? (
          <button
            key={rowKeyOf(row, i)}
            type="button"
            onClick={() => onOpen(row)}
            className={cx("inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium hover:brightness-110", BADGE_CLASSES[tone])}
          >
            <span className={cx("size-1.5 rounded-full", BADGE_DOT_CLASSES[tone])} aria-hidden />
            {title}
          </button>
        ) : (
          <span
            key={rowKeyOf(row, i)}
            className={cx("inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium", BADGE_CLASSES[tone])}
          >
            <span className={cx("size-1.5 rounded-full", BADGE_DOT_CLASSES[tone])} aria-hidden />
            {title}
          </span>
        );
      })}
    </div>
  );
}

function AccordionList({
  rows,
  labelField,
  valueField,
  categoryField,
  onOpen,
}: {
  rows: readonly StudioRow[];
  labelField?: string;
  valueField?: string;
  categoryField?: string;
  onOpen?: (row: StudioRow) => void;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
      {rows.slice(0, 30).map((row, i) => {
        const key = rowKeyOf(row, i);
        const title = (labelField && textOf(readField(row, labelField), 140)) || `Item ${i + 1}`;
        const body = valueField ? textOf(readField(row, valueField), 1200) : "";
        const cat = categoryField ? textOf(readField(row, categoryField), 60) : "";
        const isOpen = openKey === key;
        return (
          <div key={key} className={cx(i < rows.length - 1 && "border-b border-line")}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setOpenKey(isOpen ? null : key)}
              className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-[13px] font-medium text-fg hover:bg-hover/50"
            >
              {isOpen ? <ChevronDown size={14} className="text-fg-3" /> : <ChevronRight size={14} className="text-fg-3" />}
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {cat && <span className="text-xs text-fg-3">{humanizeState(cat)}</span>}
            </button>
            {isOpen && (
              <div className="border-t border-line bg-field px-4 py-3 text-xs leading-relaxed text-fg-2">
                {body || "No additional details."}
                {onOpen && (
                  <div className="mt-2">
                    <button type="button" className="btn h-6 px-2 text-2xs" onClick={() => onOpen(row)}>
                      Open record
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RecordTabsList({
  rows,
  labelField,
  onOpen,
}: {
  rows: readonly StudioRow[];
  labelField?: string;
  onOpen?: (row: StudioRow) => void;
}) {
  const [idx, setIdx] = useState(0);
  const current = rows[idx] ?? rows[0];
  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5 shadow-card">
      <div role="tablist" className="flex items-center gap-1 overflow-x-auto border-b border-line pb-1.5">
        {rows.slice(0, 12).map((row, i) => {
          const title = (labelField && textOf(readField(row, labelField), 40)) || `Record ${i + 1}`;
          return (
            <button
              key={rowKeyOf(row, i)}
              type="button"
              role="tab"
              aria-selected={i === idx}
              onClick={() => setIdx(i)}
              className={cx(
                "h-7 shrink-0 rounded-md px-2.5 text-xs font-medium transition-colors",
                i === idx ? "bg-active text-fg" : "text-fg-3 hover:text-fg-2",
              )}
            >
              {title}
            </button>
          );
        })}
      </div>
      {current && (
        <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
          {Object.entries(current)
            .slice(0, 12)
            .map(([k, v]) => (
              <div key={k} className="min-w-0">
                <dt className="text-[11px] text-fg-3">{humanizeState(k)}</dt>
                <dd className="truncate text-fg-2">{textOf(v, 200) || "—"}</dd>
              </div>
            ))}
        </dl>
      )}
      {current && onOpen && (
        <div>
          <button type="button" className="btn h-6 px-2.5 text-2xs" onClick={() => onOpen(current)}>
            Open record
          </button>
        </div>
      )}
    </div>
  );
}

function CodeOrJsonBlock({
  kind,
  row,
  valueField,
}: {
  kind: "jsonExplorer" | "codeViewer";
  row: StudioRow;
  valueField?: string;
}) {
  const [copied, setCopied] = useState(false);
  const raw = valueField ? readField(row, valueField) : row;
  const text =
    kind === "jsonExplorer"
      ? typeof raw === "string"
        ? (() => {
            try {
              return JSON.stringify(JSON.parse(raw), null, 2);
            } catch {
              return raw;
            }
          })()
        : JSON.stringify(raw ?? null, null, 2)
      : String(raw ?? "");

  return (
    <div className="code-card">
      <div className="code-card-bar">
        <span className="code-card-lang">{kind === "jsonExplorer" ? "json" : "text"}</span>
        <button
          type="button"
          className="code-card-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(text).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="max-h-[360px] overflow-auto px-3.5 py-3 font-mono text-xs leading-relaxed text-fg selectable">
        <code>{text}</code>
      </pre>
    </div>
  );
}
