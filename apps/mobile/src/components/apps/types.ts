import type {
  ActionId, AppAction, AppConnectionMatch, AppDoc, AppId, AppSourceState, AppsActionResult, AppsPageResult,
  ComponentId, PageId, QueryId, StudioColumn, StudioFormat, StudioInputValue, StudioLink, StudioResolvedLink,
  StudioRow, StudioScalar, StudioTableComponent, StudioTone,
} from "@helm/protocol";
import { detectMoneyField, formatDisplayNumber, readCurrencyFromRecord, readField, statusTone } from "@helm/protocol";
import type { ThemeColors } from "../../lib/theme";
import { parseDate } from "../../lib/dates";

export type BadgeTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export type InputValues = Record<string, StudioInputValue>;
export type RowId = string | number;

export interface PageNavState {
  inputs?: Record<ComponentId, InputValues>;
  pages?: Record<QueryId, number>;
  sorts?: Record<QueryId, { field: string; dir: "asc" | "desc" }>;
}

export interface NavEntry {
  pageId: PageId;
  params: Record<string, StudioScalar>;
  state: PageNavState;
  /** Non-null when viewing an automatically generated record page (`auto:`). */
  auto?: {
    connection: string;
    resource: string;
    kind: "list" | "detail" | "form";
    recordId?: string;
    doc: AppDoc;
  };
}

export interface ActionTrigger {
  actionKey: string;
  label: string;
  tone?: "neutral" | "accent" | "danger";
  componentId?: ComponentId;
  actionId?: ActionId;
  args?: Record<string, unknown>;
  rowIds?: string[];
  row?: StudioRow;
  /** Human-readable label of the target record(s), e.g. "ORD-1004 · Grace Okafor". */
  targetLabel?: string;
  /** Optional local confirm spec for fallback wording before server responds. */
  confirm?: {
    title: string;
    message?: string;
    confirmLabel?: string;
  };
  /** Optional callback to receive field errors (for forms). */
  onFieldErrors?: (errors: Record<string, string>) => void;
  /** Exact bound connection name displayed on a native comment Send button (verified by daemon). */
  shownConnectionName?: string;
  /** Optional callback once action succeeds. */
  onDone?: (result: AppsActionResult) => void;
  /** Optional callback when action errors or becomes uncertain. */
  onError?: (result: AppsActionResult) => void;
  /** Optional callback when user cancels the confirmation sheet. */
  onCancel?: () => void;
}

/** Everything a mobile part renderer needs from the app screen. */
export interface MobileAppHost {
  appId: AppId;
  doc: AppDoc;
  isCompanyApp: boolean;
  /** Company identifier when this app comes from a company or uses company tools. */
  company?: string;
  pageData?: AppsPageResult;
  loading: boolean;
  offline: boolean;
  /** When the currently displayed snapshot was saved (ISO string). */
  savedAt?: string;
  /** True when the app screen header already shows a single whole-app snapshot stamp. */
  shellShowsSnapshotBanner?: boolean;
  entry: NavEntry;
  params: Record<string, string | number>;
  inputs: (cid: ComponentId) => InputValues | undefined;
  setInputs: (cid: ComponentId, values: InputValues | undefined) => void;
  setPage: (query: QueryId, page: number) => void;
  setSort: (query: QueryId, field: string) => void;
  resolve: (link: StudioLink, row?: StudioRow, value?: unknown) => StudioResolvedLink;
  follow: (link: StudioLink, row?: StudioRow, value?: unknown) => void;
  selected: (cid: ComponentId) => RowId[];
  toggleSelected: (cid: ComponentId, id: RowId) => void;
  clearSelected: (cid: ComponentId) => void;
  runAction: (trigger: ActionTrigger) => void;
  refresh: () => void;
  reset: () => void;
  retrySource: (queryId: QueryId) => void;
  fixWithHelm: (context: { componentId?: ComponentId; queryId?: QueryId; label?: string; detail?: string; prompt?: string }) => void;
  tellOwner: (context: { componentId?: ComponentId; sourceId?: string; title: string; detail?: string }) => void;
  bindSlot: (slot: string, connectionId: string) => Promise<void>;
  loadRecordHistory: (input: { connection: string; resource: string; recordId: string }) => Promise<{ id: string; at: string; by: string; summary: string; details?: Record<string, unknown> }[]>;
  loadRecordComments: (input: { connection: string; resource: string; recordId: string }) => Promise<{ id: string; at: string; by: string; text: string }[]>;
  postRecordComment?: (input: { componentId: ComponentId; recordId: string; text: string; shownConnectionName?: string }) => Promise<AppsActionResult>;
  /** Lookup records for a form's record picker field. */
  lookupRecords: (input: { connection: string; resource: string; search?: string }) => Promise<StudioRow[]>;
  /** Upload or read a photo/file for a form field. */
  uploadFormFile?: (file: { uri: string; name: string; mimeType: string; sizeBytes?: number }) => Promise<{ id?: string; name: string; mimeType: string; url?: string; base64?: string }>;
  /** Register actions that should pin to the bottom bar of the phone screen. */
  registerFootActions?: (actions: FootActionItem[]) => void;
  /** Open the Changing sheet pointing at a specific part. */
  pointAtPart?: (cid: ComponentId, label: string) => void;
}

export interface FootActionItem {
  key: string;
  label: string;
  tone?: "neutral" | "accent" | "danger";
  disabled?: boolean;
  onPress: () => void;
}

/* ------------------------------------------------------------------------ */
/* Plain-English formatting (never leaks raw enums, IDs, or jargon)          */
/* ------------------------------------------------------------------------ */

/** Turns raw snake_case, kebab-case, or SCREAMING_SNAKE values into clean sentence-case words. */
const SNAPSHOT_MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

/** Format a snapshot timestamp plainly as `"From 2 January, 03:10"`. */
export function formatSnapshotStamp(iso: string | undefined): string {
  if (!iso) return "Saved snapshot";
  const d = parseDate(iso);
  if (!Number.isFinite(d.getTime())) return "Saved snapshot";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `From ${d.getDate()} ${SNAPSHOT_MONTH_NAMES[d.getMonth()] ?? ""}, ${hh}:${mm}`;
}

export function humanizeValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  // Preserve human IDs like "ORD-1004" or "INV-2026-01".
  if (/^[A-Z]{2,5}-\d[\w-]*$/.test(trimmed)) return trimmed;
  const spaced = trimmed.replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  const isAllCaps = spaced === spaced.toUpperCase() && /[A-Z]/.test(spaced);
  const base = isAllCaps ? spaced.toLowerCase() : spaced;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

export function toNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

export function formatNumber(n: number): string {
  return Math.abs(n) >= 1000 || Number.isInteger(n)
    ? n.toLocaleString()
    : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

export function displayValue(
  value: unknown,
  format?: StudioFormat,
  fieldHint?: { field?: string; label?: string; currency?: unknown; columnCurrency?: string; row?: StudioRow },
): string {
  if (value === undefined || value === null || value === "") return "—";
  if (format === "date" || format === "datetime") {
    const date = typeof value === "string" || typeof value === "number" ? parseDate(value) : undefined;
    if (date && !Number.isNaN(date.getTime())) {
      const sameYear = date.getFullYear() === new Date().getFullYear();
      const day = date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        ...(sameYear ? {} : { year: "numeric" }),
      });
      if (format === "date") return day;
      const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      return `${day} · ${time}`;
    }
  }
  if (format === "number" || (typeof value === "number" && fieldHint?.field)) {
    const rowCur = readCurrencyFromRecord(fieldHint?.row) ?? fieldHint?.currency;
    const money = fieldHint
      ? detectMoneyField(fieldHint.field ?? "", fieldHint.label ?? "", rowCur, {
          ...(fieldHint.columnCurrency ? { columnCurrency: fieldHint.columnCurrency } : {}),
        })
      : { isMoney: false, isCents: false, fractionDigits: 2, minorDivisor: 1 };
    if (money.isMoney) {
      return formatDisplayNumber(value, {
        fractionDigits: money.fractionDigits,
        ...(money.currency ? { currency: money.currency } : {}),
        ...(money.isCents ? { isCents: true, minorDivisor: money.minorDivisor } : {}),
      });
    }
    const n = toNumber(value);
    if (n !== undefined) return formatNumber(n);
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object") return JSON.stringify(value).slice(0, 300);
  if (format === "badge") return humanizeValue(String(value));
  const str = String(value);
  // Humanize ALL_CAPS_ENUM strings even if not explicitly formatted as badge.
  if (format !== "mono" && /^[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(str)) {
    return humanizeValue(str);
  }
  return str;
}

/** Shared status -> colour mapping across desktop, phone, chat views, and Hub. */
export function badgeToneFor(value: unknown): BadgeTone {
  switch (statusTone(value)) {
    case "ok": return "ok";
    case "bad": return "danger";
    case "warn": return "warn";
    case "info": return "accent";
    default: return "neutral";
  }
}

export function toneOf(tone: StudioTone | undefined): BadgeTone {
  switch (tone) {
    case "accent": return "accent";
    case "success": return "ok";
    case "warning": return "warn";
    case "danger": return "danger";
    default: return "neutral";
  }
}

export function toneColor(c: ThemeColors, tone: StudioTone | undefined): string {
  switch (tone) {
    case "accent": return c.accent;
    case "success": return c.ok;
    case "warning": return c.warn;
    case "danger": return c.danger;
    default: return c.text;
  }
}

export function timeAgo(iso?: string | null): string {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return iso;
  // Future timestamps count as old rather than "just now".
  if (ms < -5_000) return shortClockTime(iso);
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

export function shortClockTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Human-friendly date and time for update lists (e.g. "2 Jan, 03:15"). */
export function formatUpdateDate(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day}, ${time}`;
}

/** True when update words describe an actual change rather than an empty or no-op sync message. */
export function isRealUpdateWords(words?: string | null): boolean {
  const clean = (words ?? "").trim().replace(/[.!]+$/, "").toLowerCase();
  if (!clean) return false;
  return clean !== "everything is up to date" && clean !== "up to date" && clean !== "no changes";
}

/** Build a clean search placeholder without double-prefixing "Search search ...". */
export function searchPlaceholder(label?: string | null): string {
  const clean = (label ?? "").trim();
  if (!clean) return "Search…";
  return /^search\b/i.test(clean) ? `${clean}…` : `Search ${clean.toLowerCase()}…`;
}

/** Build a clean search accessibility label without double-prefixing "Search Search ...". */
export function searchA11yLabel(label?: string | null): string {
  const clean = (label ?? "").trim();
  if (!clean) return "Search";
  return /^search\b/i.test(clean) ? clean : `Search ${clean}`;
}

/** True when the given page already renders a search input (a `filters` part with a text field or a `search` widget). */
export function pageHasSearchControl(doc: AppDoc, pageId: PageId): boolean {
  const page = doc.pages[pageId];
  if (!page) return false;
  const seen = new Set<ComponentId>();
  const visit = (ids: readonly ComponentId[]): boolean => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const comp = doc.components[id];
      if (!comp) continue;
      if (comp.type === "filters" && comp.fields.some((f) => f.input === "text")) return true;
      if (comp.type === "widget" && comp.kind === "search") return true;
      if (comp.type === "section" && visit(comp.children)) return true;
      if (comp.type === "tabs" && comp.tabs.some((tab) => visit(tab.children))) return true;
      if (comp.type === "columns" && comp.columns.some((col) => visit(col.children))) return true;
    }
    return false;
  };
  return visit(page.components);
}

export function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/** Extract rows from an `AppSourceState` (whether live ok, cached, or error-with-cached-rows). */
export function sourceRows(state: AppSourceState | undefined): StudioRow[] | undefined {
  if (!state) return undefined;
  if (Array.isArray(state.rows)) return state.rows;
  if (Array.isArray(state.data)) return state.data as StudioRow[];
  if (state.data && typeof state.data === "object") return [state.data as StudioRow];
  return undefined;
}

/**
 * Read a table cell value using either the row directly or a joined lookup/aggregate source.
 */
export function readTableCell(
  doc: AppDoc,
  column: StudioColumn,
  row: StudioRow,
  sources: Record<string, AppSourceState>,
): unknown {
  if (!column.from) return readField(row, column.field);
  const joinQuery = doc.queries[column.from];
  const joinRows = sourceRows(sources[column.from]);
  if (!joinQuery || !joinRows || (joinQuery.kind !== "lookup" && joinQuery.kind !== "aggregate") || !joinQuery.via) {
    return undefined;
  }
  const via = joinQuery.via;
  const key = readField(row, via.parentField);
  if (key === undefined || key === null) return undefined;
  const match = joinRows.find((candidate) => String(readField(candidate, via.field)) === String(key));
  return match ? readField(match, column.field) : undefined;
}

/**
 * Build a human-recognizable primary label for a table row (fixes UX fault #16:
 * ALWAYS includes `mono` primary columns like `ORD-1004` + next plain-text column like `Grace Okafor`).
 */
export function primaryRowLabel(
  doc: AppDoc,
  table: StudioTableComponent,
  row: StudioRow,
  sources: Record<string, AppSourceState>,
): string {
  const parts: string[] = [];
  for (const col of table.columns) {
    if (col.format === "badge") continue;
    const raw = readTableCell(doc, col, row, sources);
    if (!present(raw)) continue;
    const text = displayValue(raw, col.format);
    if (text && text !== "—" && !parts.includes(text)) {
      parts.push(text);
      if (parts.length >= 2) break;
    }
  }
  if (parts.length > 0) return parts.join(" · ");
  const fallbackId = table.rowIdField ? readField(row, table.rowIdField) : readField(row, "id");
  return present(fallbackId) ? String(fallbackId) : "this item";
}

/** Find a connection match for a given slot id. */
export function connectionForSlot(
  connections: readonly AppConnectionMatch[] | undefined,
  slot: string | undefined,
): AppConnectionMatch | undefined {
  if (!connections || !slot) return undefined;
  return connections.find((conn) => conn.slot === slot);
}

/** Generate a unique per-press requestId so an action is never silently sent twice. */
export function newActionRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `req_${Date.now().toString(36)}_${rand}`;
}

/** Summarize an AppAction into plain words for display. */
export function describeAppAction(action: AppAction, doc: AppDoc): string {
  const slot = doc.connections?.[action.connection];
  const where = slot?.name ?? humanizeValue(action.connection);
  return `${action.label} (${where})`;
}
