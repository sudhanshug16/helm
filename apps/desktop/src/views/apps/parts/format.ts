import {
  cellValue,
  plainErrorMessage,
  readField,
  rowIdOf,
  ulid,
  type AppActionValue,
  type AppDoc,
  type AppsPageResult,
  type StudioColumn,
  type StudioFormat,
  type StudioQueryResults,
  type StudioRow,
  type StudioTableComponent,
} from "@helm/protocol";

/**
 * Plain-English formatting helpers for `AppPageView` and its parts.
 * Self-contained (no imports from legacy `views/studio/`).
 */

export const EMPTY_MARK = "—";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

/** Format a snapshot timestamp plainly as `"From 2 January, 03:10"`. */
export function formatSnapshotStamp(iso: string | undefined): string {
  const d = parseTimestamp(iso);
  if (!d) return "Saved snapshot";
  const day = d.getDate();
  const month = MONTH_NAMES[d.getMonth()] ?? "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `From ${day} ${month}, ${hh}:${mm}`;
}

/** `OUT_FOR_DELIVERY` -> `Out for delivery`, `washing` -> `Washing`; preserves IDs like `LD-100001`. */
export function humanizeState(value: string): string {
  const raw = value.trim();
  if (!raw) return raw;
  if (/^[A-Z]{2,5}-\d[\w-]*$/.test(raw)) return raw;
  const shouty = raw === raw.toUpperCase() && /[A-Z]/.test(raw);
  const snake = raw.includes("_") || raw.includes("-");
  const allLower = raw === raw.toLowerCase() && /[a-z]/.test(raw);
  if (!shouty && !snake && !allLower) return raw;
  const words = raw.replace(/[_-]+/g, " ").replace(/\s+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Semantic quiet badge styling for common operational states. */
export type BadgeTone = "neutral" | "ok" | "warn" | "bad" | "info";

export function stateBadgeTone(value: unknown): BadgeTone {
  const s = String(value ?? "").trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!s) return "neutral";
  if (
    /\b(late|overdue|failed|fail|error|cancel|cancelled|canceled|urgent|critical|blocked|rejected|declined|locked|expired|missing|past due)\b/.test(
      s,
    )
  ) {
    return "bad";
  }
  if (/\b(pending|waiting|hold|on hold|high|warning|review|needs|delayed|partial|paused|draft|open)\b/.test(s)) {
    return "warn";
  }
  if (
    /\b(delivered|done|complete|completed|paid|active|approved|ok|ready|confirmed|resolved|success|attended|verified|clean)\b/.test(
      s,
    )
  ) {
    return "ok";
  }
  if (
    /\b(out for delivery|in transit|in progress|assigned|scheduled|washing|drying|folding|pickup|picked up|dispatched|running|processing|new|en route)\b/.test(
      s,
    )
  ) {
    return "info";
  }
  return "neutral";
}

export const BADGE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-field text-fg-2 shadow-[inset_0_0_0_1px_var(--c-line-2)]",
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  bad: "bg-bad-soft text-bad",
  info: "bg-info-soft text-info",
};

export const BADGE_DOT_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-fg-3",
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-info",
};

export function parseTimestamp(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = Math.abs(value) < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    // ISO date-only strings like "2026-12-15" should not shift a day backward in western timezones.
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [y, m, d] = trimmed.split("-").map(Number);
      const local = new Date(y!, m! - 1, d!, 12, 0, 0);
      return Number.isFinite(local.getTime()) ? local : undefined;
    }
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed : undefined;
  }
  return undefined;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Human-friendly date ("Today", "Yesterday", "Tomorrow", "Mon, Dec 15", "Dec 15, 2025"). */
export function formatDateHuman(value: unknown, nowMs: number = Date.now()): string {
  const date = parseTimestamp(value);
  if (!date) return value === undefined || value === null || value === "" ? EMPTY_MARK : String(value);
  const now = new Date(nowMs);
  if (isSameLocalDay(date, now)) return "Today";
  const yesterday = new Date(nowMs - 86_400_000);
  if (isSameLocalDay(date, yesterday)) return "Yesterday";
  const tomorrow = new Date(nowMs + 86_400_000);
  if (isSameLocalDay(date, tomorrow)) return "Tomorrow";
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Two-line readable date+time for dense tables and single-line full text for tooltips/details. */
export function formatDateTimeHuman(
  value: unknown,
  nowMs: number = Date.now(),
): { primary: string; secondary: string; inline: string; full: string } | undefined {
  const date = parseTimestamp(value);
  if (!date) return undefined;
  const day = formatDateHuman(date, nowMs);
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const weekday = date.toLocaleDateString("en-US", { weekday: "short" });
  const secondary = day === "Today" || day === "Yesterday" || day === "Tomorrow" ? time : `${weekday} · ${time}`;
  const full = date.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return {
    primary: day,
    secondary,
    inline: `${day} · ${time}`,
    full,
  };
}

/**
 * Compute the truthful header freshness label for a page.
 * If any source fell back to cached/stale data (or errored while keeping older rows),
 * report the oldest cached timestamp ("Saved from 9:41 AM") instead of "Updated just now".
 */
export function effectivePageFreshness(
  pageData: AppsPageResult | undefined,
  nowMs: number = Date.now(),
): { label: string; isStale: boolean; fetchedAt: string } | undefined {
  if (!pageData) return undefined;
  let oldestStaleMs: number | undefined;
  let oldestStaleIso: string | undefined;
  for (const src of Object.values(pageData.sources ?? {})) {
    const isStaleCached =
      (src.status === "cached" || src.cached || src.stale) &&
      Boolean(src.errorKind || src.errorMessage || src.stale);
    if (!isStaleCached || !src.fetchedAt) continue;
    const ms = parseTimestamp(src.fetchedAt)?.getTime();
    if (ms !== undefined && (oldestStaleMs === undefined || ms < oldestStaleMs)) {
      oldestStaleMs = ms;
      oldestStaleIso = src.fetchedAt;
    }
  }
  if (oldestStaleIso) {
    return {
      label: `Saved from ${formatClockTime(oldestStaleIso, nowMs)}`,
      isStale: true,
      fetchedAt: oldestStaleIso,
    };
  }
  if (!pageData.fetchedAt) return undefined;
  const rel = formatFreshness(pageData.fetchedAt, nowMs);
  if (!rel) return undefined;
  return {
    label: `Updated ${rel}`,
    isStale: false,
    fetchedAt: pageData.fetchedAt,
  };
}

/** Quiet relative freshness ("just now", "2m ago", "9:41 AM", "Dec 15"). Future times count as old. */
export function formatFreshness(isoOrMs: string | number | undefined, nowMs: number = Date.now()): string {
  if (isoOrMs === undefined || isoOrMs === "") return "";
  const date = parseTimestamp(isoOrMs);
  if (!date) return "";
  const diffSec = Math.round((nowMs - date.getTime()) / 1000);
  if (diffSec < -5) return formatClockTime(date.getTime(), nowMs);
  if (diffSec < 45) return "just now";
  if (diffSec < 3600) return `${Math.max(1, Math.round(diffSec / 60))}m ago`;
  if (isSameLocalDay(date, new Date(nowMs))) {
    return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  return formatDateHuman(date, nowMs);
}

/** Format time for offline banner ("9:41 AM" or "Dec 15, 9:41 AM"). */
export function formatClockTime(isoOrMs: string | number | undefined, nowMs: number = Date.now()): string {
  if (!isoOrMs) return "earlier";
  const date = parseTimestamp(isoOrMs);
  if (!date) return "earlier";
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (isSameLocalDay(date, new Date(nowMs))) return time;
  return `${formatDateHuman(date, nowMs)}, ${time}`;
}

export interface ColumnNumberStyle {
  fractionDigits?: number;
  currency?: string;
}

const MONEY_FIELD_RE =
  /(?:^|[_\s-])(price|amount|total|subtotal|cost|fee|payout|revenue|balance|refund|tip|tax|spend|budget|usd|eur|gbp|dollars?)(?:$|[_\s-])|[$€£]/i;

/**
 * Inspect a numeric column across visible rows so money and decimals format alike
 * in the same column (`$22.50`, `$34.00`; or `4.2`, `5.0` when any row has decimals).
 */
export function detectColumnNumberStyle(
  column: StudioColumn,
  rows: readonly StudioRow[],
  doc: AppDoc,
  results: StudioQueryResults,
): ColumnNumberStyle {
  const hint = `${column.field} ${column.label}`;
  const isMoney = MONEY_FIELD_RE.test(hint) && !/(?:count|qty|quantity|bags|items|orders|num|index|id)\b/i.test(hint);
  let currency: string | undefined;
  if (isMoney) {
    if (/€|\beur\b/i.test(hint)) currency = "EUR";
    else if (/£|\bgbp\b/i.test(hint)) currency = "GBP";
    else if (/\$|\busd\b|\bdollars?\b/i.test(hint)) currency = "USD";
    else {
      // Check row-level `currency` field if present.
      for (const row of rows.slice(0, 10)) {
        const rowCur = readField(row, "currency");
        if (typeof rowCur === "string" && /^[A-Z]{3}$/i.test(rowCur.trim())) {
          currency = rowCur.trim().toUpperCase();
          break;
        }
      }
      if (!currency && /(?:total|amount|price|cost|fee|payout|revenue|balance|refund|subtotal|spend)/i.test(hint)) {
        currency = "USD";
      }
    }
    return { fractionDigits: 2, ...(currency ? { currency } : {}) };
  }

  let maxDecimals = 0;
  for (const row of rows.slice(0, 50)) {
    const raw = cellValue(doc, column, row, results);
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
    if (!Number.isFinite(n)) continue;
    if (!Number.isInteger(n)) {
      const frac = String(n).split(".")[1]?.length ?? 0;
      if (frac > maxDecimals) maxDecimals = Math.min(2, frac);
    }
  }
  return maxDecimals > 0 ? { fractionDigits: maxDecimals } : {};
}

export function formatNumber(value: unknown, style?: ColumnNumberStyle): string {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return value === undefined || value === null || value === "" ? EMPTY_MARK : String(value);
  if (style?.currency) {
    try {
      return n.toLocaleString("en-US", {
        style: "currency",
        currency: style.currency,
        minimumFractionDigits: style.fractionDigits ?? 2,
        maximumFractionDigits: style.fractionDigits ?? 2,
      });
    } catch {
      // Fall through to plain fixed-decimal formatting if unknown currency code.
    }
  }
  if (style?.fractionDigits !== undefined) {
    return n.toLocaleString("en-US", {
      minimumFractionDigits: style.fractionDigits,
      maximumFractionDigits: style.fractionDigits,
    });
  }
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function formatCellText(
  value: unknown,
  format: StudioFormat | undefined,
  nowMs: number = Date.now(),
  numberStyle?: ColumnNumberStyle,
): string {
  if (value === undefined || value === null || value === "") return EMPTY_MARK;
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((v) => formatCellText(v, format, nowMs, numberStyle)).join(", ") : EMPTY_MARK;
  }
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  switch (format) {
    case "number":
      return formatNumber(value, numberStyle);
    case "date":
      return formatDateHuman(value, nowMs);
    case "datetime":
      return formatDateTimeHuman(value, nowMs)?.inline ?? String(value);
    case "badge":
      return humanizeState(String(value));
    default:
      return String(value);
  }
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
}

export function stableRowKey(id: string | number): string {
  return `${typeof id}:${id}`;
}

/**
 * Human label identifying a row in confirmations, aria-labels, and mobile cards.
 * Fixes UX fault #16: NEVER skips `mono` primary columns like `ORD-1004`!
 * Combines primary ID (`ORD-1004`) + primary name (`Grace Okafor`) when both exist.
 */
export function rowDisplayLabel(
  doc: AppDoc,
  table: StudioTableComponent,
  row: StudioRow,
  results: StudioQueryResults,
  nowMs: number = Date.now(),
): string {
  const monoCol = table.columns.find((c) => c.format === "mono");
  const textCol = table.columns.find((c) => (!c.format || c.format === "text") && c !== monoCol);
  const firstCol = table.columns[0];

  const readFormatted = (col: StudioColumn | undefined): string => {
    if (!col) return "";
    const raw = cellValue(doc, col, row, results);
    if (raw === undefined || raw === null || raw === "") return "";
    return formatCellText(raw, col.format, nowMs);
  };

  const monoText = readFormatted(monoCol);
  const nameText = readFormatted(textCol);
  if (monoText && nameText && monoText !== nameText) {
    return `${monoText} · ${nameText}`;
  }
  if (monoText) return monoText;
  if (nameText) return nameText;
  const firstText = readFormatted(firstCol);
  if (firstText) return firstText;
  const id = rowIdOf(table, row);
  return id !== undefined ? `#${id}` : "row";
}

/** Resolve an `AppAction.input` map against page params, inputs, row, form values, and selection. */
export function resolveActionArgs(
  input: Record<string, AppActionValue> | undefined,
  ctx: {
    params?: Record<string, unknown>;
    filters?: Record<string, Record<string, unknown>>;
    row?: StudioRow;
    form?: Record<string, unknown>;
    rowIds?: string[];
  },
): Record<string, unknown> {
  if (!input) return {};
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(input)) {
    if ("const" in spec) out[key] = spec.const;
    else if ("param" in spec) out[key] = ctx.params?.[spec.param];
    else if ("input" in spec) out[key] = ctx.filters?.[spec.input]?.[spec.key];
    else if ("row" in spec) out[key] = ctx.row ? readField(ctx.row, spec.row) : undefined;
    else if ("form" in spec) out[key] = ctx.form?.[spec.form];
    else if ("selection" in spec) out[key] = ctx.rowIds ?? [];
  }
  return out;
}

/** Unique once-per-press request id for `apps.action` idempotency. */
export function newActionRequestId(): string {
  return `req_${ulid()}`;
}

/**
 * Turn any technical error into calm, plain English via the shared `@helm/protocol` function.
 */
export function cleanPlainError(raw: string | undefined, fallback = "Something went wrong. Try again."): string {
  if (!raw || !raw.trim()) return fallback;
  return plainErrorMessage(raw, { fallback });
}

/** Format a tool/field identifier into readable plain words (`orders_update_status` -> `Orders update status`). */
export function plainIdentifier(id: string): string {
  const cleaned = id.replace(/[_.-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return id;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Check if a column represents numeric data either by format or sampled row values. */
export function isNumericColumn(column: StudioColumn, rows: readonly StudioRow[], doc: AppDoc, results: StudioQueryResults): boolean {
  if (column.format === "number") return true;
  if (column.format && column.format !== "text") return false;
  if (column.field === "count" || /^(sum|avg|min|max):/.test(column.field)) return true;
  let sawNumber = false;
  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const v = cellValue(doc, column, rows[i]!, results);
    if (v === null || v === undefined || v === "") continue;
    if (typeof v === "number") {
      sawNumber = true;
    } else {
      return false;
    }
  }
  return sawNumber;
}

/** Compute sensible preferred/min/max pixel widths for a table column based on its format and sample values. */
export function computeColumnWidths(
  column: StudioColumn,
  rows: readonly StudioRow[],
  doc: AppDoc,
  results: StudioQueryResults,
  nowMs: number,
): { min: number; max: number; preferred: number } {
  const headerLen = column.label.length;
  const headerPx = Math.max(76, Math.min(220, headerLen * 7.5 + 36));
  const numeric = isNumericColumn(column, rows, doc, results);

  if (column.format === "mono") {
    const sampleMax = sampleMaxLen(column, rows, doc, results, nowMs, 24);
    const w = Math.max(headerPx, Math.min(180, Math.max(108, sampleMax * 7.6 + 26)));
    return { min: Math.min(w, 108), max: 200, preferred: w };
  }
  if (numeric) {
    const sampleMax = sampleMaxLen(column, rows, doc, results, nowMs, 18);
    const w = Math.max(headerPx, Math.min(150, Math.max(88, sampleMax * 7.8 + 26)));
    return { min: 80, max: 160, preferred: w };
  }
  if (column.format === "badge") {
    const sampleMax = sampleMaxLen(column, rows, doc, results, nowMs, 26);
    const w = Math.max(headerPx, Math.min(176, Math.max(104, sampleMax * 7 + 40)));
    return { min: 96, max: 190, preferred: w };
  }
  if (column.format === "date") {
    return { min: 104, max: 150, preferred: Math.max(headerPx, 118) };
  }
  if (column.format === "datetime") {
    return { min: 128, max: 176, preferred: Math.max(headerPx, 144) };
  }

  const sampleMax = sampleMaxLen(column, rows, doc, results, nowMs, 42);
  if (sampleMax > 36) {
    // Long text column (notes, address, description): sensible readable width, cleanly truncated with ellipsis.
    return { min: 180, max: 300, preferred: 240 };
  }
  const w = Math.max(headerPx, Math.min(240, Math.max(120, sampleMax * 7.2 + 28)));
  return { min: Math.min(w, 112), max: 260, preferred: w };
}

function sampleMaxLen(
  column: StudioColumn,
  rows: readonly StudioRow[],
  doc: AppDoc,
  results: StudioQueryResults,
  nowMs: number,
  cap: number,
): number {
  let max = 0;
  const limit = Math.min(rows.length, 12);
  for (let i = 0; i < limit; i++) {
    const raw = cellValue(doc, column, rows[i]!, results);
    if (raw === null || raw === undefined || raw === "") continue;
    const text = formatCellText(raw, column.format, nowMs);
    if (text.length > max) max = text.length;
    if (max >= cap) return cap;
  }
  return max;
}
