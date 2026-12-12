import { Fragment, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, Copy, WrapText } from "lucide-react";
import { readField, STUDIO_LIMITS, Timestamp, type StudioRecordWidget, type StudioRow } from "@helm/protocol";
import { cx } from "../../components/ui";
import { formatValue } from "./model";

/**
 * Read-only record views: event calendar, activity timeline, record tabs, accordion, tag list,
 * JSON explorer and code viewer. Each reads the rows of one bound query through labelField,
 * valueField and categoryField; nothing here fetches, evaluates or loads a URL. Values render as
 * React text only. Unbound views show clearly labeled, deterministic sample records in Edit and
 * Preview, and an empty state in Live.
 */

export type StudioRecordViewProps = {
  component: StudioRecordWidget;
  rows: readonly StudioRow[];
  mode: "edit" | "preview" | "live";
  /** Follows the component's row link. Ignored in Edit. */
  onRow?: (row: StudioRow) => void;
};

export const RECORD_VIEW_LIMITS = {
  rows: STUDIO_LIMITS.maxPageSize,
  chipsPerDay: 3,
  timelineInitial: 20,
  recordFields: 30,
  jsonParseChars: 200_000,
  jsonVisibleNodes: 1000,
  jsonChildren: 200,
  jsonDepth: 12,
  stringPreview: 500,
  codeChars: 50_000,
  codeLines: 1000,
} as const;

type Fields = { label?: string | undefined; value?: string | undefined; category?: string | undefined };
type Ctx = { component: StudioRecordWidget; rows: readonly StudioRow[]; fields: Fields; sample: boolean; open?: ((row: StudioRow) => void) | undefined };

export function StudioRecordView({ component, rows, mode, onRow }: StudioRecordViewProps) {
  const sample = !component.query && mode !== "live";
  const data = useMemo(() => sample ? sampleRecordRows(component.kind) : rows.slice(0, RECORD_VIEW_LIMITS.rows), [sample, component.kind, rows]);
  const { labelField, valueField, categoryField } = component;
  const fields = useMemo<Fields>(() => sample
    ? { label: "label", value: "value", category: "category" }
    : { label: labelField, value: valueField, category: categoryField }, [sample, labelField, valueField, categoryField]);
  const open = mode !== "edit" && component.link && onRow ? onRow : undefined;
  const ctx: Ctx = { component, rows: data, fields, sample, open };
  let body: ReactNode;
  if (!sample && !component.query) body = <Note>Bind a list query to show records.</Note>;
  else if (data.length === 0) body = <Note>No records.</Note>;
  else {
    switch (component.kind) {
      case "calendar": body = <CalendarView {...ctx} />; break;
      case "timeline": body = <TimelineView {...ctx} />; break;
      case "recordTabs": body = <TabsView {...ctx} />; break;
      case "accordion": body = <AccordionView {...ctx} />; break;
      case "tagList": body = <TagListView {...ctx} />; break;
      case "jsonExplorer": body = <JsonView {...ctx} />; break;
      case "codeViewer": body = <CodeView {...ctx} />; break;
    }
  }
  return <section className="@container/records flex min-w-0 flex-col gap-2" data-studio-widget={component.kind} data-record-sample={sample || undefined} aria-label={component.label}>
    <header className="flex min-w-0 items-baseline gap-2">
      <h3 className="truncate text-[13px] font-semibold text-fg">{component.label}</h3>
      {data.length > 0 && component.kind !== "jsonExplorer" && component.kind !== "codeViewer" && <span className="text-xs text-fg-3 tnum">{data.length}</span>}
      {sample && <span className="ml-auto shrink-0 rounded-full bg-active px-2 py-0.5 text-[10.5px] font-medium text-fg-2">Sample</span>}
    </header>
    <Fragment key={sample ? "sample" : "bound"}>{body}</Fragment>
    {sample && <p className="text-xs text-fg-3">Sample records for {mode === "edit" ? "editing" : "Preview"}. Bind a list query to show yours.</p>}
  </section>;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const Note = ({ children }: { children: ReactNode }) =>
  <p role="status" className="rounded-[10px] border border-dashed border-line-2 px-3 py-3 text-sm text-fg-3">{children}</p>;

const MISSING_VALUE: Record<StudioRecordWidget["kind"], string> = {
  calendar: "Choose the event date field to place records on the calendar.",
  timeline: "Choose the timestamp field to order the timeline.",
  recordTabs: "", accordion: "", tagList: "",
  jsonExplorer: "Choose the JSON field to explore.",
  codeViewer: "Choose the text field to show.",
};

/** Short display text for a scalar; empty for missing or structured values. */
export function recordText(value: unknown, max = 200): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return Number.isFinite(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "";
  if (typeof value === "string") return value.trim().slice(0, max);
  return "";
}

const read = (row: StudioRow, field: string | undefined) => (field ? readField(row, field) : undefined);
const titleOf = (ctx: Ctx, row: StudioRow, i: number) => recordText(read(row, ctx.fields.label), 120) || `Record ${i + 1}`;
const categoryOf = (ctx: Ctx, row: StudioRow) => recordText(read(row, ctx.fields.category), 60);
const rowKey = (row: StudioRow, i: number) => {
  const id = readField(row, "id");
  return typeof id === "string" || typeof id === "number" ? `${typeof id}:${id}:${i}` : `idx:${i}`;
};

const humanKey = (key: string) => {
  const spaced = key.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : key;
};

const SOFT = ["bg-info-soft text-info", "bg-ok-soft text-ok", "bg-warn-soft text-warn", "bg-bad-soft text-bad", "bg-active text-fg-2"] as const;
const DOT = ["bg-info", "bg-ok", "bg-warn", "bg-bad", "bg-fg-3"] as const;
/** Category → palette slot in first-seen order, so colors are stable for the same data. */
function usePalette(ctx: Ctx) {
  return useMemo(() => {
    const slots = new Map<string, number>();
    for (const row of ctx.rows) {
      const c = categoryOf(ctx, row);
      if (c && !slots.has(c)) slots.set(c, slots.size % SOFT.length);
    }
    return (category: string) => slots.get(category) ?? SOFT.length - 1;
  }, [ctx.rows, ctx.fields.category]); // eslint-disable-line react-hooks/exhaustive-deps
}

const Chip = ({ text, slot }: { text: string; slot: number }) =>
  <span className={cx("inline-flex h-5 max-w-full shrink-0 items-center truncate rounded-[5px] px-1.5 text-[11px] font-medium", SOFT[slot])}>{text}</span>;

const OpenButton = ({ label, onOpen }: { label: string; onOpen(): void }) =>
  <button type="button" className="btn h-7 w-fit gap-1 px-2.5 text-xs" aria-label={`Open ${label}`}
    onClick={(e) => { e.stopPropagation(); onOpen(); }}>Open<ArrowUpRight size={12} aria-hidden /></button>;

/** Next index for a roving-focus key, or undefined when the key is not navigation. */
export function rovingIndex(key: string, index: number, count: number, axis: "x" | "y" | "both" = "both"): number | undefined {
  if (count <= 0) return undefined;
  const prev = (axis !== "y" && key === "ArrowLeft") || (axis !== "x" && key === "ArrowUp");
  const next = (axis !== "y" && key === "ArrowRight") || (axis !== "x" && key === "ArrowDown");
  if (prev) return (index - 1 + count) % count;
  if (next) return (index + 1) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}

/** Focus the element of `refs` at `index` after a keyboard move. */
function useFocusAfterMove<T extends HTMLElement>(index: number) {
  const refs = useRef<(T | null)[]>([]);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    refs.current[index]?.focus();
  }, [index]);
  return { refs, markMoved: () => { moved.current = true; } };
}

function detailText(key: string, value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value) && (/(?:^|[_.-])id$/i.test(key) || /[a-z0-9]I[dD]$/.test(key))) return String(value);
  if (typeof value === "string" && value[10] === "T" && Timestamp.safeParse(value).success) {
    return formatValue(value, "datetime");
  }
  return recordText(value, 300);
}

/** Top-level fields of a record as label/text pairs (structured values summarized as compact JSON). */
export function recordFields(row: StudioRow, skip: readonly (string | undefined)[]): { key: string; label: string; text: string }[] {
  const out: { key: string; label: string; text: string }[] = [];
  for (const [key, value] of Object.entries(row)) {
    if (out.length >= RECORD_VIEW_LIMITS.recordFields) break;
    if (skip.includes(key)) continue;
    let text = detailText(key, value);
    if (!text && value !== null && typeof value === "object") {
      try { text = JSON.stringify(value).slice(0, 160); } catch { text = ""; }
    }
    out.push({ key, label: humanKey(key), text: text || "—" });
  }
  return out;
}

function RecordFields({ ctx, row, i }: { ctx: Ctx; row: StudioRow; i: number }) {
  const headline = recordText(read(row, ctx.fields.value), 300);
  const category = categoryOf(ctx, row);
  const palette = usePalette(ctx);
  const list = recordFields(row, [ctx.fields.label, ctx.fields.value, ctx.fields.category]);
  const title = titleOf(ctx, row, i);
  return <div className="flex flex-col gap-3">
    {(headline || category || ctx.open) && <div className="flex flex-wrap items-center gap-2">
      {headline && <span className="text-[15px] font-semibold tracking-[-0.01em] text-fg selectable">{headline}</span>}
      {category && <Chip text={category} slot={palette(category)} />}
      {ctx.open && <span className="ml-auto"><OpenButton label={title} onOpen={() => ctx.open?.(row)} /></span>}
    </div>}
    {list.length > 0 && <dl className="grid grid-cols-[minmax(90px,max-content)_1fr] gap-x-4 gap-y-1.5 text-[12.5px] @max-[360px]/records:grid-cols-1">
      {list.map((f) => <div key={f.key} className="contents">
        <dt className="truncate text-fg-3">{f.label}</dt>
        <dd className="min-w-0 break-words text-fg selectable">{f.text}</dd>
      </div>)}
    </dl>}
  </div>;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** A date from an ISO date (local midnight), ISO datetime, or epoch seconds/milliseconds. */
export function parseRecordDate(value: unknown): Date | undefined {
  let d: Date | undefined;
  if (typeof value === "number" && Number.isFinite(value)) d = new Date(Math.abs(value) < 1e11 ? value * 1000 : value);
  else if (typeof value === "string") {
    const s = value.trim();
    if (!s || s.length > 64) return undefined;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : /^\d{4}-\d{2}-\d{2}T/.test(s) || /[a-z]/i.test(s) ? new Date(s) : undefined;
  }
  if (!d || Number.isNaN(d.getTime())) return undefined;
  const y = d.getFullYear();
  return y >= 1 && y <= 9999 ? d : undefined;
}

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const monthStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);
const fmt = (d: Date, opts: Intl.DateTimeFormatOptions) => d.toLocaleString("en-US", opts);
const hasTime = (value: unknown) => typeof value === "number" || (typeof value === "string" && value.includes("T"));

type Dated = { row: StudioRow; i: number; date: Date; timed: boolean };
function datedRows(ctx: Ctx): { dated: Dated[]; undated: { row: StudioRow; i: number }[] } {
  const dated: Dated[] = [];
  const undated: { row: StudioRow; i: number }[] = [];
  ctx.rows.forEach((row, i) => {
    const raw = read(row, ctx.fields.value);
    const date = parseRecordDate(raw);
    if (date) dated.push({ row, i, date, timed: hasTime(raw) });
    else undated.push({ row, i });
  });
  return { dated, undated };
}

/** The month to open on: the one holding the dated row nearest to `now`. */
export function initialCalendarMonth(dates: readonly Date[], now: number): Date {
  let best: Date | undefined;
  for (const d of dates) if (!best || Math.abs(d.getTime() - now) < Math.abs(best.getTime() - now)) best = d;
  return monthStart(best ?? new Date(now));
}

/** Month navigation opens the earliest event or day one. Today selects the current day even when empty. */
export function calendarTargetDay(target: Date | "today", dates: readonly Date[], now: number): Date {
  if (target === "today") return new Date(now);
  let first: Date | undefined;
  for (const d of dates) {
    if (d.getFullYear() === target.getFullYear() && d.getMonth() === target.getMonth() && (!first || d < first)) first = d;
  }
  return first ?? monthStart(target);
}

// ---------------------------------------------------------------------------
// Event calendar
// ---------------------------------------------------------------------------

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function CalendarView(ctx: Ctx) {
  const { dated, undated } = useMemo(() => datedRows(ctx), [ctx.rows, ctx.fields.value]); // eslint-disable-line react-hooks/exhaustive-deps
  const byDay = useMemo(() => {
    const map = new Map<string, Dated[]>();
    for (const e of [...dated].sort((a, b) => a.date.getTime() - b.date.getTime())) {
      const k = dayKey(e.date);
      map.set(k, [...(map.get(k) ?? []), e]);
    }
    return map;
  }, [dated]);
  const dates = useMemo(() => dated.map((e) => e.date), [dated]);
  const now = () => ctx.sample ? SAMPLE_NOW : Date.now();
  const [month, setMonth] = useState(() => initialCalendarMonth(dates, now()));
  const [focused, setFocused] = useState(() => calendarTargetDay(month, dates, now()));
  const [selected, setSelected] = useState(() => dayKey(focused));
  const palette = usePalette(ctx);
  const gridStart = addDays(month, -month.getDay());
  const days = Array.from({ length: 42 }, (_, n) => addDays(gridStart, n));
  const weeks = Array.from({ length: 6 }, (_, w) => days.slice(w * 7, w * 7 + 7)).filter((week, w) => w < 5 || week.some((d) => d.getMonth() === month.getMonth()));
  const focusIndex = days.findIndex((d) => dayKey(d) === dayKey(focused));
  const { refs, markMoved } = useFocusAfterMove<HTMLButtonElement>(focusIndex);
  const today = dayKey(new Date(now()));
  const monthCount = dated.filter((e) => e.date.getFullYear() === month.getFullYear() && e.date.getMonth() === month.getMonth()).length;
  const titleId = useId();

  const go = (target: Date | "today") => {
    const day = calendarTargetDay(target, dates, now());
    setMonth(monthStart(day));
    setFocused(day);
    setSelected(dayKey(day));
  };
  const moveTo = (d: Date) => {
    if (d.getFullYear() !== month.getFullYear() || d.getMonth() !== month.getMonth()) setMonth(monthStart(d));
    setFocused(d);
    markMoved();
  };
  const onKey = (e: KeyboardEvent, d: Date) => {
    const delta: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    let next: Date | undefined;
    if (e.key in delta) next = addDays(d, delta[e.key]!);
    else if (e.key === "Home") next = addDays(d, -d.getDay());
    else if (e.key === "End") next = addDays(d, 6 - d.getDay());
    else if (e.key === "PageUp" || e.key === "PageDown") {
      const target = new Date(d.getFullYear(), d.getMonth() + (e.key === "PageUp" ? -1 : 1), 1);
      next = new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()));
    }
    if (!next) return;
    e.preventDefault();
    e.stopPropagation();
    moveTo(next);
  };
  const selectedEvents = byDay.get(selected) ?? [];
  const selectedDate = parseRecordDate(selected);

  return <div className="flex flex-col gap-2">
    <div className="flex items-center gap-1">
      <h4 id={titleId} className="mr-auto text-[13px] font-medium text-fg" aria-live="polite">
        {fmt(month, { month: "long", year: "numeric" })} <span className="text-xs font-normal text-fg-3">· {monthCount} {monthCount === 1 ? "event" : "events"}</span>
      </h4>
      <button type="button" className="icon-btn" aria-label="Previous month" onClick={() => go(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft size={14} /></button>
      <button type="button" className="btn h-7 px-2 text-xs" onClick={() => go("today")}>Today</button>
      <button type="button" className="icon-btn" aria-label="Next month" onClick={() => go(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight size={14} /></button>
    </div>
    {!ctx.fields.value && <Note>{MISSING_VALUE.calendar}</Note>}
    <div role="grid" aria-labelledby={titleId} className="overflow-hidden rounded-[10px] border border-line">
      <div role="row" className="grid grid-cols-7 border-b border-line bg-field">
        {WEEKDAYS.map((w) => <div role="columnheader" key={w} aria-label={w} className="px-1.5 py-1 text-center text-[11px] font-medium text-fg-3">{w.slice(0, 1)}<span className="@max-[420px]/records:hidden">{w.slice(1)}</span></div>)}
      </div>
      {weeks.map((week, w) => <div role="row" key={w} className={cx("grid grid-cols-7", w < weeks.length - 1 && "border-b border-line")}>
        {week.map((d) => {
          const k = dayKey(d);
          const index = days.indexOf(d);
          const events = byDay.get(k) ?? [];
          const inMonth = d.getMonth() === month.getMonth();
          const isSelected = k === selected;
          return <div role="gridcell" key={k} aria-selected={isSelected} className="min-w-0 border-r border-line last:border-r-0">
            <button type="button" ref={(el) => { refs.current[index] = el; }} tabIndex={index === focusIndex ? 0 : -1}
              aria-label={`${fmt(d, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}, ${events.length ? `${events.length} ${events.length === 1 ? "event" : "events"}` : "no events"}`}
              aria-current={k === today ? "date" : undefined}
              onClick={() => { setSelected(k); setFocused(d); }} onFocus={() => { if (index !== focusIndex) setFocused(d); }} onKeyDown={(e) => onKey(e, d)}
              className={cx("flex h-full min-h-[76px] w-full flex-col items-stretch gap-0.5 p-1 text-left outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--c-info)] @max-[520px]/records:min-h-[48px]",
                isSelected ? "bg-info-soft" : "hover:bg-hover", !inMonth && "opacity-45")}>
              <span className={cx("grid size-5 place-items-center rounded-full text-[11px] tnum", k === today ? "bg-primary font-semibold text-primary-ink" : "text-fg-2")}>{d.getDate()}</span>
              <span className="flex flex-col gap-0.5 @max-[520px]/records:hidden">
                {events.slice(0, RECORD_VIEW_LIMITS.chipsPerDay).map((e) => {
                  const c = categoryOf(ctx, e.row);
                  return <span key={rowKey(e.row, e.i)} className={cx("truncate rounded-[4px] px-1 text-[10.5px] leading-4", SOFT[c ? palette(c) : SOFT.length - 1])}>{titleOf(ctx, e.row, e.i)}</span>;
                })}
                {events.length > RECORD_VIEW_LIMITS.chipsPerDay && <span className="px-1 text-[10.5px] text-fg-3">+{events.length - RECORD_VIEW_LIMITS.chipsPerDay} more</span>}
              </span>
              {events.length > 0 && <span aria-hidden className="hidden flex-wrap gap-0.5 px-0.5 @max-[520px]/records:flex">
                {events.slice(0, 4).map((e) => { const c = categoryOf(ctx, e.row); return <span key={rowKey(e.row, e.i)} className={cx("size-1.5 rounded-full", DOT[c ? palette(c) : DOT.length - 1])} />; })}
              </span>}
            </button>
          </div>;
        })}
      </div>)}
    </div>
    <div className="flex flex-col gap-1" aria-live="polite">
      <h4 className="text-xs font-medium text-fg-2">{selectedDate ? fmt(selectedDate, { weekday: "long", month: "long", day: "numeric" }) : ""}</h4>
      {selectedEvents.length === 0 ? <p className="text-xs text-fg-3">No events on this day.</p>
        : <ul className="flex flex-col gap-1">{selectedEvents.map((e) => <EventItem key={rowKey(e.row, e.i)} ctx={ctx} event={e} slot={palette(categoryOf(ctx, e.row))} />)}</ul>}
    </div>
    {undated.length > 0 && ctx.fields.value && <p className="text-xs text-fg-3">{undated.length} {undated.length === 1 ? "record has" : "records have"} no valid date.</p>}
  </div>;
}

function EventItem({ ctx, event, slot }: { ctx: Ctx; event: Dated; slot: number }) {
  const title = titleOf(ctx, event.row, event.i);
  const category = categoryOf(ctx, event.row);
  const inner = <>
    <span aria-hidden className={cx("size-2 shrink-0 rounded-full", DOT[slot])} />
    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">{title}</span>
    {category && <Chip text={category} slot={slot} />}
    {event.timed && <span className="shrink-0 text-xs text-fg-3 tnum">{fmt(event.date, { hour: "numeric", minute: "2-digit" })}</span>}
  </>;
  const cls = "flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left";
  return <li>{ctx.open
    ? <button type="button" className={cx(cls, "hover:bg-hover")} aria-label={`Open ${title}`} onClick={(e) => { e.stopPropagation(); ctx.open?.(event.row); }}>{inner}<ArrowUpRight size={12} className="shrink-0 text-fg-3" aria-hidden /></button>
    : <div className={cls}>{inner}</div>}</li>;
}

// ---------------------------------------------------------------------------
// Activity timeline
// ---------------------------------------------------------------------------

function TimelineView(ctx: Ctx) {
  const [all, setAll] = useState(false);
  const palette = usePalette(ctx);
  const { dated, undated } = useMemo(() => datedRows(ctx), [ctx.rows, ctx.fields.value]); // eslint-disable-line react-hooks/exhaustive-deps
  const ordered = [...dated].sort((a, b) => b.date.getTime() - a.date.getTime() || a.i - b.i);
  const entries: { row: StudioRow; i: number; date?: Date; timed?: boolean }[] = [...ordered, ...undated];
  const shown = all ? entries : entries.slice(0, RECORD_VIEW_LIMITS.timelineInitial);
  const groups: { key: string; label: string; items: typeof shown }[] = [];
  for (const e of shown) {
    const key = e.date ? dayKey(e.date) : "none";
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) groups.push((g = { key, label: e.date ? fmt(e.date, { weekday: "short", month: "short", day: "numeric", year: "numeric" }) : "No date", items: [] }));
    g.items.push(e);
  }
  return <div className="flex flex-col gap-3">
    {!ctx.fields.value && <Note>{MISSING_VALUE.timeline}</Note>}
    {groups.map((g) => <section key={g.key} aria-label={g.label} className="flex flex-col gap-1">
      <h4 className="text-[11px] font-semibold uppercase tracking-[0.04em] text-fg-3">{g.label}</h4>
      <ol className="relative flex flex-col border-l border-line pl-4">
        {g.items.map((e) => {
          const title = titleOf(ctx, e.row, e.i);
          const category = categoryOf(ctx, e.row);
          const slot = palette(category);
          const inner = <>
            <span aria-hidden className={cx("absolute -left-[21px] top-3 size-2.5 rounded-full ring-2 ring-[var(--c-surface)]", DOT[slot])} />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-fg">{title}</span>
              {category && <span className="mt-0.5 block"><Chip text={category} slot={slot} /></span>}
            </span>
            {e.date && e.timed && <time dateTime={e.date.toISOString()} className="shrink-0 text-xs text-fg-3 tnum">{fmt(e.date, { hour: "numeric", minute: "2-digit" })}</time>}
          </>;
          const cls = "relative flex w-full items-start gap-3 rounded-md px-2 py-1.5 text-left";
          return <li key={rowKey(e.row, e.i)} className="relative">
            {ctx.open
              ? <button type="button" className={cx(cls, "hover:bg-hover")} aria-label={`Open ${title}`} onClick={(ev) => { ev.stopPropagation(); ctx.open?.(e.row); }}>{inner}</button>
              : <div className={cls}>{inner}</div>}
          </li>;
        })}
      </ol>
    </section>)}
    {entries.length > shown.length && <button type="button" className="btn h-7 w-fit px-2.5 text-xs" onClick={() => setAll(true)}>Show {entries.length - shown.length} more</button>}
  </div>;
}

// ---------------------------------------------------------------------------
// Record tabs and accordion
// ---------------------------------------------------------------------------

function TabsView(ctx: Ctx) {
  const [active, setActive] = useState(0);
  const index = Math.min(active, ctx.rows.length - 1);
  const { refs, markMoved } = useFocusAfterMove<HTMLButtonElement>(index);
  const base = useId();
  const row = ctx.rows[index]!;
  return <div className="flex min-w-0 flex-col overflow-hidden rounded-[10px] border border-line">
    <div role="tablist" aria-label={ctx.component.label} className="flex min-w-0 gap-0.5 overflow-x-auto border-b border-line bg-field px-1 pt-1">
      {ctx.rows.map((r, i) => <button key={rowKey(r, i)} type="button" role="tab" id={`${base}-t${i}`} aria-controls={`${base}-p`} aria-selected={i === index}
        tabIndex={i === index ? 0 : -1} ref={(el) => { refs.current[i] = el; }}
        onClick={() => setActive(i)}
        onKeyDown={(e) => { const n = rovingIndex(e.key, i, ctx.rows.length, "x"); if (n === undefined) return; e.preventDefault(); e.stopPropagation(); setActive(n); markMoved(); }}
        className={cx("h-8 max-w-[180px] shrink-0 truncate rounded-t-md px-3 text-[12.5px] outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--c-info)]",
          i === index ? "bg-surface font-medium text-fg shadow-[inset_0_-2px_0_var(--c-info)]" : "text-fg-2 hover:bg-hover")}>
        {titleOf(ctx, r, i)}
      </button>)}
    </div>
    <div role="tabpanel" id={`${base}-p`} aria-labelledby={`${base}-t${index}`} tabIndex={0} className="p-3 outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--c-info)]">
      <RecordFields ctx={ctx} row={row} i={index} />
    </div>
  </div>;
}

function AccordionView(ctx: Ctx) {
  const [open, setOpen] = useState<number | null>(0);
  const [focus, setFocus] = useState(0);
  const { refs, markMoved } = useFocusAfterMove<HTMLButtonElement>(focus);
  const base = useId();
  const palette = usePalette(ctx);
  return <div className="flex flex-col overflow-hidden rounded-[10px] border border-line">
    {ctx.rows.map((row, i) => {
      const expanded = open === i;
      const title = titleOf(ctx, row, i);
      const summary = recordText(read(row, ctx.fields.value), 80);
      const category = categoryOf(ctx, row);
      return <div key={rowKey(row, i)} className={cx(i > 0 && "border-t border-line")}>
        <h4 className="m-0">
          <button type="button" id={`${base}-h${i}`} aria-expanded={expanded} aria-controls={`${base}-r${i}`} ref={(el) => { refs.current[i] = el; }}
            onClick={() => { setOpen(expanded ? null : i); setFocus(i); }}
            onKeyDown={(e) => { const n = rovingIndex(e.key, i, ctx.rows.length, "y"); if (n === undefined) return; e.preventDefault(); e.stopPropagation(); setFocus(n); markMoved(); }}
            className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left outline-none hover:bg-hover focus-visible:shadow-[inset_0_0_0_2px_var(--c-info)]">
            <ChevronDown size={14} aria-hidden className={cx("shrink-0 text-fg-3 transition-transform", !expanded && "-rotate-90")} />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{title}</span>
            {category && <span className="@max-[360px]/records:hidden"><Chip text={category} slot={palette(category)} /></span>}
            {summary && <span className="shrink-0 text-[12.5px] text-fg-2 tnum">{summary}</span>}
          </button>
        </h4>
        {expanded && <div role="region" id={`${base}-r${i}`} aria-labelledby={`${base}-h${i}`} className="border-t border-line bg-field px-3 py-3">
          <RecordFields ctx={ctx} row={row} i={i} />
        </div>}
      </div>;
    })}
  </div>;
}

// ---------------------------------------------------------------------------
// Tag list
// ---------------------------------------------------------------------------

export type RecordTag = { label: string; count: number; category: string; row: StudioRow };

/** Distinct tags by label (case-insensitive), summing a numeric valueField or counting rows, largest first. */
export function recordTags(rows: readonly StudioRow[], fields: Fields): RecordTag[] {
  const tags = new Map<string, RecordTag & { order: number }>();
  for (const row of rows) {
    const label = recordText(read(row, fields.label), 60);
    if (!label) continue;
    const raw = read(row, fields.value);
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
    const add = fields.value ? (Number.isFinite(n) ? n : 0) : 1;
    const key = label.toLowerCase();
    const tag = tags.get(key);
    if (tag) tag.count += add;
    else tags.set(key, { label, count: add, category: recordText(read(row, fields.category), 60), row, order: tags.size });
  }
  return [...tags.values()].sort((a, b) => b.count - a.count || a.order - b.order).map(({ order: _order, ...tag }) => tag);
}

function TagListView(ctx: Ctx) {
  const tags = useMemo(() => recordTags(ctx.rows, ctx.fields), [ctx.rows, ctx.fields]);
  const [filter, setFilter] = useState("");
  const [focus, setFocus] = useState(0);
  const palette = usePalette(ctx);
  const term = filter.trim().toLowerCase();
  const shown = term ? tags.filter((t) => `${t.label} ${t.category}`.toLowerCase().includes(term)) : tags;
  const index = Math.min(focus, Math.max(0, shown.length - 1));
  const { refs, markMoved } = useFocusAfterMove<HTMLElement>(index);
  const groups = new Map<string, { tag: RecordTag; i: number }[]>();
  shown.forEach((tag, i) => groups.set(tag.category, [...(groups.get(tag.category) ?? []), { tag, i }]));
  const grouped = !!ctx.fields.category && groups.size > 1;
  const onKey = (e: KeyboardEvent, i: number) => {
    const n = rovingIndex(e.key, i, shown.length);
    if (n === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    setFocus(n);
    markMoved();
  };
  const chip = ({ tag, i }: { tag: RecordTag; i: number }) => {
    const slot = palette(tag.category);
    const content = <><span className="truncate">{tag.label}</span><span className="rounded-full bg-surface/60 px-1.5 text-[10.5px] tnum opacity-80">{Number.isInteger(tag.count) ? tag.count : tag.count.toFixed(1)}</span></>;
    const cls = cx("inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium outline-none focus-visible:shadow-[0_0_0_2px_var(--c-info)]", SOFT[slot]);
    const common = { ref: (el: HTMLElement | null) => { refs.current[i] = el; }, tabIndex: i === index ? 0 : -1, onKeyDown: (e: KeyboardEvent) => onKey(e, i), onFocus: () => setFocus(i) };
    return <li key={tag.label}>{ctx.open
      ? <button type="button" {...common} className={cx(cls, "hover:opacity-85")} aria-label={`Open ${tag.label}, ${tag.count}`} onClick={(e) => { e.stopPropagation(); ctx.open?.(tag.row); }}>{content}</button>
      : <span {...common} role="option" aria-selected={false} aria-label={`${tag.label}, ${tag.count}`} className={cls}>{content}</span>}</li>;
  };
  const listProps = ctx.open ? {} : { role: "listbox", "aria-label": `${ctx.component.label} tags` } as const;
  return <div className="flex flex-col gap-2">
    {tags.length > 12 && <input type="search" className="field h-7 max-w-[260px] text-xs" placeholder="Filter tags" aria-label={`Filter ${ctx.component.label}`} value={filter}
      onChange={(e) => { setFilter(e.target.value); setFocus(0); }} />}
    {shown.length === 0 ? <p className="text-xs text-fg-3">{tags.length ? "No matching tags." : "No labels to show."}</p>
      : grouped ? [...groups].map(([category, items]) => <div key={category || "none"} className="flex flex-col gap-1">
        <h4 className="text-[11px] font-semibold uppercase tracking-[0.04em] text-fg-3">{category || "Other"}</h4>
        <ul className="flex flex-wrap gap-1.5" {...listProps}>{items.map(chip)}</ul>
      </div>)
        : <ul className="flex flex-wrap gap-1.5" {...listProps}>{shown.map((tag, i) => chip({ tag, i }))}</ul>}
  </div>;
}

// ---------------------------------------------------------------------------
// Record picker (JSON explorer and code viewer)
// ---------------------------------------------------------------------------

function useRecordPicker(ctx: Ctx) {
  const [picked, setPicked] = useState(0);
  const index = Math.min(picked, ctx.rows.length - 1);
  const row = ctx.rows[index]!;
  const id = useId();
  const picker = <div className="flex flex-wrap items-center gap-2">
    {ctx.rows.length > 1 && <label htmlFor={id} className="flex min-w-0 items-center gap-2 text-xs text-fg-2">Record
      <select id={id} className="field h-7 max-w-[260px] text-xs" value={index} onChange={(e) => setPicked(Number(e.target.value))}>
        {ctx.rows.map((r, i) => <option key={rowKey(r, i)} value={i}>{titleOf(ctx, r, i)}</option>)}
      </select>
    </label>}
    {ctx.rows.length === 1 && ctx.fields.label && <span className="truncate text-xs font-medium text-fg-2">{titleOf(ctx, row, index)}</span>}
    {ctx.open && <span className="ml-auto"><OpenButton label={titleOf(ctx, row, index)} onOpen={() => ctx.open?.(row)} /></span>}
  </div>;
  return { row, index, picker };
}

// ---------------------------------------------------------------------------
// JSON explorer
// ---------------------------------------------------------------------------

export type JsonValue = { kind: "parsed"; value: unknown } | { kind: "text"; text: string } | { kind: "missing" } | { kind: "tooLarge"; size: number };

/** Interprets a field as JSON: objects/arrays as is, JSON text parsed within a size bound, other scalars as text. */
export function jsonFieldValue(value: unknown): JsonValue {
  if (value === undefined || value === null || value === "") return { kind: "missing" };
  if (typeof value === "object") return { kind: "parsed", value };
  if (typeof value !== "string") return { kind: "parsed", value };
  const s = value.trim();
  if (!/^[[{]/.test(s)) return { kind: "text", text: value.slice(0, RECORD_VIEW_LIMITS.stringPreview) };
  if (s.length > RECORD_VIEW_LIMITS.jsonParseChars) return { kind: "tooLarge", size: s.length };
  try { return { kind: "parsed", value: JSON.parse(s) as unknown }; } catch { return { kind: "text", text: value.slice(0, RECORD_VIEW_LIMITS.stringPreview) }; }
}

export type JsonNode = {
  path: string; parent: string | null; key: string | null; depth: number; value: unknown;
  type: "object" | "array" | "string" | "number" | "boolean" | "null" | "more" | "deep";
  size: number;
};

const jsonType = (v: unknown): JsonNode["type"] =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string";
const childrenOf = (v: unknown): [string, unknown][] =>
  Array.isArray(v) ? v.map((c, i) => [String(i), c]) : v && typeof v === "object" ? Object.entries(v as Record<string, unknown>) : [];

/** Visible tree rows for the expanded paths, bounded in depth, children per node and total rows. */
export function visibleJsonNodes(root: unknown, expanded: ReadonlySet<string>): { nodes: JsonNode[]; truncated: boolean } {
  const L = RECORD_VIEW_LIMITS;
  const nodes: JsonNode[] = [];
  let truncated = false;
  const walk = (value: unknown, path: string, parent: string | null, key: string | null, depth: number) => {
    if (nodes.length >= L.jsonVisibleNodes) { truncated = true; return; }
    const type = jsonType(value);
    const kids = type === "object" || type === "array" ? childrenOf(value) : [];
    if (depth > L.jsonDepth) { nodes.push({ path, parent, key, depth, value, type: "deep", size: kids.length }); return; }
    nodes.push({ path, parent, key, depth, value, type, size: kids.length });
    if (!kids.length || !expanded.has(path)) return;
    for (const [k, v] of kids.slice(0, L.jsonChildren)) {
      walk(v, type === "array" ? `${path}[${k}]` : `${path}.${JSON.stringify(k)}`, path, k, depth + 1);
      if (truncated) return;
    }
    if (kids.length > L.jsonChildren) nodes.push({ path: `${path}…`, parent: path, key: null, depth: depth + 1, value: null, type: "more", size: kids.length - L.jsonChildren });
  };
  walk(root, "$", null, null, 0);
  return { nodes, truncated };
}

/** Container paths down to `depth`, bounded so Expand all never renders unbounded trees. */
function containerPaths(root: unknown, depth: number): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown, path: string, d: number) => {
    if (out.size >= 300 || d > depth) return;
    const kids = childrenOf(v);
    if (!kids.length) return;
    out.add(path);
    for (const [k, c] of kids.slice(0, RECORD_VIEW_LIMITS.jsonChildren)) walk(c, Array.isArray(v) ? `${path}[${k}]` : `${path}.${JSON.stringify(k)}`, d + 1);
  };
  walk(root, "$", 0);
  return out;
}

function JsonView(ctx: Ctx) {
  const { row, index, picker } = useRecordPicker(ctx);
  const parsed = useMemo(() => jsonFieldValue(read(row, ctx.fields.value)), [row, ctx.fields.value]);
  return <div className="flex flex-col gap-2">
    {picker}
    {!ctx.fields.value ? <Note>{MISSING_VALUE.jsonExplorer}</Note>
      : parsed.kind === "missing" ? <Note>This record has no value in “{ctx.fields.value}”.</Note>
        : parsed.kind === "tooLarge" ? <Note>This value is too large to explore ({parsed.size.toLocaleString("en-US")} characters).</Note>
          : parsed.kind === "text" ? <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words rounded-[10px] bg-code p-3 font-mono text-[12px] text-fg selectable">{parsed.text}</pre>
            : <JsonTree key={index} label={`${ctx.component.label}: ${titleOf(ctx, row, index)}`} root={parsed.value} />}
  </div>;
}

function JsonTree({ root, label }: { root: unknown; label: string }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => containerPaths(root, 0));
  const { nodes, truncated } = useMemo(() => visibleJsonNodes(root, expanded), [root, expanded]);
  const [focusPath, setFocusPath] = useState("$");
  const focus = Math.max(0, nodes.findIndex((n) => n.path === focusPath));
  const { refs, markMoved } = useFocusAfterMove<HTMLDivElement>(focus);
  const toggle = (path: string, open?: boolean) => setExpanded((prev) => {
    const next = new Set(prev);
    if (open ?? !next.has(path)) next.add(path); else next.delete(path);
    return next;
  });
  const moveTo = (i: number) => { const n = nodes[i]; if (!n) return; setFocusPath(n.path); markMoved(); };
  const onKey = (e: KeyboardEvent, n: JsonNode, i: number) => {
    const container = (n.type === "object" || n.type === "array") && n.size > 0;
    const isOpen = expanded.has(n.path);
    let handled = true;
    if (e.key === "ArrowDown") moveTo(Math.min(nodes.length - 1, i + 1));
    else if (e.key === "ArrowUp") moveTo(Math.max(0, i - 1));
    else if (e.key === "Home") moveTo(0);
    else if (e.key === "End") moveTo(nodes.length - 1);
    else if (e.key === "ArrowRight") { if (container && !isOpen) toggle(n.path, true); else if (container) moveTo(i + 1); }
    else if (e.key === "ArrowLeft") { if (container && isOpen) toggle(n.path, false); else if (n.parent) moveTo(nodes.findIndex((p) => p.path === n.parent)); }
    else if ((e.key === "Enter" || e.key === " ") && container) toggle(n.path);
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };
  return <div className="flex flex-col gap-1.5">
    <div className="flex gap-1">
      <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => setExpanded(containerPaths(root, 3))}>Expand all</button>
      <button type="button" className="btn h-7 px-2.5 text-xs" onClick={() => { setExpanded(new Set()); setFocusPath("$"); }}>Collapse all</button>
    </div>
    <div role="tree" aria-label={label} className="max-h-[420px] overflow-auto rounded-[10px] border border-line bg-code py-1.5 font-mono text-[12px] leading-5">
      {nodes.map((n, i) => {
        const container = (n.type === "object" || n.type === "array") && n.size > 0;
        const isOpen = expanded.has(n.path);
        return <div key={n.path} role="treeitem" aria-level={n.depth + 1} aria-expanded={container ? isOpen : undefined} aria-selected={i === focus}
          tabIndex={i === focus ? 0 : -1} ref={(el) => { refs.current[i] = el; }}
          onKeyDown={(e) => onKey(e, n, i)} onClick={(e) => { e.stopPropagation(); setFocusPath(n.path); if (container) toggle(n.path); }}
          className={cx("flex min-w-0 cursor-default items-baseline gap-1 whitespace-nowrap pr-3 outline-none focus-visible:bg-info-soft", i === focus ? "bg-hover" : "hover:bg-hover")}
          style={{ paddingLeft: 8 + n.depth * 14 }}>
          <span aria-hidden className="inline-block w-3 shrink-0 text-fg-3">{container ? (isOpen ? "▾" : "▸") : ""}</span>
          {n.key !== null && <span className="shrink-0 text-fg-2">{n.key}<span className="text-fg-3">:</span></span>}
          <JsonValueText node={n} open={isOpen} />
        </div>;
      })}
    </div>
    {truncated && <p className="text-xs text-fg-3">Showing the first {RECORD_VIEW_LIMITS.jsonVisibleNodes.toLocaleString("en-US")} rows. Collapse a branch to see more.</p>}
  </div>;
}

function JsonValueText({ node: n, open }: { node: JsonNode; open: boolean }) {
  switch (n.type) {
    case "object": return <span className="text-fg-3">{n.size === 0 ? "{}" : open ? "{" : `{…} ${n.size} ${n.size === 1 ? "key" : "keys"}`}</span>;
    case "array": return <span className="text-fg-3">{n.size === 0 ? "[]" : open ? "[" : `[…] ${n.size} ${n.size === 1 ? "item" : "items"}`}</span>;
    case "string": {
      const s = n.value as string;
      return <span className="min-w-0 truncate text-ok selectable" title={s.length > 80 ? s.slice(0, RECORD_VIEW_LIMITS.stringPreview) : undefined}>
        “{s.slice(0, RECORD_VIEW_LIMITS.stringPreview)}{s.length > RECORD_VIEW_LIMITS.stringPreview ? "…" : ""}”</span>;
    }
    case "number": return <span className="text-info tnum selectable">{String(n.value)}</span>;
    case "boolean": return <span className="text-warn">{String(n.value)}</span>;
    case "null": return <span className="text-fg-3">null</span>;
    case "more": return <span className="text-fg-3">… {n.size} more</span>;
    case "deep": return <span className="text-fg-3">… nested too deep</span>;
  }
}

// ---------------------------------------------------------------------------
// Code viewer
// ---------------------------------------------------------------------------

/** Text for the code viewer: strings verbatim, structured values as indented JSON, bounded in characters and lines. */
export function codeText(value: unknown): { text: string; lines: string[]; truncated: boolean } | undefined {
  let text: string;
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") text = value;
  else if (typeof value === "object") {
    try { text = JSON.stringify(value, null, 2) ?? ""; } catch { return undefined; }
  } else text = String(value);
  let truncated = text.length > RECORD_VIEW_LIMITS.codeChars;
  if (truncated) text = text.slice(0, RECORD_VIEW_LIMITS.codeChars);
  let lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > RECORD_VIEW_LIMITS.codeLines) { lines = lines.slice(0, RECORD_VIEW_LIMITS.codeLines); truncated = true; }
  return { text: lines.join("\n"), lines, truncated };
}

function CodeView(ctx: Ctx) {
  const { row, index, picker } = useRecordPicker(ctx);
  const code = useMemo(() => codeText(read(row, ctx.fields.value)), [row, ctx.fields.value]);
  const language = categoryOf(ctx, row);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!code) return;
    try { await navigator.clipboard.writeText(code.text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { setCopied(false); }
  };
  return <div className="flex flex-col gap-2">
    {picker}
    {!ctx.fields.value ? <Note>{MISSING_VALUE.codeViewer}</Note>
      : !code ? <Note>This record has no value in “{ctx.fields.value}”.</Note>
        : <div className="overflow-hidden rounded-[10px] border border-line">
          <div className="flex items-center gap-2 border-b border-line bg-[var(--c-code-bar)] px-2.5 py-1">
            <span className="text-[11px] font-medium text-fg-2">{language || "Text"}</span>
            <span className="text-[11px] text-fg-3 tnum">{code.lines.length} {code.lines.length === 1 ? "line" : "lines"}</span>
            <button type="button" className="icon-btn ml-auto" aria-pressed={wrap} aria-label="Wrap lines" title="Wrap lines" onClick={() => setWrap(!wrap)}><WrapText size={13} /></button>
            <button type="button" className="icon-btn" aria-label={copied ? "Copied" : "Copy code"} title={copied ? "Copied" : "Copy"} onClick={() => void copy()}><Copy size={13} /></button>
            <span role="status" className="sr-only">{copied ? "Copied" : ""}</span>
          </div>
          <div role="region" tabIndex={0} aria-label={`${ctx.component.label}: ${titleOf(ctx, row, index)}${language ? ` (${language})` : ""}`}
            className="max-h-[420px] overflow-auto bg-code outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--c-info)]">
            <pre className={cx("grid grid-cols-[auto_1fr] font-mono text-[12px] leading-5", wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre")}>
              {code.lines.map((line, n) => <div key={n} className="contents">
                <span aria-hidden className="select-none border-r border-line px-2.5 text-right text-fg-3 tnum">{n + 1}</span>
                <code className="min-w-0 px-3 text-fg selectable">{line || " "}</code>
              </div>)}
            </pre>
          </div>
        </div>}
    {code?.truncated && <p className="text-xs text-fg-3">Showing the first {code.lines.length.toLocaleString("en-US")} lines.</p>}
  </div>;
}

// ---------------------------------------------------------------------------
// Deterministic samples (Edit and Preview only, never Live)
// ---------------------------------------------------------------------------

/** The fixed "today" for sample calendars and timelines: Thu Mar 12 2026, 10:00 local. */
const SAMPLE_NOW = new Date(2026, 2, 12, 10).getTime();

const SAMPLE_ROWS: Record<StudioRecordWidget["kind"], StudioRow[]> = {
  calendar: [
    ["Team planning", "2026-03-02", "Meeting"], ["Design review", "2026-03-04", "Review"], ["Customer onsite", "2026-03-12", "Meeting"],
    ["Quarter close", "2026-03-13", "Deadline"], ["Release 2.4", "2026-03-24", "Launch"], ["Retro", "2026-03-24", "Meeting"],
    ["Board prep", "2026-03-30", "Deadline"],
  ].map(([label, value, category], i) => ({ id: i + 1, label, value, category })),
  timeline: [
    ["Invoice #1042 paid", "2026-03-12T09:40:00", "Billing"], ["Ticket escalated to tier 2", "2026-03-12T08:15:00", "Support"],
    ["Plan upgraded to Team", "2026-03-11T16:05:00", "Account"], ["Contract signed", "2026-03-10T11:30:00", "Sales"],
    ["Trial started", "2026-03-03T14:00:00", "Account"],
  ].map(([label, value, category], i) => ({ id: i + 1, label, value, category })),
  recordTabs: sampleCompanies(),
  accordion: sampleCompanies(),
  tagList: [
    ["urgent", 12, "Priority"], ["follow-up", 9, "Status"], ["enterprise", 7, "Segment"], ["renewal", 5, "Status"],
    ["smb", 4, "Segment"], ["low", 3, "Priority"],
  ].map(([label, value, category], i) => ({ id: i + 1, label, value, category })),
  jsonExplorer: [
    { id: 1, label: "Order #1042", value: { status: "shipped", total: 248.5, paid: true, customer: { name: "Northwind", tier: "gold" }, items: [{ sku: "A-100", qty: 2 }, { sku: "B-220", qty: 1 }], note: null } },
    { id: 2, label: "Order #1043", value: { status: "pending", total: 99, paid: false, customer: { name: "Contoso", tier: "silver" }, items: [{ sku: "C-310", qty: 4 }], note: "Gift wrap" } },
  ],
  codeViewer: [
    { id: 1, label: "Weekly active users", category: "SQL", value: "select date_trunc('week', seen_at) as week,\n       count(distinct user_id) as users\nfrom events\ngroup by 1\norder by 1 desc\nlimit 12;" },
    { id: 2, label: "Webhook payload", category: "JSON", value: "{\n  \"event\": \"invoice.paid\",\n  \"amount\": 24850,\n  \"currency\": \"usd\"\n}" },
  ],
};

function sampleCompanies(): StudioRow[] {
  return [
    ["Northwind Traders", "$48,200 ARR", "Customer", "Avery Chen", "Enterprise", "EMEA"],
    ["Contoso Ltd", "$12,900 ARR", "Trial", "Sam Patel", "Team", "North America"],
    ["Fabrikam", "$31,450 ARR", "Customer", "Jordan Lee", "Business", "APAC"],
  ].map(([label, value, category, owner, plan, region], i) => ({ id: i + 1, label, value, category, owner, plan, region }));
}

/** Fresh deterministic sample rows for an unbound record view. */
export function sampleRecordRows(kind: StudioRecordWidget["kind"]): StudioRow[] {
  return structuredClone(SAMPLE_ROWS[kind]);
}
