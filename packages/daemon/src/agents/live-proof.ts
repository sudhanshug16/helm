import {
  APP_SCHEMA_VERSION,
  STUDIO_LIMITS,
  StudioFieldPathSchema,
  StudioFilterOpSchema,
  StudioNameSchema,
  StudioQuerySchema,
  StudioScalarSchema,
  normalizeQueryResult,
  readField,
  type AppDoc,
  type AppKeptSourceSummary,
  type AppKeptUnprovenPart,
  type ChatUi,
  type ChatUiSourceRef,
  type ComponentId,
  type ItemId,
  type PageId,
  type QueryId,
  type StudioAggregateQuery,
  type StudioColumn,
  type StudioFormat,
  type StudioListQuery,
  type StudioQuery,
  type StudioQueryFilter,
  type StudioRow,
  type StudioScalar,
  newStudioId,
} from "@helm/protocol";
import type { McpClientManager } from "../tools/mcp-client";

/**
 * Pure, deterministic proof engine for "Keep as app" and "Make it live".
 *
 * Core invariant: a part becomes live ONLY when running the same source + part
 * against the tool's recorded answer from that turn produces the exact value or
 * exact rows/columns (same order; cut prefix allowed) that the person saw.
 * Equal-by-chance values under an unrelated field name are NEVER accepted.
 */

// ---------------------------------------------------------------------------
// Metric parsing & formatting parity (matches desktop WidgetPart & mobile)
// ---------------------------------------------------------------------------

export interface ParsedMetricDisplay {
  value?: number;
  prefix?: string;
  decimals?: number;
  unit?: string;
  text?: string;
}

/** Parse a formatted chat metric value (e.g. "$218.50", "98.4%", "5", "All clear") without losing currency or decimals. */
export function parseMetricDisplay(rawValue: unknown, delta?: string): ParsedMetricDisplay {
  const cleanDelta = delta?.trim() ? delta.trim().slice(0, 20) : undefined;
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    return { value: rawValue, ...(cleanDelta ? { unit: cleanDelta } : {}) };
  }
  const str = String(rawValue ?? "").trim();
  if (!str) return {};
  const m = /^([$€£¥₹+])?\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?)\s*([%a-zA-Z/]{1,12})?$/.exec(str);
  if (m) {
    const prefix = m[1];
    const numStr = m[2]!.replace(/,/g, "");
    const decStr = m[3];
    const suffix = m[4];
    const num = Number(numStr);
    if (Number.isFinite(num)) {
      const decimals = decStr ? Math.min(6, decStr.length) : undefined;
      const unit = suffix ? suffix.slice(0, 20) : cleanDelta;
      return {
        value: num,
        ...(prefix ? { prefix } : {}),
        ...(decimals !== undefined ? { decimals } : {}),
        ...(unit ? { unit } : {}),
      };
    }
  }
  return {
    text: str.slice(0, 80),
    ...(cleanDelta ? { unit: cleanDelta } : {}),
  };
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function compactStatNumber(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Format a stat value identically to desktop `WidgetPart` (the displayed headline without `unit` span). */
export function formatStatHeadline(
  rawValue: unknown,
  spec: { prefix?: string; decimals?: number; text?: string },
): string {
  const num = toFiniteNumber(rawValue);
  if (num !== undefined) {
    const formattedNum =
      spec.decimals !== undefined
        ? num.toLocaleString("en-US", { minimumFractionDigits: spec.decimals, maximumFractionDigits: spec.decimals })
        : compactStatNumber(num);
    return `${spec.prefix ?? ""}${formattedNum}`;
  }
  if (rawValue !== undefined && rawValue !== null && rawValue !== "") {
    return `${spec.prefix ?? ""}${String(rawValue)}`;
  }
  return spec.text ?? "—";
}

/** Exact equality check between a candidate live stat value and what was shown in chat. */
export function statValueMatches(candidateRaw: unknown, expected: ParsedMetricDisplay): boolean {
  if (candidateRaw === undefined || candidateRaw === null || candidateRaw === "") return false;
  if (typeof candidateRaw === "object") return false;

  if (expected.value !== undefined) {
    if (typeof candidateRaw === "boolean") return false;
    const candNum = toFiniteNumber(candidateRaw);
    if (candNum === undefined) return false;
    const tol = expected.decimals !== undefined ? 0.5 * Math.pow(10, -expected.decimals) + 1e-9 : 1e-9;
    if (Math.abs(candNum - expected.value) > tol) return false;
    const expectedStr = formatStatHeadline(expected.value, expected);
    const actualStr = formatStatHeadline(candNum, expected);
    return actualStr === expectedStr;
  }

  if (expected.text !== undefined) {
    return String(candidateRaw).trim() === expected.text.trim();
  }
  return false;
}

// ---------------------------------------------------------------------------
// Table cell formatting parity (matches desktop TablePart + Chat AppUiRenderer)
// ---------------------------------------------------------------------------

const MONEY_FIELD_RE =
  /(?:^|[_\s-])(price|amount|total|subtotal|cost|fee|payout|revenue|balance|refund|tip|tax|spend|budget|usd|eur|gbp|dollars?)(?:$|[_\s-])|[$€£]/i;

function humanizeState(value: string): string {
  const raw = value.trim();
  if (!raw) return raw;
  const shouty = raw === raw.toUpperCase() && /[A-Z]/.test(raw);
  const snake = raw.includes("_") || raw.includes("-");
  if (!shouty && !snake) return raw;
  const words = raw.replace(/[_-]+/g, " ").replace(/\s+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface ColumnNumberStyle {
  fractionDigits?: number;
  currency?: string;
}

function detectColumnNumberStyleForProof(
  field: string,
  label: string,
  rows: readonly StudioRow[],
): ColumnNumberStyle {
  const hint = `${field} ${label}`;
  const isMoney = MONEY_FIELD_RE.test(hint) && !/(?:count|qty|quantity|bags|items|orders|num|index|id)\b/i.test(hint);
  let currency: string | undefined;
  if (isMoney) {
    if (/€|\beur\b/i.test(hint)) currency = "EUR";
    else if (/£|\bgbp\b/i.test(hint)) currency = "GBP";
    else if (/\$|\busd\b|\bdollars?\b/i.test(hint)) currency = "USD";
    else {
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
    const raw = readField(row, field);
    const n = toFiniteNumber(raw);
    if (n === undefined) continue;
    if (!Number.isInteger(n)) {
      const frac = String(n).split(".")[1]?.length ?? 0;
      if (frac > maxDecimals) maxDecimals = Math.min(2, frac);
    }
  }
  return maxDecimals > 0 ? { fractionDigits: maxDecimals } : {};
}

function formatTableNumber(value: unknown, style?: ColumnNumberStyle): string {
  const n = toFiniteNumber(value);
  if (n === undefined) return value === undefined || value === null || value === "" ? "—" : String(value);
  if (style?.currency) {
    try {
      return n.toLocaleString("en-US", {
        style: "currency",
        currency: style.currency,
        minimumFractionDigits: style.fractionDigits ?? 2,
        maximumFractionDigits: style.fractionDigits ?? 2,
      });
    } catch { /* fall through */ }
  }
  if (style?.fractionDigits !== undefined) {
    return n.toLocaleString("en-US", {
      minimumFractionDigits: style.fractionDigits,
      maximumFractionDigits: style.fractionDigits,
    });
  }
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function parseDateSafe(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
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

function formatDateCanonical(value: unknown): string | undefined {
  const d = parseDateSafe(value);
  if (!d) return undefined;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Format a live `TablePart` cell value for proof comparison. */
export function formatLiveTableCell(
  value: unknown,
  format: StudioFormat | undefined,
  numberStyle?: ColumnNumberStyle,
): string {
  if (value === undefined || value === null || value === "") return "—";
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((v) => formatLiveTableCell(v, format, numberStyle)).join(", ") : "—";
  }
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  switch (format) {
    case "number":
      return formatTableNumber(value, numberStyle);
    case "badge":
      return humanizeState(String(value));
    case "date":
      return formatDateCanonical(value) ?? String(value);
    default:
      return String(value);
  }
}

/** Format a chat `table` block cell value as the person saw it in chat. */
export function formatChatTableCell(value: unknown, kind?: string): string {
  if (value === undefined || value === null || value === "") return "—";
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((v) => formatChatTableCell(v, kind)).join(", ") : "—";
  }
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (kind === "badge") return humanizeState(String(value));
  if (kind === "date") return formatDateCanonical(value) ?? String(value);
  return String(value);
}

// ---------------------------------------------------------------------------
// Semantic token matching (prevents equal-by-chance false positives!)
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(["of", "the", "a", "an", "in", "on", "for", "at", "by", "to", "with", "this", "is", "are"]);
const COUNT_WORDS = new Set(["count", "total", "num", "number", "all", "row", "record", "entry"]);
const SUM_WORDS = new Set(["total", "sum", "combined", "overall", "all"]);
const MONEY_WORDS = new Set(["amount", "value", "revenue", "price", "sales", "spend", "cost", "subtotal"]);

function singularize(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ses") || word.endsWith("xes") || word.endsWith("zes")) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us")) return word.slice(0, -1);
  return word;
}

export function semanticTokens(raw: string): string[] {
  const splitCamel = raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return splitCamel
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t))
    .map(singularize);
}

function sameTokenSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((t) => setA.has(t));
}

function queryQualifierTokens(q: Pick<StudioListQuery | StudioAggregateQuery, "resource" | "filters" | "scopes">): {
  resourceTokens: string[];
  filterTokens: string[];
} {
  const resourceTokens = semanticTokens(q.resource);
  const filterTokens: string[] = [];
  for (const s of q.scopes ?? []) filterTokens.push(...semanticTokens(s));
  for (const f of q.filters ?? []) {
    if ("const" in f.value) {
      const vals = Array.isArray(f.value.const) ? f.value.const : [f.value.const];
      for (const v of vals) {
        if (typeof v === "string") filterTokens.push(...semanticTokens(v));
        else if (typeof v === "boolean") filterTokens.push(...semanticTokens(f.field));
      }
    }
  }
  return { resourceTokens, filterTokens };
}

/** Strict name agreement between a metric label and a direct field on a summary/record tool. */
export function fieldMatchesMetricLabel(
  field: string,
  label: string,
  opts: { declared?: boolean; singleField?: boolean } = {},
): boolean {
  const fToks = semanticTokens(field);
  const lToks = semanticTokens(label);
  if (fToks.length === 0 || lToks.length === 0) return false;

  // 1. Exact token match (order-independent, singularized)
  if (sameTokenSet(fToks, lToks)) return true;

  // 2. Strip generic count/total wrapper words and require exact core noun+qualifier match
  const fCore = fToks.filter((t) => !COUNT_WORDS.has(t));
  const lCore = lToks.filter((t) => !COUNT_WORDS.has(t));
  if (fCore.length > 0 && lCore.length > 0 && sameTokenSet(fCore, lCore)) return true;

  // 3. Generic single-field response from an explicitly declared source
  const GENERIC_SINGLE = new Set(["value", "count", "total", "result", "sum", "amount"]);
  if (opts.declared && opts.singleField && fToks.length === 1 && GENERIC_SINGLE.has(fToks[0]!)) {
    return true;
  }

  return false;
}

/** Strict semantic check: does `label` mean the row count of `query` (and NOT an unrelated metric equal by chance)? */
export function metricMeansQueryCount(
  label: string,
  query: Pick<StudioListQuery | StudioAggregateQuery, "resource" | "filters" | "scopes">,
  opts: { declared?: boolean; onlyListSource?: boolean; viewTitle?: string } = {},
): boolean {
  const lToks = semanticTokens(label);
  if (lToks.length === 0) return false;

  const { resourceTokens, filterTokens } = queryQualifierTokens(query);
  const titleToks = opts.viewTitle ? semanticTokens(opts.viewTitle) : [];
  const hasFilters = (query.filters?.length ?? 0) > 0 || (query.scopes?.length ?? 0) > 0;
  const lCore = lToks.filter((t) => !COUNT_WORDS.has(t));

  // Purely generic count label ("Count", "Total", "Total count", "Records")
  if (lCore.length === 0) {
    if (opts.declared) return true;
    if (!opts.onlyListSource) return false;
    if (!hasFilters) return true;
    return filterTokens.some((ft) => titleToks.includes(ft));
  }

  // Every meaningful word in the metric label MUST be explained by the query's resource or filters/scopes!
  const allowed = new Set([...resourceTokens, ...filterTokens]);
  if (!lCore.every((t) => allowed.has(t))) return false;

  // If the query is filtered, the metric (or view title, or declared source) must acknowledge the filter
  if (hasFilters && !opts.declared) {
    const mentionsFilter = filterTokens.some((ft) => lCore.includes(ft) || titleToks.includes(ft));
    if (!mentionsFilter) return false;
  }

  return true;
}

/** Strict semantic check: does `label` mean `sum:<field>` over `query` (and NOT an unrelated field equal by chance)? */
export function metricMeansQuerySum(
  label: string,
  field: string,
  query: Pick<StudioListQuery | StudioAggregateQuery, "resource" | "filters" | "scopes">,
  opts: { declared?: boolean; viewTitle?: string; hasCurrencyPrefix?: boolean } = {},
): boolean {
  const lToks = semanticTokens(label);
  const fToks = semanticTokens(field);
  if (lToks.length === 0 || fToks.length === 0) return false;

  const { resourceTokens, filterTokens } = queryQualifierTokens(query);
  const titleToks = opts.viewTitle ? semanticTokens(opts.viewTitle) : [];
  const hasFilters = (query.filters?.length ?? 0) > 0 || (query.scopes?.length ?? 0) > 0;

  const lCore = lToks.filter((t) => !SUM_WORDS.has(t));
  const fCore = fToks.filter((t) => !SUM_WORDS.has(t));
  if (lCore.length === 0 || fCore.length === 0) return false;

  // Drop query resource/filter tokens from label to isolate the summed field tokens
  const queryContext = new Set([...resourceTokens, ...filterTokens]);
  const lFieldPart = lCore.filter((t) => !queryContext.has(t));
  const target = lFieldPart.length > 0 ? lFieldPart : lCore;

  // Require direct token agreement OR strict money-word agreement (never unrelated fields like `id` or `bags` vs `value`)
  const directMatch = sameTokenSet(target, fCore);
  const moneyMatch =
    target.length === 1 &&
    fCore.length === 1 &&
    MONEY_WORDS.has(target[0]!) &&
    MONEY_WORDS.has(fCore[0]!) &&
    Boolean(opts.hasCurrencyPrefix || target[0] === fCore[0]);

  if (!directMatch && !moneyMatch) return false;

  if (hasFilters && !opts.declared) {
    const mentionsFilter = filterTokens.some((ft) => lToks.includes(ft) || titleToks.includes(ft));
    if (!mentionsFilter) return false;
  }

  return true;
}

function columnNameMatchesField(colKey: string, colLabel: string, fieldPath: string): boolean {
  const fieldToks = semanticTokens(fieldPath);
  if (fieldToks.length === 0) return false;
  const keyToks = semanticTokens(colKey);
  const labelToks = semanticTokens(colLabel);
  if (sameTokenSet(keyToks, fieldToks) || sameTokenSet(labelToks, fieldToks)) return true;
  // Common renames: `order` -> `order_number`, `customer` -> `customer_name` / `customer.name`, `total` -> `total_amount`
  const keySet = new Set(keyToks);
  const labelSet = new Set(labelToks);
  const fieldSet = new Set(fieldToks);
  const subsetOf = (small: readonly string[], big: Set<string>) =>
    small.length > 0 && small.every((t) => big.has(t));
  if (subsetOf(keyToks, fieldSet) || subsetOf(labelToks, fieldSet)) return true;
  if (subsetOf(fieldToks, keySet) || subsetOf(fieldToks, labelSet)) return true;
  // Currency/amount column rename: `amount` / `total` / `price`
  if (
    (keyToks.some((t) => MONEY_WORDS.has(t)) || labelToks.some((t) => MONEY_WORDS.has(t))) &&
    fieldToks.some((t) => MONEY_WORDS.has(t))
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// HTML live-data usage check (Rule 2)
// ---------------------------------------------------------------------------

/**
 * Returns true ONLY if the HTML contains an executable `<script>` that genuinely reads
 * runtime bridge data (`helmApp.initialData`, `initialData.sources`, or `ui/notifications/tool-result`)
 * and renders/updates the view with it (not hardcoded numbers or comments).
 */
export function htmlReadsRuntimeData(html: string): boolean {
  if (!html || typeof html !== "string") return false;
  const scriptRe = /<script(?:\s+([^>]*))?>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let combinedJs = "";
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (typeMatch) {
      const ty = typeMatch[1]!.trim().toLowerCase();
      if (ty !== "text/javascript" && ty !== "application/javascript" && ty !== "module") continue;
    }
    combinedJs += `${match[2] ?? ""}\n`;
  }
  if (!combinedJs.trim()) return false;

  // Strip JS line and block comments so commented-out references do not count.
  const stripped = combinedJs
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1 ");

  const readsBridge =
    /(?:window\s*\.\s*)?helmApp\s*\.\s*initialData\b|\binitialData\s*(?:\.\s*sources|\[\s*["']sources["']\s*\]|\.\s*data)\b|ui\/notifications\/tool-result/.test(
      stripped,
    );
  if (!readsBridge) return false;

  const updatesDom =
    /\b(?:textContent|innerHTML|innerText|createElement|appendChild|replaceChildren|insertAdjacentHTML|setAttribute|render|update)\b/.test(
      stripped,
    );
  return updatesDom;
}

// ---------------------------------------------------------------------------
// Source query building & recorded answer evaluation
// ---------------------------------------------------------------------------

function toStudioScalar(v: unknown): StudioScalar | StudioScalar[] | undefined {
  if (StudioScalarSchema.safeParse(v).success) return v as StudioScalar;
  if (Array.isArray(v) && v.length <= 50 && v.every((item) => StudioScalarSchema.safeParse(item).success)) {
    return v as StudioScalar[];
  }
  return undefined;
}

function inferArrayResultPath(recordedAnswer: unknown): string | undefined {
  if (!recordedAnswer || typeof recordedAnswer !== "object" || Array.isArray(recordedAnswer)) return undefined;
  const obj = recordedAnswer as Record<string, unknown>;
  if (Array.isArray(obj.items) || Array.isArray(obj.rows)) return undefined;
  const arrayKeys = Object.entries(obj).filter(
    ([k, v]) =>
      !k.startsWith("_") &&
      Array.isArray(v) &&
      v.length > 0 &&
      v.every((item) => item !== null && typeof item === "object" && !Array.isArray(item)),
  );
  if (arrayKeys.length === 1 && /^[A-Za-z0-9_]+$/.test(arrayKeys[0]![0])) {
    return arrayKeys[0]![0];
  }
  return undefined;
}

export function buildLiveQueryFromSource(
  src: ChatUiSourceRef,
  homePageId: PageId,
  slot: string,
  mcpClients?: McpClientManager,
): StudioQuery | null {
  const args = src.arguments && typeof src.arguments === "object" && !Array.isArray(src.arguments) ? src.arguments : {};
  const isRecordsRead = src.tool === "records_query" || src.tool === "records_get" || src.tool === "records_aggregate";

  // Enforce strict read-only safety: never auto-run a non-read-only tool on page load!
  if (!isRecordsRead && mcpClients) {
    const cached = mcpClients.cachedTools(src.server);
    if (cached) {
      const def = cached.find((t) => t.name === src.tool);
      if (!def || def.annotations?.readOnlyHint !== true || def.annotations?.destructiveHint === true) return null;
    }
  }

  if (src.tool === "records_query" && typeof args.resource === "string" && args.resource.trim()) {
    const filters: StudioQueryFilter[] = [];
    if (Array.isArray(args.filters)) {
      for (const f of args.filters) {
        if (!f || typeof f !== "object") return null;
        const rec = f as Record<string, unknown>;
        const fieldOk = StudioFieldPathSchema.safeParse(rec.field);
        const opOk = StudioFilterOpSchema.safeParse(rec.op);
        const val = toStudioScalar(rec.value);
        if (!fieldOk.success || !opOk.success || val === undefined) return null;
        filters.push({
          id: newStudioId("item") as ItemId,
          field: fieldOk.data,
          op: opOk.data,
          value: { const: val },
        });
      }
    }
    const candidate: Record<string, unknown> = {
      kind: "list",
      pageId: homePageId,
      connection: slot,
      resource: args.resource.trim(),
    };
    if (filters.length) candidate.filters = filters;
    if (Array.isArray(args.scopes) && args.scopes.every((s) => typeof s === "string")) candidate.scopes = args.scopes;
    if (Array.isArray(args.fields) && args.fields.every((s) => typeof s === "string") && args.fields.length > 0) candidate.fields = args.fields;
    if (Array.isArray(args.includes) && args.includes.every((s) => typeof s === "string")) candidate.includes = args.includes;
    if (args.sort && typeof args.sort === "object" && !Array.isArray(args.sort)) {
      const s = args.sort as Record<string, unknown>;
      if (typeof s.field === "string" && (s.dir === "asc" || s.dir === "desc")) {
        candidate.sort = { field: s.field, dir: s.dir };
      }
    }
    if (typeof args.pageSize === "number" && Number.isInteger(args.pageSize) && args.pageSize >= 1 && args.pageSize <= STUDIO_LIMITS.maxPageSize) {
      candidate.pageSize = args.pageSize;
    } else if (typeof args.page_size === "number" && Number.isInteger(args.page_size) && args.page_size >= 1 && args.page_size <= STUDIO_LIMITS.maxPageSize) {
      candidate.pageSize = args.page_size;
    }
    const parsed = StudioQuerySchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  }

  if (src.tool === "records_get" && typeof args.resource === "string" && args.resource.trim() && args.id !== undefined) {
    const idScalar = toStudioScalar(args.id);
    if (idScalar === undefined || Array.isArray(idScalar)) return null;
    const candidate: Record<string, unknown> = {
      kind: "get",
      pageId: homePageId,
      connection: slot,
      resource: args.resource.trim(),
      id: { const: idScalar },
    };
    if (Array.isArray(args.includes) && args.includes.every((s) => typeof s === "string")) candidate.includes = args.includes;
    const parsed = StudioQuerySchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  }

  if (
    src.tool === "records_aggregate" &&
    typeof args.resource === "string" &&
    args.resource.trim() &&
    Array.isArray(args.metrics) &&
    args.metrics.length > 0 &&
    (!Array.isArray(args.group_by) || args.group_by.length === 0)
  ) {
    const filters: StudioQueryFilter[] = [];
    if (Array.isArray(args.filters)) {
      for (const f of args.filters) {
        if (!f || typeof f !== "object") return null;
        const rec = f as Record<string, unknown>;
        const fieldOk = StudioFieldPathSchema.safeParse(rec.field);
        const opOk = StudioFilterOpSchema.safeParse(rec.op);
        const val = toStudioScalar(rec.value);
        if (!fieldOk.success || !opOk.success || val === undefined) return null;
        filters.push({
          id: newStudioId("item") as ItemId,
          field: fieldOk.data,
          op: opOk.data,
          value: { const: val },
        });
      }
    }
    const candidate: Record<string, unknown> = {
      kind: "aggregate",
      pageId: homePageId,
      connection: slot,
      resource: args.resource.trim(),
      metrics: args.metrics,
    };
    if (filters.length) candidate.filters = filters;
    if (Array.isArray(args.scopes) && args.scopes.every((s) => typeof s === "string")) candidate.scopes = args.scopes;
    const parsed = StudioQuerySchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  }

  // Generic read-only MCP tool: all arguments must be representable as scalar/scalar-list constants so nothing is dropped.
  const constArgs: Record<string, { const: StudioScalar | StudioScalar[] }> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (!StudioNameSchema.safeParse(k).success) return null;
    const scalar = toStudioScalar(v);
    if (scalar === undefined) return null;
    constArgs[k] = { const: scalar };
  }
  const resultPath = src.resultPath ?? inferArrayResultPath(src.recordedAnswer);
  const candidate: Record<string, unknown> = {
    kind: "tool",
    pageId: homePageId,
    connection: slot,
    tool: src.tool,
    ...(Object.keys(constArgs).length ? { args: constArgs } : {}),
    ...(resultPath ? { resultPath } : {}),
  };
  const parsed = StudioQuerySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export interface EvaluatedSourceCandidate {
  qid: QueryId;
  query: StudioQuery;
  src: ChatUiSourceRef;
  rows: StudioRow[] | null;
  totalCount?: number;
  isCompleteList: boolean;
}

/** Evaluate a candidate `StudioQuery` against its own `recordedAnswer` using the canonical `normalizeQueryResult`. */
export function evaluateSourceCandidate(
  qid: QueryId,
  query: StudioQuery,
  src: ChatUiSourceRef,
): EvaluatedSourceCandidate {
  if (src.recordedAnswer === undefined || src.recordedAnswer === null) {
    return { qid, query, src, rows: null, isCompleteList: false };
  }
  const norm = normalizeQueryResult(query, src.recordedAnswer);
  if (norm.status !== "ok") {
    return { qid, query, src, rows: null, isCompleteList: false };
  }
  const rawObj =
    typeof src.recordedAnswer === "object" && !Array.isArray(src.recordedAnswer)
      ? (src.recordedAnswer as Record<string, unknown>)
      : undefined;
  const truncated = rawObj?._truncated === true;
  const hasMore = norm.hasMore === true || rawObj?.hasMore === true;
  const explicitTotal =
    typeof rawObj?.total === "number" && Number.isInteger(rawObj.total) && rawObj.total >= 0
      ? rawObj.total
      : undefined;
  const isCompleteList = !truncated && !hasMore && (explicitTotal === undefined || explicitTotal === norm.rows.length);
  const totalCount = explicitTotal ?? (isCompleteList ? norm.rows.length : undefined);
  return {
    qid,
    query,
    src,
    rows: norm.rows,
    ...(totalCount !== undefined ? { totalCount } : {}),
    isCompleteList,
  };
}

// ---------------------------------------------------------------------------
// Table proof (exact rows, exact order, cut prefix allowed, renamed columns)
// ---------------------------------------------------------------------------

export interface ShownTableColumn {
  key: string;
  label: string;
  kind?: string;
}

export interface ProvenTableBinding {
  candidate: EvaluatedSourceCandidate;
  columns: StudioColumn[];
  exactRowCount: boolean;
  renamedCount: number;
}

function collectCandidateFieldPaths(rows: readonly StudioRow[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  const add = (p: string) => {
    if (!seen.has(p) && StudioFieldPathSchema.safeParse(p).success) {
      seen.add(p);
      paths.push(p);
    }
  };
  for (const row of rows.slice(0, 20)) {
    for (const [k, v] of Object.entries(row)) {
      if (k.startsWith("_")) continue;
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        for (const sub of Object.keys(v as Record<string, unknown>)) {
          if (!sub.startsWith("_")) add(`${k}.${sub}`);
        }
      } else {
        add(k);
      }
    }
  }
  return paths;
}

function preferredFormatForChatKind(kind?: string): StudioFormat | undefined {
  if (kind === "badge") return "badge";
  if (kind === "date") return "date";
  if (kind === "mono") return "mono";
  if (kind === "number") return "number";
  return undefined;
}

/** Verify that rendering `candRows[0..shownRows.length-1]` through `field` + `format` matches `shownRows` cell-for-cell. */
export function verifyColumnMatchesRows(
  candRows: readonly StudioRow[],
  shownRows: readonly Record<string, unknown>[],
  shownKey: string,
  shownLabel: string,
  shownKind: string | undefined,
  candField: string,
  candFormat: StudioFormat | undefined,
): boolean {
  const numberStyle =
    candFormat === "number" ? detectColumnNumberStyleForProof(candField, shownLabel, candRows) : undefined;
  for (let i = 0; i < shownRows.length; i++) {
    const expected = formatChatTableCell(shownRows[i]![shownKey], shownKind);
    const actual = formatLiveTableCell(readField(candRows[i], candField), candFormat, numberStyle);
    if (actual !== expected) return false;
  }
  return true;
}

/** Prove whether a table block matches a candidate source's recorded rows. */
export function proveTableBinding(
  columns: readonly ShownTableColumn[],
  rows: readonly Record<string, unknown>[],
  candidates: readonly EvaluatedSourceCandidate[],
): ProvenTableBinding | null {
  if (columns.length === 0) return null;

  const proven: ProvenTableBinding[] = [];

  for (const cand of candidates) {
    if (cand.query.kind !== "list" && cand.query.kind !== "tool") continue;
    if (!cand.rows) continue;
    const candRows = cand.rows;

    // Rule 1: shown rows must be <= candRows (more rows allowed ONLY as a cut prefix list).
    if (rows.length > candRows.length) continue;

    // Empty shown table: only live if live answer is ALSO empty AND columns are known valid fields!
    if (rows.length === 0) {
      if (candRows.length !== 0) continue;
      const allValid = columns.every((c) => StudioFieldPathSchema.safeParse(c.key).success);
      if (!allValid) continue;
      const keysKnown =
        cand.src.declared === true ||
        (Array.isArray(cand.src.sampleKeys) &&
          cand.src.sampleKeys.length > 0 &&
          columns.every((c) => cand.src.sampleKeys!.includes(c.key)));
      if (!keysKnown) continue;
      proven.push({
        candidate: cand,
        columns: columns.map((col) => {
          const fmt = preferredFormatForChatKind(col.kind);
          return {
            id: newStudioId("item") as ItemId,
            field: col.key,
            label: col.label.slice(0, 80),
            ...(fmt ? { format: fmt } : {}),
          };
        }),
        exactRowCount: true,
        renamedCount: 0,
      });
      continue;
    }

    const prefixRows = candRows.slice(0, rows.length);
    const allPaths = collectCandidateFieldPaths(prefixRows);
    const claimedPaths = new Set<string>();
    const mapped: StudioColumn[] = [];
    let renamedCount = 0;
    let failed = false;

    for (const col of columns) {
      const prefFmt = preferredFormatForChatKind(col.kind);
      const formatChoices: (StudioFormat | undefined)[] =
        prefFmt === "number"
          ? ["number", undefined]
          : prefFmt === undefined
            ? [undefined, "number"]
            : [prefFmt, undefined];

      const tryPath = (path: string): StudioFormat | undefined | false => {
        for (const fmt of formatChoices) {
          if (verifyColumnMatchesRows(candRows, rows, col.key, col.label, col.kind, path, fmt)) {
            return fmt;
          }
        }
        return false;
      };

      // Tier 1: Exact key match
      let chosenPath: string | undefined;
      let chosenFmt: StudioFormat | undefined;
      if (StudioFieldPathSchema.safeParse(col.key).success && !claimedPaths.has(col.key)) {
        const res = tryPath(col.key);
        if (res !== false) {
          chosenPath = col.key;
          chosenFmt = res;
        }
      }

      // Tier 2 & 3: Renamed column match (requires name agreement, OR unique match across >=2 distinct row values)
      if (!chosenPath) {
        const matches: { path: string; fmt: StudioFormat | undefined; nameMatches: boolean }[] = [];
        for (const path of allPaths) {
          if (claimedPaths.has(path)) continue;
          const res = tryPath(path);
          if (res !== false) {
            matches.push({ path, fmt: res, nameMatches: columnNameMatchesField(col.key, col.label, path) });
          }
        }
        const namedMatches = matches.filter((m) => m.nameMatches);
        if (namedMatches.length === 1) {
          chosenPath = namedMatches[0]!.path;
          chosenFmt = namedMatches[0]!.fmt;
          renamedCount++;
        } else if (namedMatches.length === 0 && matches.length === 1 && rows.length >= 2) {
          const distinctShown = new Set(rows.map((r) => formatChatTableCell(r[col.key], col.kind)));
          if (distinctShown.size >= 2) {
            chosenPath = matches[0]!.path;
            chosenFmt = matches[0]!.fmt;
            renamedCount++;
          }
        }
      }

      if (!chosenPath) {
        failed = true;
        break;
      }
      claimedPaths.add(chosenPath);
      mapped.push({
        id: newStudioId("item") as ItemId,
        field: chosenPath,
        label: col.label.slice(0, 80),
        ...(chosenFmt ? { format: chosenFmt } : {}),
      });
    }

    if (failed) continue;

    // Final end-to-end verification pass on the mapped columns.
    const verified = mapped.every((studioCol, idx) => {
      const origCol = columns[idx]!;
      return verifyColumnMatchesRows(
        candRows,
        rows,
        origCol.key,
        origCol.label,
        origCol.kind,
        studioCol.field,
        studioCol.format,
      );
    });
    if (!verified) continue;

    proven.push({
      candidate: cand,
      columns: mapped,
      exactRowCount: candRows.length === rows.length,
      renamedCount,
    });
  }

  if (proven.length === 0) return null;

  // Prefer: declared > list over tool > exact row count > fewer renames
  proven.sort((a, b) => {
    const declDiff = Number(b.candidate.src.declared === true) - Number(a.candidate.src.declared === true);
    if (declDiff !== 0) return declDiff;
    const listDiff = Number(b.candidate.query.kind === "list") - Number(a.candidate.query.kind === "list");
    if (listDiff !== 0) return listDiff;
    const exactDiff = Number(b.exactRowCount) - Number(a.exactRowCount);
    if (exactDiff !== 0) return exactDiff;
    return a.renamedCount - b.renamedCount;
  });

  return proven[0]!;
}

// ---------------------------------------------------------------------------
// Metric proof (direct summary field, ungrouped records_aggregate count or sum)
// ---------------------------------------------------------------------------

export type ProvenMetricBinding =
  | {
      kind: "existing_query";
      candidate: EvaluatedSourceCandidate;
      valueField: string;
      score: number;
    }
  | {
      kind: "derived_aggregate";
      fromCandidate: EvaluatedSourceCandidate;
      aggregateSpec: Omit<StudioAggregateQuery, "kind" | "pageId"> & { metric: string };
      valueField: string;
      score: number;
    };

function serverSupportsRecordsAggregate(server: string, mcpClients?: McpClientManager): boolean {
  if (!mcpClients) return true;
  const cached = mcpClients.cachedTools(server);
  if (!cached) return true;
  return cached.some((t) => t.name === "records_aggregate");
}

/** Prove whether a stat metric can be bound to a live source (direct field, or count/sum over a live records list). */
export function proveMetricBinding(
  label: string,
  parsedVal: ParsedMetricDisplay,
  candidates: readonly EvaluatedSourceCandidate[],
  opts: { viewTitle?: string; mcpClients?: McpClientManager } = {},
): ProvenMetricBinding | null {
  const matches: ProvenMetricBinding[] = [];
  const listCandidates = candidates.filter((c) => c.query.kind === "list" && c.rows !== null);
  const onlyListSource = listCandidates.length === 1;

  // Path A: Direct field on a single-row non-list source (`get`, `aggregate`, or `tool` returning 1 object/row)
  for (const cand of candidates) {
    if (cand.query.kind === "list") continue;
    if (!cand.rows || cand.rows.length !== 1) continue;
    const rec = cand.rows[0]!;
    const scalarEntries = Object.entries(rec).filter(
      ([k, v]) => !k.startsWith("_") && v !== null && v !== undefined && typeof v !== "object",
    );
    const singleField = scalarEntries.length === 1;

    if (cand.query.kind === "aggregate") {
      for (const metric of cand.query.metrics) {
        const val = readField(rec, metric);
        if (!statValueMatches(val, parsedVal)) continue;
        const ok =
          metric === "count"
            ? metricMeansQueryCount(label, cand.query, { declared: cand.src.declared, onlyListSource: true, viewTitle: opts.viewTitle })
            : metric.startsWith("sum:")
              ? metricMeansQuerySum(label, metric.slice(4), cand.query, {
                  declared: cand.src.declared,
                  viewTitle: opts.viewTitle,
                  hasCurrencyPrefix: Boolean(parsedVal.prefix),
                })
              : fieldMatchesMetricLabel(metric.split(":")[1] ?? metric, label, { declared: cand.src.declared, singleField });
        if (ok) {
          matches.push({
            kind: "existing_query",
            candidate: cand,
            valueField: metric,
            score: (cand.src.declared ? 100 : 50) + 10,
          });
        }
      }
      continue;
    }

    // `get` or `tool` returning a single record/summary object (including 1-level nested objects like `metrics.rushOrders`)
    const fieldMatches: string[] = [];
    const candidatePairs: { path: string; matchKey: string; val: unknown }[] = [];
    for (const [k, v] of Object.entries(rec)) {
      if (k.startsWith("_") || v === null || v === undefined) continue;
      if (typeof v !== "object") {
        candidatePairs.push({ path: k, matchKey: k, val: v });
      } else if (!Array.isArray(v)) {
        for (const [sub, sv] of Object.entries(v as Record<string, unknown>)) {
          if (sub.startsWith("_") || sv === null || sv === undefined || typeof sv === "object") continue;
          candidatePairs.push({ path: `${k}.${sub}`, matchKey: sub, val: sv });
        }
      }
    }
    const effectiveSingle = candidatePairs.length === 1;
    for (const pair of candidatePairs) {
      if (!StudioFieldPathSchema.safeParse(pair.path).success) continue;
      if (!statValueMatches(pair.val, parsedVal)) continue;
      if (
        fieldMatchesMetricLabel(pair.matchKey, label, { declared: cand.src.declared, singleField: effectiveSingle }) ||
        fieldMatchesMetricLabel(pair.path, label, { declared: cand.src.declared, singleField: effectiveSingle })
      ) {
        fieldMatches.push(pair.path);
      }
    }
    // If multiple fields on the same object matched identically, ambiguous -> skip!
    if (fieldMatches.length === 1) {
      const toolBonus = semanticTokens(cand.src.tool).some((t) => semanticTokens(label).includes(t)) ? 5 : 0;
      matches.push({
        kind: "existing_query",
        candidate: cand,
        valueField: fieldMatches[0]!,
        score: (cand.src.declared ? 100 : 50) + toolBonus,
      });
    }
  }

  // Path B: Plain `count` or `sum:<field>` of a live `records_query` (`list`) source (via ungrouped `records_aggregate`)
  if (parsedVal.value !== undefined) {
    for (const cand of listCandidates) {
      const q = cand.query as StudioListQuery;
      if (!serverSupportsRecordsAggregate(cand.src.server, opts.mcpClients)) continue;
      const rows = cand.rows!;

      // B1: Plain count
      if (
        Number.isInteger(parsedVal.value) &&
        !parsedVal.prefix &&
        cand.totalCount !== undefined &&
        statValueMatches(cand.totalCount, parsedVal) &&
        metricMeansQueryCount(label, q, {
          declared: cand.src.declared,
          onlyListSource,
          viewTitle: opts.viewTitle,
        })
      ) {
        matches.push({
          kind: "derived_aggregate",
          fromCandidate: cand,
          aggregateSpec: {
            connection: q.connection,
            resource: q.resource,
            ...(q.filters?.length ? { filters: q.filters } : {}),
            ...(q.scopes?.length ? { scopes: q.scopes } : {}),
            metrics: ["count"],
            metric: "count",
          },
          valueField: "count",
          score: (cand.src.declared ? 90 : 40) + (q.filters?.length ? 6 : 0),
        });
      }

      // B2: Plain sum:<field> (ONLY when ALL rows are present in recordedAnswer — never truncated or paged!)
      if (cand.isCompleteList && rows.length > 0) {
        const matchingSumFields: string[] = [];
        const keys = Object.keys(rows[0]!).filter((k) => !k.startsWith("_") && StudioFieldPathSchema.safeParse(k).success);
        for (const field of keys) {
          let numericCount = 0;
          let invalid = false;
          let sum = 0;
          for (const row of rows) {
            const v = row[field];
            if (v === null || v === undefined) continue;
            if (typeof v === "boolean") {
              invalid = true;
              break;
            }
            const n = toFiniteNumber(v);
            if (n === undefined) {
              invalid = true;
              break;
            }
            numericCount++;
            sum += n;
          }
          if (invalid || numericCount === 0) continue;
          if (!statValueMatches(sum, parsedVal)) continue;
          if (
            metricMeansQuerySum(label, field, q, {
              declared: cand.src.declared,
              viewTitle: opts.viewTitle,
              hasCurrencyPrefix: Boolean(parsedVal.prefix),
            })
          ) {
            matchingSumFields.push(field);
          }
        }
        if (matchingSumFields.length === 1) {
          const field = matchingSumFields[0]!;
          matches.push({
            kind: "derived_aggregate",
            fromCandidate: cand,
            aggregateSpec: {
              connection: q.connection,
              resource: q.resource,
              ...(q.filters?.length ? { filters: q.filters } : {}),
              ...(q.scopes?.length ? { scopes: q.scopes } : {}),
              metrics: [`sum:${field}`],
              metric: `sum:${field}`,
            },
            valueField: `sum:${field}`,
            score: (cand.src.declared ? 90 : 40) + (q.filters?.length ? 6 : 0),
          });
        }
      }
    }
  }

  if (matches.length === 0) return null;

  matches.sort((a, b) => b.score - a.score);
  // Ambiguity guard: if two distinct candidates tie at the top score, NEVER guess!
  if (matches.length > 1 && matches[0]!.score === matches[1]!.score) {
    return null;
  }

  return matches[0]!;
}

// ---------------------------------------------------------------------------
// Concise source summaries for `doc.keptFrom` (used by "Make it live")
// ---------------------------------------------------------------------------

export function summarizeRecordedSource(src: ChatUiSourceRef): AppKeptSourceSummary {
  let summary: string | undefined;
  const ans = src.recordedAnswer;
  if (ans !== undefined && ans !== null) {
    if (Array.isArray(ans)) {
      const keys = ans[0] && typeof ans[0] === "object" ? Object.keys(ans[0] as Record<string, unknown>).slice(0, 12) : [];
      summary = `returned ${ans.length} row${ans.length === 1 ? "" : "s"}${keys.length ? ` (columns: ${keys.join(", ")})` : ""}`;
    } else if (typeof ans === "object") {
      const obj = ans as Record<string, unknown>;
      const list = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.rows) ? obj.rows : undefined;
      if (list) {
        const keys = list[0] && typeof list[0] === "object" ? Object.keys(list[0] as Record<string, unknown>).slice(0, 12) : [];
        const totalNote = typeof obj.total === "number" ? `, total ${obj.total}` : obj.hasMore === true ? ", more available" : "";
        summary = `returned ${list.length} row${list.length === 1 ? "" : "s"}${totalNote}${keys.length ? ` (columns: ${keys.join(", ")})` : ""}`;
      } else {
        const pairs = Object.entries(obj)
          .filter(([k]) => !k.startsWith("_"))
          .slice(0, 8)
          .map(([k, v]) => `${k}: ${typeof v === "object" ? "…" : JSON.stringify(v)}`);
        summary = `returned { ${pairs.join(", ")} }`;
      }
    }
  } else if (src.sampleKeys?.length) {
    summary = `keys: ${src.sampleKeys.slice(0, 12).join(", ")}`;
  }

  return {
    server: src.server,
    tool: src.tool,
    ...(src.arguments && Object.keys(src.arguments).length ? { arguments: src.arguments } : {}),
    ...(src.resultPath ? { resultPath: src.resultPath } : {}),
    ...(summary ? { summary: summary.slice(0, 600) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Live verification for "Make it live" edits on kept apps (Rule 4)
// ---------------------------------------------------------------------------

export interface KeptPartProofOutcome {
  componentId: ComponentId;
  label: string;
  proven: boolean;
  reason?: string;
}

/**
 * Verify a candidate `AppDoc` after an edit tried to make previously unproven kept parts live,
 * using the live `AppsPageResult` returned by running the new queries.
 */
export function verifyKeptPartsAgainstLiveSources(
  beforeDoc: AppDoc,
  afterDoc: AppDoc,
  liveSourcesByQuery: Readonly<Record<string, { status: string; rows?: StudioRow[]; errorMessage?: string }>>,
): {
  checked: KeptPartProofOutcome[];
  allProven: boolean;
  newlyProvenIds: ComponentId[];
  failedReasons: string[];
} {
  const unproven = beforeDoc.keptFrom?.unprovenParts ?? [];
  if (unproven.length === 0) {
    return { checked: [], allProven: true, newlyProvenIds: [], failedReasons: [] };
  }

  const checked: KeptPartProofOutcome[] = [];
  const newlyProvenIds: ComponentId[] = [];
  const failedReasons: string[] = [];

  for (const part of unproven) {
    const prev = beforeDoc.components[part.componentId];
    const next = afterDoc.components[part.componentId];

    // Case 1: Snapshot `code` part replaced by a live `table` on the same page
    if (part.kind === "table" && !next && part.expectedRows && part.expectedColumns) {
      const liveTables = Object.entries(afterDoc.components).filter(
        ([cid, c]) => c.type === "table" && Boolean(c.query) && !beforeDoc.components[cid as ComponentId],
      );
      if (liveTables.length === 0) continue;
      let matched = false;
      let lastReason = "live table rows did not match what was shown";
      for (const [, tbl] of liveTables) {
        if (tbl.type !== "table" || !tbl.query) continue;
        const srcState = liveSourcesByQuery[tbl.query];
        if (!srcState || (srcState.status !== "ok" && srcState.status !== "cached") || !srcState.rows) {
          lastReason = srcState?.errorMessage || "live table query did not return rows";
          continue;
        }
        const candRows = srcState.rows;
        if (part.expectedRows.length > candRows.length) {
          lastReason = `live table returned ${candRows.length} rows, fewer than the ${part.expectedRows.length} shown`;
          continue;
        }
        if (part.expectedRows.length === 0 && candRows.length !== 0) {
          lastReason = `live table returned ${candRows.length} rows, but the kept table was empty`;
          continue;
        }
        if (tbl.columns.length !== part.expectedColumns.length) {
          lastReason = `live table has ${tbl.columns.length} columns instead of ${part.expectedColumns.length}`;
          continue;
        }
        const allColsOk = tbl.columns.every((col, idx) =>
          verifyColumnMatchesRows(
            candRows,
            part.expectedRows!,
            part.expectedColumns![idx]!,
            col.label,
            col.format,
            col.field,
            col.format,
          ),
        );
        if (allColsOk) {
          matched = true;
          break;
        }
      }
      checked.push({ componentId: part.componentId, label: part.label, proven: matched, ...(matched ? {} : { reason: lastReason }) });
      if (matched) newlyProvenIds.push(part.componentId);
      else failedReasons.push(`Could not prove "${part.label}": ${lastReason}`);
      continue;
    }

    if (!next) continue;

    // Case 2: Frozen `stat` or `progress` widget wired to a live query (or snapshotAt removed)
    if (next.type === "widget" && (next.kind === "stat" || next.kind === "progress")) {
      const wasFrozen = prev?.type === "widget" && (prev.kind === "stat" || prev.kind === "progress") && (!prev.query || Boolean(prev.snapshotAt));
      const attemptsLive = Boolean(next.query) || (wasFrozen && !next.snapshotAt);
      if (!attemptsLive) continue;

      if (!next.query || !next.valueField) {
        const reason = `removed snapshot mark on "${part.label}" without binding a live query and valueField`;
        checked.push({ componentId: part.componentId, label: part.label, proven: false, reason });
        failedReasons.push(`Could not prove "${part.label}": ${reason}`);
        continue;
      }
      const srcState = liveSourcesByQuery[next.query];
      if (!srcState || (srcState.status !== "ok" && srcState.status !== "cached") || !srcState.rows?.length) {
        const reason = srcState?.errorMessage || "live source returned no data";
        checked.push({ componentId: part.componentId, label: part.label, proven: false, reason });
        failedReasons.push(`Could not prove "${part.label}": ${reason}`);
        continue;
      }
      const liveVal = readField(srcState.rows[0], next.valueField);
      const expectedParsed = part.expectedValue ? parseMetricDisplay(part.expectedValue) : { value: next.value, prefix: next.prefix, decimals: next.decimals, text: next.text };
      const ok = statValueMatches(liveVal, expectedParsed);
      if (ok) {
        checked.push({ componentId: part.componentId, label: part.label, proven: true });
        newlyProvenIds.push(part.componentId);
      } else {
        const actualFormatted = formatStatHeadline(liveVal, { prefix: next.prefix, decimals: next.decimals });
        const reason = `live value ${JSON.stringify(actualFormatted)} does not match shown value ${JSON.stringify(part.expectedValue ?? formatStatHeadline(next.value, next))}`;
        checked.push({ componentId: part.componentId, label: part.label, proven: false, reason });
        failedReasons.push(`Could not prove "${part.label}": ${reason}`);
      }
      continue;
    }

    // Case 3: Frozen `code` / HTML part wired to live sources
    if (next.type === "code") {
      const hasSources = Object.keys(next.sources ?? {}).length > 0;
      const wasFrozen = prev?.type === "code" && (Boolean(prev.snapshotAt) || Object.keys(prev.sources ?? {}).length === 0);
      const attemptsLive = hasSources || (wasFrozen && !next.snapshotAt);
      if (!attemptsLive) continue;

      const combinedHtml = [next.html ?? "", next.js ? `<script>${next.js}</script>` : ""].join("\n");
      if (!hasSources) {
        const reason = "no live source was connected";
        checked.push({ componentId: part.componentId, label: part.label, proven: false, reason });
        failedReasons.push(`Could not prove "${part.label}": ${reason}`);
      } else if (!htmlReadsRuntimeData(combinedHtml)) {
        const reason = "HTML/JS does not read runtime data from window.helmApp.initialData";
        checked.push({ componentId: part.componentId, label: part.label, proven: false, reason });
        failedReasons.push(`Could not prove "${part.label}": ${reason}`);
      } else {
        const allOk = Object.values(next.sources ?? {}).every((qid) => {
          const st = liveSourcesByQuery[qid];
          return Boolean(st && (st.status === "ok" || st.status === "cached"));
        });
        if (allOk) {
          checked.push({ componentId: part.componentId, label: part.label, proven: true });
          newlyProvenIds.push(part.componentId);
        } else {
          const reason = "connected live source failed to load";
          checked.push({ componentId: part.componentId, label: part.label, proven: false, reason });
          failedReasons.push(`Could not prove "${part.label}": ${reason}`);
        }
      }
    }
  }

  return {
    checked,
    allProven: failedReasons.length === 0,
    newlyProvenIds,
    failedReasons,
  };
}

// Keep unused type reference clean
export type _UnusedKeepCheck = AppKeptUnprovenPart | typeof APP_SCHEMA_VERSION | ChatUi;
