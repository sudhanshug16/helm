import {
  type AppDoc,
  type ComponentId,
  type QueryId,
  readField,
  type StudioInputValue,
  type StudioPageState,
  type StudioQueryResult,
  type StudioRow,
  type StudioWidgetComponent,
} from "@helm/protocol";
import type { PageRun } from "./model";

/**
 * Pure data plumbing for Studio widgets: which rows a widget reads, the deterministic placeholder rows
 * an unbound widget shows in Edit and Preview, and the values charts, lists, Kanban boards and scalar
 * displays derive from rows. Live never gets placeholder rows. Nothing here performs I/O.
 */

export type WidgetMode = "edit" | "preview" | "live";
type OkResult = Extract<StudioQueryResult, { status: "ok" }>;

export type WidgetRows =
  /** Rows to render. `sample` marks placeholder rows for an unbound widget (Edit and Preview only). */
  | { status: "ok"; rows: readonly StudioRow[]; result?: OkResult; queryId?: QueryId; sample: boolean }
  | { status: "loading"; queryId: QueryId }
  | { status: "problem"; queryId: QueryId; result: Exclude<StudioQueryResult, { status: "ok" }> }
  /** No query bound and Live: nothing to show. */
  | { status: "unbound" };

/** Field names placeholder rows use when a widget has no query. */
export const PLACEHOLDER_FIELDS = { label: "label", value: "value", category: "category" } as const;

/** The rows a widget or custom instance reads from the current page run. */
export function widgetRows(c: { query?: QueryId | undefined; kind?: StudioWidgetComponent["kind"] }, run: PageRun | undefined, mode: WidgetMode): WidgetRows {
  if (c.query) {
    const result = run?.results[c.query];
    if (!result) return { status: "loading", queryId: c.query };
    if (result.status !== "ok") return { status: "problem", queryId: c.query, result };
    return { status: "ok", rows: result.rows, result, queryId: c.query, sample: false };
  }
  if (mode === "live") return { status: "unbound" };
  return { status: "ok", rows: c.kind ? placeholderRows(c.kind) : [], sample: true };
}

const PLACEHOLDER_TASKS: readonly [string, string, number][] = [
  ["Renew vendor contract", "To do", 1200],
  ["Quarterly business review", "In progress", 3400],
  ["Onboard Northwind", "In progress", 2650],
  ["Refresh pricing page", "Review", 1800],
  ["Ship release 2.4", "Done", 4100],
  ["Audit expense reports", "To do", 950],
];
const PLACEHOLDER_SERIES: readonly [string, number][] = [["Jan", 42], ["Feb", 58], ["Mar", 51], ["Apr", 74], ["May", 69], ["Jun", 88]];
const PLACEHOLDER_SHARES: readonly [string, number][] = [["Direct", 44], ["Partners", 27], ["Online", 19], ["Events", 10]];

/** Deterministic, realistic placeholder rows for an unbound widget in Edit and Preview. */
export function placeholderRows(kind: StudioWidgetComponent["kind"]): StudioRow[] {
  const { label, value, category } = PLACEHOLDER_FIELDS;
  if (kind === "barChart" || kind === "lineChart" || kind === "areaChart") return PLACEHOLDER_SERIES.map(([l, v], i) => ({ id: i + 1, [label]: l, [value]: v }));
  if (kind === "pieChart" || kind === "donutChart") return PLACEHOLDER_SHARES.map(([l, v], i) => ({ id: i + 1, [label]: l, [value]: v }));
  if (kind === "list" || kind === "cards" || kind === "kanban") {
    return PLACEHOLDER_TASKS.map(([l, cat, v], i) => ({ id: i + 1, [label]: l, [category]: cat, [value]: v }));
  }
  return [];
}

/** Binding fields for a widget: its own when bound, the placeholder fields when it shows sample rows. */
export function bindingFields(c: { labelField?: string | undefined; valueField?: string | undefined; categoryField?: string | undefined }, sample: boolean) {
  return {
    labelField: c.labelField ?? (sample ? PLACEHOLDER_FIELDS.label : undefined),
    valueField: c.valueField ?? (sample ? PLACEHOLDER_FIELDS.value : undefined),
    categoryField: c.categoryField ?? (sample ? PLACEHOLDER_FIELDS.category : undefined),
  };
}

/** A finite number from a row value (numbers and numeric strings), else undefined. */
export function toNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** Short display text for a row value. */
export function displayText(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return "";
  return String(value).trim().slice(0, 200);
}

/** Chart points from rows: label text and a finite numeric value, at most 100 points, in row order. */
export function chartPoints(rows: readonly StudioRow[], labelField: string | undefined, valueField: string | undefined): { label: string; value: number }[] {
  if (!valueField) return [];
  const points: { label: string; value: number }[] = [];
  rows.forEach((row, i) => {
    const value = toNumber(readField(row, valueField));
    if (value === undefined || points.length >= 100) return;
    points.push({ label: (labelField && displayText(readField(row, labelField)).slice(0, 80)) || `Row ${i + 1}`, value });
  });
  return points;
}

/** Kanban columns by category in first-seen order; rows without one land in "No status". */
export function kanbanColumns(rows: readonly StudioRow[], categoryField: string | undefined): { key: string; label: string; rows: StudioRow[] }[] {
  const columns = new Map<string, { key: string; label: string; rows: StudioRow[] }>();
  for (const row of rows) {
    const text = categoryField ? displayText(readField(row, categoryField)) : "";
    const key = text || "\u0000none";
    let column = columns.get(key);
    if (!column) columns.set(key, (column = { key, label: text || "No status", rows: [] }));
    column.rows.push(row);
  }
  return [...columns.values()];
}

/** The scalar a display widget shows: its bound first row's `valueField`, else its own constant. */
export function scalarOf(rows: readonly StudioRow[] | undefined, valueField: string | undefined, fallback?: unknown): unknown {
  if (valueField && rows?.length) {
    const bound = readField(rows[0], valueField);
    if (bound !== undefined && bound !== null && bound !== "") return bound;
  }
  return fallback;
}

/** Current value of a standalone control or filter field. */
export function inputValue(state: StudioPageState, componentId: ComponentId, key = "value"): StudioInputValue | undefined {
  return state.inputs?.[componentId]?.[key];
}

/** Whether any filter or control on the page has a value. */
export const anyInputActive = (state: StudioPageState) =>
  Object.values(state.inputs ?? {}).some((values) => Object.values(values).some((v) => v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)));

/** Compact number for stats: 1,234 · 12.3K · 4.5M. */
export function formatStat(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${trim(value / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (abs >= 10_000) return `${trim(value / 1_000)}K`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}
const trim = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 1 });

/** Progress percent in [0, 100] for `value` out of `max` (default 100). */
export function progressPercent(value: number | undefined, max: number | undefined): number {
  const m = max && max > 0 ? max : 100;
  if (value === undefined) return 0;
  return Math.min(100, Math.max(0, (value / m) * 100));
}

/** Controls whose values are also stored by other queries' filters, i.e. which queries a control feeds. */
export function queriesFedBy(doc: AppDoc, componentId: ComponentId): QueryId[] {
  return (Object.entries(doc.queries) as [QueryId, AppDoc["queries"][QueryId]][])
    .filter(([, q]) => q.kind !== "get" && (q.filters ?? []).some((f) => "input" in f.value && f.value.input === componentId))
    .map(([id]) => id);
}
